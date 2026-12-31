//! Assessing a rule on a document: percentage rates, with the payable rounding. With exclusive
//! prices a levy is rounded per line, per levy or over the document as it says. With inclusive
//! prices the net is solved exactly and rounded per line, or once for the lines that name the same
//! levies, and the tax that leaves is spread over them. Private: compiled for tests only, with the
//! `convert` feature that the rates of a document and the exact figures come from.
//!
//! Anything else a rule or a document can ask for is [`AssessError::Unsupported`], found before
//! the document is judged.

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec::Vec;

use super::{Level, LevyRate, LevyRule, LevyRuleBuilder, Prices, RateKind};
use crate::convert::AnyRate;
use crate::decimal::parse_decimal;
use crate::exact::AnyExactMoney;
use crate::{AnyMoney, CurrencyCode, Error, Int, Ratio, Rounding};

/// What a line of a document gives.
#[derive(Clone, Debug)]
#[must_use]
pub struct LevyLine {
    id: String,
    amounts: Vec<(String, AnyMoney)>,
    levies: Vec<String>,
    consignment: Option<String>,
    quantities: Vec<(String, String)>,
}

impl LevyLine {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            amounts: Vec::new(),
            levies: Vec::new(),
            consignment: None,
            quantities: Vec::new(),
        }
    }

    /// The amount the rule calls `name`.
    pub fn amount(mut self, name: impl Into<String>, amount: AnyMoney) -> Self {
        self.amounts.push((name.into(), amount));
        self
    }

    /// A levy of the rule that applies to the line.
    pub fn levy(mut self, id: impl Into<String>) -> Self {
        self.levies.push(id.into());
        self
    }

    pub fn consignment(mut self, consignment: impl Into<String>) -> Self {
        self.consignment = Some(consignment.into());
        self
    }

    /// How much of `unit`: a signed decimal, kept exactly. It is read when the line is, so that
    /// faults are found in the order of the line's parts.
    pub fn quantity(mut self, unit: impl Into<String>, quantity: impl Into<String>) -> Self {
        self.quantities.push((unit.into(), quantity.into()));
        self
    }
}

/// The lines to assess, and the exchange rates for amounts in other currencies.
#[derive(Clone, Debug)]
#[must_use]
pub struct LevyDocument {
    lines: Vec<LevyLine>,
    rates: Vec<AnyRate>,
}

impl LevyDocument {
    pub fn new(lines: Vec<LevyLine>) -> Self {
        Self {
            lines,
            rates: Vec::new(),
        }
    }

    pub fn rate(mut self, rate: AnyRate) -> Self {
        self.rates.push(rate);
        self
    }
}

/// What this assessment doesn't do yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Unsupported {
    RateKind,
    Conditions,
    Bounds,
    Rates,
    Conversion,
}

/// What is wrong with a line. All are range errors.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DocumentFault {
    EmptyId,
    DuplicateId,
    UnknownAmount,
    DuplicateAmount,
    MissingAmount,
    /// One currency code with two exponents.
    CurrencyExponent,
    /// An amount that is no multiple of the rule's step.
    OffStep,
    EmptyConsignment,
    EmptyUnit,
    DuplicateUnit,
    Quantity,
    UnknownLevy,
    DuplicateLevy,
    /// Inclusive prices, and the line's levies add up to -100% of its net or less, so no net has
    /// its price.
    NoNet,
}

/// Why nothing was assessed. It holds positions, and nothing the document said.
#[derive(Debug, PartialEq)]
pub enum AssessError {
    Unsupported(Unsupported),
    Document {
        fault: DocumentFault,
        line: usize,
        /// The position in the line's list of levies, for a fault of one of them.
        levy: Option<usize>,
    },
    /// Rounding, with the line and the rule's levy being rounded: no line for a levy rounded over
    /// its lines, and neither for the levies rounded over the document or for the payable. With
    /// inclusive prices it is a net that is rounded: no levy, and a line only when each line is
    /// rounded by itself.
    ///
    /// With neither a line nor a levy, a caller can't tell which of these failed. Nothing
    /// publishes these errors. With several faults, the one reported is the first met, and levies
    /// are rounded in the order TypeScript rounds them.
    Calculation {
        error: Error,
        line: Option<usize>,
        levy: Option<usize>,
    },
}

