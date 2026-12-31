//! Assessing a rule on a document: exclusive prices and percentage rates, rounded per line, with
//! the payable rounding. Private: compiled for tests only, with the `convert` feature that the
//! rates of a document and the exact figures come from.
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
    Inclusive,
    RoundingLevel,
    OwnRounding,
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
    /// Rounding, with the line and the rule's levy being rounded; neither for the payable.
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
    /// The rounding step, in units of `scale`.
    step: Int,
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
}

/// A line that has been read: figures in units of the rule's scale.
struct Read<'a> {
    id: &'a str,
    amounts: Vec<Int>,
    /// The rule's positions of the levies named.
    named: BTreeSet<usize>,
}

/// What a levy adds up to over the lines.
struct Sum {
    base: Int,
    exact: Ratio,
    amount: Int,
}

/// What the rule asks for that isn't done here, the rule's parts first.
fn gate(rule: &LevyRuleBuilder, document: &LevyDocument) -> Option<Unsupported> {
    if rule.prices != Prices::Exclusive {
        return Some(Unsupported::Inclusive);
    }
    if rule.rounding.level != Level::Line {
        return Some(Unsupported::RoundingLevel);
    }
    for levy in &rule.levies {
        if levy.rounding.is_some() {
            return Some(Unsupported::OwnRounding);
        }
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
        levies.push(CompiledLevy {
            id: &levy.id,
            rate: &levy.rate,
            share: percent.parse::<Ratio>()?.div(&Ratio::from(100))?,
            base,
        });
    }
    Ok(Compiled {
        currency: rule.currency,
        scale,
        step: Int::from(increment),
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

    /// A line's figures, adding its levies to `sums`.
    fn line(
        &self,
        at: usize,
        line: &Read<'_>,
        sums: &mut [Option<Sum>],
    ) -> Result<(AssessedLine, Int, Int), AssessError> {
        let net = line
            .amounts
            .iter()
            .fold(Int::ZERO, |sum, units| &sum + units);
        let mut gross = net.clone();
        // every amount, then every levy as rounded: zero for one the line doesn't name
        let mut values = line.amounts.clone();
        let mut cells = Vec::with_capacity(line.named.len());
        for (index, levy) in self.levies.iter().enumerate() {
            if !line.named.contains(&index) {
                values.push(Int::ZERO);
                continue;
            }
            let base = levy
                .base
                .iter()
                .fold(Int::ZERO, |sum, &at| &sum + &values[at]);
            let exact = Ratio::new(base.clone(), 1)?.mul(&levy.share);
            let steps = exact
                .div(&Ratio::new(self.step.clone(), 1)?)?
                .round_to_units(0, self.mode)
                .map_err(|error| AssessError::Calculation {
                    error,
                    line: Some(at),
                    levy: Some(index),
                })?;
            let amount = &steps * &self.step;
            let residual = exact.sub(&Ratio::new(amount.clone(), 1)?);
            cells.push(LevyCell {
                id: levy.id.into(),
                base: self.money(base.clone())?,
                rate: levy.rate.clone(),
                exact: self.major(&exact)?,
                amount: self.money(amount.clone())?,
                residual: self.major(&residual)?,
            });
            let sum = sums[index].get_or_insert(Sum {
                base: Int::ZERO,
                exact: Ratio::ZERO,
                amount: Int::ZERO,
            });
            sum.base = &sum.base + &base;
            sum.exact = sum.exact.add(&exact);
            sum.amount = &sum.amount + &amount;
            gross = &gross + &amount;
            values.push(amount);
        }
        let assessed = AssessedLine {
            id: line.id.into(),
            net: self.money(net.clone())?,
            net_residual: self.major(&Ratio::ZERO)?,
            levies: cells,
            gross: self.money(gross.clone())?,
        };
        Ok((assessed, net, gross))
    }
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

        let mut sums: Vec<Option<Sum>> = rule.levies.iter().map(|_| None).collect();
        let mut lines = Vec::with_capacity(read.len());
        let (mut net, mut gross) = (Int::ZERO, Int::ZERO);
        for (at, line) in read.iter().enumerate() {
            let (assessed, line_net, line_gross) = rule.line(at, line, &mut sums)?;
            net = &net + &line_net;
            gross = &gross + &line_gross;
            lines.push(assessed);
        }

        let mut totals = Vec::new();
        for (levy, sum) in rule.levies.iter().zip(sums) {
            let Some(sum) = sum else { continue };
            let residual = sum.exact.sub(&Ratio::new(sum.amount.clone(), 1)?);
            totals.push(LevyTotal {
                id: levy.id.into(),
                rate: levy.rate.clone(),
                base: rule.money(sum.base)?,
                exact: rule.major(&sum.exact)?,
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