impl From<Error> for AssessError {
    fn from(error: Error) -> Self {
        Self::Calculation {
            error,
            line: None,
            levy: None,
        }
    }
}

/// One levy on one line.
#[derive(Debug)]
pub struct LevyCell {
    id: String,
    base: AnyMoney,
    rate: LevyRate,
    exact: AnyExactMoney,
    amount: AnyMoney,
    residual: AnyExactMoney,
}

/// One levy over the lines that name it.
#[derive(Debug)]
pub struct LevyTotal {
    id: String,
    rate: LevyRate,
    base: AnyMoney,
    exact: AnyExactMoney,
    amount: AnyMoney,
    residual: AnyExactMoney,
}

/// A line's figures.
#[derive(Debug)]
pub struct AssessedLine {
    id: String,
    net: AnyMoney,
    net_residual: AnyExactMoney,
    levies: Vec<LevyCell>,
    gross: AnyMoney,
}

/// What a document comes to. Nothing is converted here, so it lists no conversions.
#[derive(Debug)]
pub struct Assessment {
    rule: Option<String>,
    lines: Vec<AssessedLine>,
    totals: Vec<LevyTotal>,
    net: AnyMoney,
    gross: AnyMoney,
    adjustment: AnyMoney,
    payable: AnyMoney,
}

macro_rules! getters {
    ($type:ty { $($field:ident: $result:ty),* }) => {
        impl $type {
            $(pub fn $field(&self) -> &$result {
                &self.$field
            })*
        }
    };
}

getters!(LevyCell {
    id: str,
    base: AnyMoney,
    rate: LevyRate,
    exact: AnyExactMoney,
    amount: AnyMoney,
    residual: AnyExactMoney
});
getters!(LevyTotal {
    id: str,
    rate: LevyRate,
    base: AnyMoney,
    exact: AnyExactMoney,
    amount: AnyMoney,
    residual: AnyExactMoney
});
getters!(AssessedLine {
    id: str,
    net: AnyMoney,
    net_residual: AnyExactMoney,
    levies: [LevyCell],
    gross: AnyMoney
});
getters!(Assessment {
    lines: [AssessedLine],
    totals: [LevyTotal],
    net: AnyMoney,
    gross: AnyMoney,
    adjustment: AnyMoney,
    payable: AnyMoney
});

impl Assessment {
    /// The rule's id.
    pub fn rule(&self) -> Option<&str> {
        self.rule.as_deref()
    }
}

/// The rule as an evaluation reads it, resolved once. It borrows the checked rule, which can't
/// change meanwhile.
struct Compiled<'a> {
    currency: CurrencyCode,
    scale: u16,
    /// The rule's rounding step, in units of `scale`.
    step: Int,
    /// The rule's level and mode: what inclusive prices round a net by.
    level: Level,
    mode: Rounding,
    amounts: Vec<&'a str>,
    levies: Vec<CompiledLevy<'a>>,
}

struct CompiledLevy<'a> {
    id: &'a str,
    rate: &'a LevyRate,
    /// The share of the base that the levy is.
    share: Ratio,
    /// Positions among the amounts and then the levies.
    base: Vec<usize>,
    /// The levy's own rounding, or else the rule's. The step is in units of the rule's scale.
    level: Level,
    step: Int,
    mode: Rounding,
}

/// A line that has been read: figures in units of the rule's scale.
struct Read<'a> {
    id: &'a str,
    amounts: Vec<Int>,
    /// The rule's positions of the levies named.
    named: BTreeSet<usize>,
}

/// One levy on one line while it is worked out, in units of the rule's scale.
struct Figure {
    line: usize,
    /// The levy's position in the rule.
    levy: usize,
    base: Int,
    exact: Ratio,
    amount: Int,
}

/// What inclusive prices make of one set of levies, whatever the price.
struct Solved {
    /// The exact net, as a share of the price.
    net: Ratio,
    /// Each levy's exact amount, as a share of the price, in the rule's order.
    levies: Vec<Ratio>,
}

/// A line's net as it is reported, and what rounding left out of it.
struct Net {
    units: Int,
    residual: Ratio,
}

/// What a levy adds up to over the lines.
struct Sum {
    base: Int,
    /// The numerators of the exact amounts, added up under each denominator.
    exact: BTreeMap<Int, Int>,
    amount: Int,
}

/// What the rule asks for that isn't done here, the rule's parts first.
fn gate(rule: &LevyRuleBuilder, document: &LevyDocument) -> Option<Unsupported> {
    for levy in &rule.levies {
        if !matches!(levy.rate.kind, RateKind::Percent(_)) {
            return Some(Unsupported::RateKind);
        }
        if !levy.when.is_empty() {
            return Some(Unsupported::Conditions);
        }
        if levy.min.is_some() || levy.max.is_some() {
            return Some(Unsupported::Bounds);
        }
    }
    if !document.rates.is_empty() {
        return Some(Unsupported::Rates);
    }
    document
        .lines
        .iter()
        .flat_map(|line| &line.amounts)
        .any(|(_, amount)| amount.currency().as_str() != rule.currency.as_str())
        .then_some(Unsupported::Conversion)
}

fn compile(rule: &LevyRuleBuilder) -> Result<Compiled<'_>, AssessError> {
    // `build` has resolved the same rounding, so this doesn't fail
    let (scale, increment, mode) = rule
        .rounding
        .places
        .resolve(rule.currency)
        .map_err(super::fault)?;
    let amounts: Vec<&str> = match &rule.amounts {
        None => Vec::from([super::PRICE]),
        Some(names) => names.iter().map(String::as_str).collect(),
    };
    let mut positions: BTreeMap<&str, usize> = amounts.iter().copied().zip(0..).collect();
    let mut levies = Vec::with_capacity(rule.levies.len());
    for levy in &rule.levies {
        let RateKind::Percent(percent) = &levy.rate.kind else {
            return Err(AssessError::Unsupported(Unsupported::RateKind));
        };
        let base = match &levy.base {
            None => (0..amounts.len()).collect(),
            // `build` has checked that every name is an amount or an earlier levy
            Some(names) => names.iter().map(|name| positions[name.as_str()]).collect(),
        };
        positions.insert(&levy.id, amounts.len() + levies.len());
        // a levy's rounding replaces the whole of the rule's, its defaults too
        let (level, step, mode) = match levy.rounding {
            None => (rule.rounding.level, Int::from(increment), mode),
            Some(own) => {
                let (places, increment, mode) =
                    own.places.resolve(rule.currency).map_err(super::fault)?;
                // `build` has checked that the step is whole at the rule's scale
                let step = if places > scale {
                    Int::from(increment).exact_div(&Int::ONE.mul_pow10(u32::from(places - scale)))
                } else {
                    Int::from(increment).mul_pow10(u32::from(scale - places))
                };
                (own.level, step, mode)
            }
        };
        levies.push(CompiledLevy {
            id: &levy.id,
            rate: &levy.rate,
            share: percent.parse::<Ratio>()?.div(&Ratio::from(100))?,
            base,
            level,
            step,
            mode,
        });
    }
    Ok(Compiled {
        currency: rule.currency,
        scale,
        step: Int::from(increment),
        level: rule.rounding.level,
        mode,
        amounts,
        levies,
    })
}

impl Compiled<'_> {
    /// `amount` in units of the rule's scale, if it is a multiple of the step.
    fn units(&self, amount: &AnyMoney) -> Option<Int> {
        let units = if amount.scale() > self.scale {
            let divisor = Int::ONE.mul_pow10(u32::from(amount.scale() - self.scale));
            let (units, rest) = amount.units().div_rem(&divisor);
            rest.is_zero().then_some(units)?
        } else {
            amount
                .units()
                .mul_pow10(u32::from(self.scale - amount.scale()))
        };
        units.div_rem(&self.step).1.is_zero().then_some(units)
    }

    fn money(&self, units: Int) -> Result<AnyMoney, Error> {
        AnyMoney::from_units(units, self.scale, self.currency)
    }

    /// `units` of the rule's scale, exact, in major units.
    fn major(&self, units: &Ratio) -> Result<AnyExactMoney, Error> {
        let one = Ratio::new(Int::ONE.mul_pow10(u32::from(self.scale)), 1)?;
        Ok(AnyExactMoney::of(units.div(&one)?, self.currency))
    }

    fn read<'a>(&self, lines: &'a [LevyLine]) -> Result<Vec<Read<'a>>, AssessError> {
        let positions: BTreeMap<&str, usize> =
            self.levies.iter().map(|levy| levy.id).zip(0..).collect();
        let mut ids = BTreeSet::new();
        let mut read = Vec::with_capacity(lines.len());
        for (at, line) in lines.iter().enumerate() {
            let fault = |fault| AssessError::Document {
                fault,
                line: at,
                levy: None,
            };
            if line.id.is_empty() {
                return Err(fault(DocumentFault::EmptyId));
            }
            if !ids.insert(line.id.as_str()) {
                return Err(fault(DocumentFault::DuplicateId));
            }
            let mut given = BTreeMap::new();
            for (name, amount) in &line.amounts {
                if !self.amounts.contains(&name.as_str()) {
                    return Err(fault(DocumentFault::UnknownAmount));
                }
                if given.insert(name.as_str(), amount).is_some() {
                    return Err(fault(DocumentFault::DuplicateAmount));
                }
            }
            let mut amounts = Vec::with_capacity(self.amounts.len());
            for name in &self.amounts {
                let amount = given
                    .get(name)
                    .ok_or_else(|| fault(DocumentFault::MissingAmount))?;
                if amount.currency() != self.currency {
                    return Err(fault(DocumentFault::CurrencyExponent));
                }
                amounts.push(
                    self.units(amount)
                        .ok_or_else(|| fault(DocumentFault::OffStep))?,
                );
            }
            // no levy here asks for a consignment or a quantity, but what is given is checked
            if line.consignment.as_deref() == Some("") {
                return Err(fault(DocumentFault::EmptyConsignment));
            }
            let mut units = BTreeSet::new();
            for (unit, quantity) in &line.quantities {
                if unit.is_empty() {
                    return Err(fault(DocumentFault::EmptyUnit));
                }
                if !units.insert(unit.as_str()) {
                    return Err(fault(DocumentFault::DuplicateUnit));
                }
                parse_decimal(quantity).map_err(|_| fault(DocumentFault::Quantity))?;
            }
            let mut named = BTreeSet::new();
            for (position, id) in line.levies.iter().enumerate() {
                let fault = |fault| AssessError::Document {
                    fault,
                    line: at,
                    levy: Some(position),
                };
                let &levy = positions
                    .get(id.as_str())
                    .ok_or_else(|| fault(DocumentFault::UnknownLevy))?;
                if !named.insert(levy) {
                    return Err(fault(DocumentFault::DuplicateLevy));
                }
            }
            read.push(Read {
                id: &line.id,
                amounts,
                named,
            });
        }
        Ok(read)
    }

    /// Every levy that a line names, rounded: in the order of the lines, then the rule's. Each
    /// levy is wholly rounded before the next, and those rounded over the document come last.
    fn figures(&self, lines: &[Read<'_>]) -> Result<Vec<Figure>, AssessError> {
        let mut figures = Vec::new();
        // for each levy, its figures; where each line's begin
        let mut naming: Vec<Vec<usize>> = self.levies.iter().map(|_| Vec::new()).collect();
        let mut starts = Vec::with_capacity(lines.len() + 1);
        for (at, line) in lines.iter().enumerate() {
            starts.push(figures.len());
            for &levy in &line.named {
                naming[levy].push(figures.len());
                figures.push(Figure {
                    line: at,
                    levy,
                    base: Int::ZERO,
                    exact: Ratio::ZERO,
                    amount: Int::ZERO,
                });
            }
        }
        starts.push(figures.len());

        for (index, levy) in self.levies.iter().enumerate() {
            if levy.level == Level::Document {
                continue;
            }
            let group = &naming[index];
            for &at in group {
                self.figure_out(lines, &starts, &mut figures, at)?;
            }
            let fails = |line| {
                move |error| AssessError::Calculation {
                    error,
                    line,
                    levy: Some(index),
                }
            };
            if levy.level == Level::Line {
                for &at in group {
                    let line = Some(figures[at].line);
                    round_together(&mut figures, &[at], &levy.step, levy.mode)
                        .map_err(fails(line))?;
                }
            } else if !group.is_empty() {
                round_together(&mut figures, group, &levy.step, levy.mode).map_err(fails(None))?;
            }
        }

        // no base names a levy rounded over the document, so these need no amount of each other
        let together: Vec<usize> = (0..figures.len())
            .filter(|&at| self.levies[figures[at].levy].level == Level::Document)
            .collect();
        for &at in &together {
            self.figure_out(lines, &starts, &mut figures, at)?;
        }
        if let Some(&first) = together.first() {
            // `build` has checked that they all have one step and mode
            let levy = &self.levies[figures[first].levy];
            round_together(&mut figures, &together, &levy.step, levy.mode)?;
        }
        Ok(figures)
    }

    /// The base and exact value of the figure at `at`, from the amounts of its line and the
    /// levies before it as they were rounded.
    fn figure_out(
        &self,
        lines: &[Read<'_>],
        starts: &[usize],
        figures: &mut [Figure],
        at: usize,
    ) -> Result<(), Error> {
        let Figure { line, levy, .. } = figures[at];
        let own = &figures[starts[line]..starts[line + 1]];
        let amounts = &lines[line].amounts;
        let mut base = Int::ZERO;
        for &part in &self.levies[levy].base {
            if part < amounts.len() {
                base = &base + &amounts[part];
            // a levy the line doesn't name is zero
            } else if let Ok(found) =
                own.binary_search_by_key(&(part - amounts.len()), |figure| figure.levy)
            {
                base = &base + &own[found].amount;
            }
        }
        figures[at].exact = Ratio::new(base.clone(), 1)?.mul(&self.levies[levy].share);
        figures[at].base = base;
        Ok(())
    }

    /// The exact multiples of the net that the levies `named` are, and from them the shares of
    /// the price. `None` when the price is no positive multiple of the net.
    fn solve(&self, named: &BTreeSet<usize>) -> Result<Option<Solved>, Error> {
        let one = Ratio::from(1);
        let mut multiples: Vec<(usize, Ratio)> = Vec::with_capacity(named.len());
        let mut whole = one.clone();
        for &levy in named {
            let CompiledLevy { base, share, .. } = &self.levies[levy];
            let mut of = Ratio::ZERO;
            for &part in base {
                if part < self.amounts.len() {
                    of = of.add(&one);
                // a levy the line doesn't name is zero
                } else if let Ok(found) =
                    multiples.binary_search_by_key(&(part - self.amounts.len()), |&(levy, _)| levy)
                {
                    of = of.add(&multiples[found].1);
                }
            }
            let multiple = of.mul(share);
            whole = whole.add(&multiple);
            multiples.push((levy, multiple));
        }
        if whole <= Ratio::ZERO {
            return Ok(None);
        }
        let net = whole.recip()?;
        let levies = multiples
            .iter()
            .map(|(_, multiple)| multiple.mul(&net))
            .collect();
        Ok(Some(Solved { net, levies }))
    }

    /// Inclusive prices: every figure in the order of the lines, then the rule's, and each
    /// line's net. Every line has a net before anything is rounded.
    fn inclusive(&self, lines: &[Read<'_>]) -> Result<(Vec<Figure>, Vec<Net>), AssessError> {
        // the lines that name the same levies, in the order of each set's first line; the sets
        // are by the levies' positions, so neither the ids nor the order they were named in count
        let mut sets: BTreeMap<&BTreeSet<usize>, usize> = BTreeMap::new();
        let mut solved: Vec<Solved> = Vec::new();
        let mut members: Vec<Vec<usize>> = Vec::new();
        let mut set_of = Vec::with_capacity(lines.len());
        let mut figures = Vec::new();
        let mut starts = Vec::with_capacity(lines.len() + 1);
        for (at, line) in lines.iter().enumerate() {
            let set = match sets.get(&line.named) {
                Some(&set) => set,
                None => {
                    let found = self.solve(&line.named)?.ok_or(AssessError::Document {
                        fault: DocumentFault::NoNet,
                        line: at,
                        levy: None,
                    })?;
                    sets.insert(&line.named, solved.len());
                    solved.push(found);
                    members.push(Vec::new());
                    solved.len() - 1
                }
            };
            members[set].push(at);
            set_of.push(set);
            starts.push(figures.len());
            let price = Ratio::new(line.price(), 1)?;
            for (&levy, share) in line.named.iter().zip(&solved[set].levies) {
                figures.push(Figure {
                    line: at,
                    levy,
                    base: Int::ZERO,
                    exact: price.mul(share),
                    amount: Int::ZERO,
                });
            }
        }
        starts.push(figures.len());

        let groups = if self.level == Level::Line {
            (0..lines.len()).map(|at| Vec::from([at])).collect()
        } else {
            members
        };
        for group in groups {
            // every group has a line
            let set = set_of[group[0]];
            let price = group
                .iter()
                .fold(Int::ZERO, |sum, &at| &sum + &lines[at].price());
            let exact = Ratio::new(price.clone(), 1)?.mul(&solved[set].net);
            let net = to_step(&exact, &self.step, self.mode).map_err(|error| {
                AssessError::Calculation {
                    error,
                    line: (self.level == Level::Line).then(|| group[0]),
                    levy: None,
                }
            })?;
            let together: Vec<usize> = group
                .iter()
                .flat_map(|&at| starts[at]..starts[at + 1])
                .collect();
            spread(&mut figures, &together, &self.step, &price - &net)?;
        }

        let mut nets = Vec::with_capacity(lines.len());
        for (at, line) in lines.iter().enumerate() {
            let own = starts[at]..starts[at + 1];
            let units = figures[own.clone()]
                .iter()
                .fold(line.price(), |net, figure| &net - &figure.amount);
            // the bases that are reported: of the rounded net and the rounded levies
            for figure in own.clone() {
                let mut base = Int::ZERO;
                for &part in &self.levies[figures[figure].levy].base {
                    if part < self.amounts.len() {
                        base = &base + &units;
                    } else if let Ok(found) = figures[own.clone()]
                        .binary_search_by_key(&(part - self.amounts.len()), |figure| figure.levy)
                    {
                        base = &base + &figures[own.start + found].amount;
                    }
                }
                figures[figure].base = base;
            }
            let exact = Ratio::new(line.price(), 1)?.mul(&solved[set_of[at]].net);
            let residual = exact.sub(&Ratio::new(units.clone(), 1)?);
            nets.push(Net { units, residual });
        }
        Ok((figures, nets))
    }

    /// A line's figures, adding its levies to `sums`.
    fn line(
        &self,
        line: &Read<'_>,
        net: &Net,
        figures: &[Figure],
        sums: &mut [Option<Sum>],
    ) -> Result<(AssessedLine, Int), AssessError> {
        let mut gross = net.units.clone();
        let mut cells = Vec::with_capacity(figures.len());
        for figure in figures {
            let levy = &self.levies[figure.levy];
            let residual = figure.exact.sub(&Ratio::new(figure.amount.clone(), 1)?);
            cells.push(LevyCell {
                id: levy.id.into(),
                base: self.money(figure.base.clone())?,
                rate: levy.rate.clone(),
                exact: self.major(&figure.exact)?,
                amount: self.money(figure.amount.clone())?,
                residual: self.major(&residual)?,
            });
            let sum = sums[figure.levy].get_or_insert(Sum {
                base: Int::ZERO,
                exact: BTreeMap::new(),
                amount: Int::ZERO,
            });
            sum.base = &sum.base + &figure.base;
            let same = sum.exact.entry(figure.exact.denom().clone());
            let same = same.or_insert(Int::ZERO);
            *same = &*same + figure.exact.numer();
            sum.amount = &sum.amount + &figure.amount;
            gross = &gross + &figure.amount;
        }
        let assessed = AssessedLine {
            id: line.id.into(),
            net: self.money(net.units.clone())?,
            net_residual: self.major(&net.residual)?,
            levies: cells,
            gross: self.money(gross.clone())?,
        };
        Ok((assessed, gross))
    }
}

impl Read<'_> {
    /// The amounts together: the price, when prices are inclusive and there is one.
    fn price(&self) -> Int {
        self.amounts
            .iter()
            .fold(Int::ZERO, |sum, units| &sum + units)
    }
}

/// The sum of the fractions, each a denominator and a numerator. The sets of inclusive prices
/// give many denominators, and a running total would carry their common multiple through every
/// addition, so neighbours are added in pairs until one is left.
fn add_in_pairs(fractions: BTreeMap<Int, Int>) -> Result<Ratio, Error> {
    let mut parts = fractions
        .into_iter()
        .map(|(denominator, numerator)| Ratio::new(numerator, denominator))
        .collect::<Result<Vec<_>, _>>()?;
    while parts.len() > 1 {
        parts = parts
            .chunks(2)
            .map(|pair| pair.iter().fold(Ratio::ZERO, |sum, part| sum.add(part)))
            .collect();
    }
    Ok(parts.pop().unwrap_or(Ratio::ZERO))
}

/// `value` rounded with `mode` to a multiple of `step`.
fn to_step(value: &Ratio, step: &Int, mode: Rounding) -> Result<Int, Error> {
    let unit = Ratio::new(step.clone(), 1)?;
    Ok(&value.div(&unit)?.round_to_units(0, mode)? * step)
}

/// The exact sum of the figures of `group` is rounded once, with `mode`, to `step`, and the
/// figures are spread to it.
fn round_together(
    figures: &mut [Figure],
    group: &[usize],
    step: &Int,
    mode: Rounding,
) -> Result<(), Error> {
    let sum = group
        .iter()
        .fold(Ratio::ZERO, |sum, &at| sum.add(&figures[at].exact));
    let goal = to_step(&sum, step, mode)?;
    spread(figures, group, step, goal)
}

/// The spread. Each figure of `group` is rounded half away from zero, and the steps then missing
/// from `goal` go one each to those with the largest error in their direction, ties in the order
/// of `group`.
fn spread(figures: &mut [Figure], group: &[usize], step: &Int, goal: Int) -> Result<(), Error> {
    let mut missing = goal;
    for &at in group {
        // to the nearest step: `unnecessary` is about the sum, not these
        figures[at].amount = to_step(&figures[at].exact, step, Rounding::HalfExpand)?;
        missing = &missing - &figures[at].amount;
    }
    if missing.is_zero() {
        return Ok(());
    }
    let down = missing.is_negative();
    let step = if down { -step } else { step.clone() };
    let mut errors = Vec::with_capacity(group.len());
    for &at in group {
        let error = figures[at]
            .exact
            .sub(&Ratio::new(figures[at].amount.clone(), 1)?);
        errors.push((if down { error.neg() } else { error }, at));
    }
    // stable, so equal errors stay in the order given
    errors.sort_by(|first, second| second.0.cmp(&first.0));
    for (_, at) in errors {
        if missing.is_zero() {
            break;
        }
        figures[at].amount = &figures[at].amount + &step;
        missing = &missing - &step;
    }
    debug_assert!(missing.is_zero(), "steps without a figure to take them");
    Ok(())
}

impl LevyRule {
    /// The levies of every line of `document`, their totals and what is payable.
    pub fn assess(&self, document: &LevyDocument) -> Result<Assessment, AssessError> {
        let builder = &self.0;
        if let Some(feature) = gate(builder, document) {
            return Err(AssessError::Unsupported(feature));
        }
        let rule = compile(builder)?;
        let read = rule.read(&document.lines)?;

        let (figures, nets) = match builder.prices {
            Prices::Exclusive => {
                let figures = rule.figures(&read)?;
                let nets = read
                    .iter()
                    .map(|line| Net {
                        units: line.price(),
                        residual: Ratio::ZERO,
                    })
                    .collect();
                (figures, nets)
            }
            Prices::Inclusive => rule.inclusive(&read)?,
        };

        let mut sums: Vec<Option<Sum>> = rule.levies.iter().map(|_| None).collect();
        let mut lines = Vec::with_capacity(read.len());
        let (mut net, mut gross) = (Int::ZERO, Int::ZERO);
        let mut rest = figures.as_slice();
        for (line, line_net) in read.iter().zip(&nets) {
            let (own, after) = rest.split_at(line.named.len());
            rest = after;
            let (assessed, line_gross) = rule.line(line, line_net, own, &mut sums)?;
            net = &net + &line_net.units;
            gross = &gross + &line_gross;
            lines.push(assessed);
        }

        let mut totals = Vec::new();
        for (levy, sum) in rule.levies.iter().zip(sums) {
            let Some(sum) = sum else { continue };
            let exact = add_in_pairs(sum.exact)?;
            let residual = exact.sub(&Ratio::new(sum.amount.clone(), 1)?);
            totals.push(LevyTotal {
                id: levy.id.into(),
                rate: levy.rate.clone(),
                base: rule.money(sum.base)?,
                exact: rule.major(&exact)?,
                amount: rule.money(sum.amount)?,
                residual: rule.major(&residual)?,
            });
        }

        let (scale, payable) = match builder.payable {
            None => (rule.scale, gross.clone()),
            Some(rounding) => {
                let (places, increment, mode) =
                    rounding.resolve(rule.currency).map_err(super::fault)?;
                let steps = Ratio::new(gross.clone(), Int::ONE.mul_pow10(u32::from(rule.scale)))?
                    .div(&Ratio::new(
                        increment,
                        Int::ONE.mul_pow10(u32::from(places)),
                    )?)?
                    .round_to_units(0, mode)?;
                // at the finer of the two scales
                let scale = places.max(rule.scale);
                let units = (&steps * &Int::from(increment)).mul_pow10(u32::from(scale - places));
                (scale, units)
            }
        };
        let adjustment = &payable - &gross.mul_pow10(u32::from(scale - rule.scale));
        Ok(Assessment {
            rule: builder.id.clone(),
            lines,
            totals,
            net: rule.money(net)?,
            gross: rule.money(gross)?,
            adjustment: AnyMoney::from_units(adjustment, scale, rule.currency)?,
            payable: AnyMoney::from_units(payable, scale, rule.currency)?,
        })
    }
}
