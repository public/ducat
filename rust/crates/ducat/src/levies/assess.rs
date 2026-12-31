//! Assessing a rule on a document: every rate kind, with the payable rounding. A percentage is
//! of a levy's base, an amount per unit is of a line's quantity, and sums, greatest and least are
//! of those, all exact until the levy is rounded. With exclusive
//! prices a levy is rounded per line, per levy or over the document as it says. With inclusive
//! prices the net is solved exactly and rounded per line, or once for the lines that name the same
//! levies, and the tax that leaves is spread over them. A levy applies to a line when all its
//! conditions hold, each a sum over the line, its consignment or the document. A minimum or
//! maximum per line clamps a levy's exact value before it is rounded. Private: compiled for tests
//! only, with the `convert` feature that the rates of a document and the exact figures come from.
//!
//! Anything else a rule or a document can ask for is [`AssessError::Unsupported`], found before
//! the document is judged.

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec::Vec;

use super::{
    Bound, Comparison, Condition, Level, LevyRate, LevyRule, LevyRuleBuilder, Prices, RateKind,
    Scope,
};
use crate::convert::AnyRate;
use crate::decimal::{Decimal, parse_decimal, write_scaled};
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
    /// A minimum or maximum per consignment or document.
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
    /// A levy of the line asks for a quantity in a unit the line doesn't give.
    MissingQuantity,
    /// A levy of the line has a condition on its consignment, and the line has none.
    MissingConsignment,
    /// The line's amounts together and a quantity that one of its levies asks for have opposite
    /// signs.
    OppositeSigns,
    /// A greatest or least of amounts of both signs.
    MixedSigns,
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
    quantities: Vec<(String, String)>,
    picks: Vec<usize>,
    when: Vec<LevyTest>,
    bound: Option<BoundSide>,
}

/// Which of a levy's bounds changed its value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BoundSide {
    Min,
    Max,
}

/// What one condition of a levy found.
#[derive(Debug)]
pub struct LevyTest {
    met: bool,
    compared: AnyExactMoney,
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

getters!(LevyTest {
    met: bool,
    // the signed sum, whichever way it was compared
    compared: AnyExactMoney
});
getters!(LevyCell {
    id: str,
    // the line's quantity in each unit the rate names, as a plain decimal
    quantities: [(String, String)],
    // the chosen part of each greatest and least, outer ones first
    picks: [usize],
    // every condition of the levy, as written
    when: [LevyTest],
    bound: Option<BoundSide>,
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
    tree: Tree,
    /// The units the rate names, each once, in the order written.
    units: Vec<&'a str>,
    /// The percentages of the rate added: what inclusive prices solve with, where a rate is a sum.
    share: Ratio,
    /// Positions among the amounts and then the levies.
    base: Vec<usize>,
    /// The levy's own rounding, or else the rule's. The step is in units of the rule's scale.
    level: Level,
    step: Int,
    mode: Rounding,
    /// The conditions, as written: the levy applies when all of them hold.
    when: Vec<Test>,
    /// The bounds per line, in units of the rule's scale.
    min: Option<Ratio>,
    max: Option<Ratio>,
}

/// A condition ready to compare.
struct Test {
    on: Scope,
    /// Positions among the amounts and then the levies.
    of: Vec<usize>,
    comparison: Comparison,
    /// The threshold is `limit / 10^places` units of the rule's scale.
    places: u16,
    limit: Int,
}

/// What a condition compared, in units of the rule's scale, and whether it held.
#[derive(Clone)]
struct Outcome {
    met: bool,
    compared: Int,
}

/// What the conditions on consignments and the document share between the lines, each worked
/// out once. A name's sum is asked for only once that levy is wholly rounded.
struct Shared<'a> {
    /// The lines of each consignment, and all of them.
    consignments: BTreeMap<&'a str, Vec<usize>>,
    all: Vec<usize>,
    /// What a name adds up to over a consignment, or over the document.
    sums: BTreeMap<(usize, Option<&'a str>), Int>,
    /// What a condition of a levy found, by the levy, the condition and the consignment.
    outcomes: BTreeMap<(usize, usize, Option<&'a str>), Outcome>,
}

/// A rate ready to evaluate, in units of the rule's scale.
enum Tree {
    /// The share of the base.
    Percent(Ratio),
    /// So much for each of the levy's unit at this position.
    PerUnit {
        unit: usize,
        each: Ratio,
    },
    Sum(Vec<Tree>),
    Greatest(Vec<Tree>),
    Least(Vec<Tree>),
}

/// A line's quantity: the decimal without trailing zeros, and its value.
struct Quantity {
    digits: Int,
    scale: u16,
    value: Ratio,
}

/// A line that has been read: figures in units of the rule's scale.
struct Read<'a> {
    id: &'a str,
    amounts: Vec<Int>,
    /// The rule's positions of the levies named.
    named: BTreeSet<usize>,
    /// The ids of the levies as the line lists them, for the position of a fault.
    listed: &'a [String],
    consignment: Option<&'a str>,
    quantities: BTreeMap<&'a str, Quantity>,
}

/// One levy on one line while it is worked out, in units of the rule's scale.
struct Figure {
    line: usize,
    /// The levy's position in the rule.
    levy: usize,
    base: Int,
    exact: Ratio,
    amount: Int,
    picks: Vec<usize>,
    /// Whether every condition holds.
    met: bool,
    when: Vec<Outcome>,
    bound: Option<BoundSide>,
}

/// What inclusive prices make of one set of levies, whatever the price.
struct Solved {
    /// The exact net, as a share of the price.
    net: Ratio,
    /// Each levy's exact amount, as a share of the price, in the rule's order. Both shares are of
    /// what is left of a price once the parts that don't depend on the net are taken from it.
    levies: Vec<Ratio>,
    /// Whether a levy has an amount per unit, so that there are such parts.
    specific: bool,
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
    let mut converts = false;
    for levy in &rule.levies {
        let mut bounds = [&levy.min, &levy.max].into_iter().flatten();
        if bounds.clone().any(|bound| bound.per != Scope::Line) {
            return Some(Unsupported::Bounds);
        }
        // an amount per unit, a threshold or a bound in another currency needs an exchange rate
        converts |= writes_another(&levy.rate, rule.currency)
            || bounds.any(|bound| bound.currency.is_some_and(|own| own != rule.currency))
            || levy
                .when
                .iter()
                .any(|condition| condition.currency.as_str() != rule.currency.as_str());
    }
    if converts {
        return Some(Unsupported::Conversion);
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

/// Whether an amount per unit in `rate`, however deep, is in another currency than `own`.
fn writes_another(rate: &LevyRate, own: CurrencyCode) -> bool {
    matches!(&rate.kind, RateKind::PerUnit { currency: Some(currency), .. } if currency.as_str() != own.as_str())
        || rate.parts().iter().any(|part| writes_another(part, own))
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
        let mut units = Units::default();
        let mut share = Ratio::ZERO;
        let tree = plant(&levy.rate, scale, &mut units, &mut share)?;
        let base = match &levy.base {
            None => (0..amounts.len()).collect(),
            // `build` has checked that every name is an amount or an earlier levy
            Some(names) => names.iter().map(|name| positions[name.as_str()]).collect(),
        };
        // `build` has checked these names as it has the base's
        let when = levy
            .when
            .iter()
            .map(|condition| test(condition, scale, &positions))
            .collect();
        let min = limit(levy.min.as_ref(), scale)?;
        let max = limit(levy.max.as_ref(), scale)?;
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
            tree,
            units: units.written,
            share,
            base,
            level,
            step,
            mode,
            when,
            min,
            max,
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

/// `bound` in units of the rule's scale. `build` has checked that it is on the levy's step, and
/// `gate` that it is in the rule's currency.
fn limit(bound: Option<&Bound>, scale: u16) -> Result<Option<Ratio>, Error> {
    let steps = Ratio::new(Int::ONE.mul_pow10(u32::from(scale)), 1)?;
    Ok(bound.map(|bound| Ratio::from_decimal(bound.amount.clone()).mul(&steps)))
}

fn test(condition: &Condition, scale: u16, positions: &BTreeMap<&str, usize>) -> Test {
    Test {
        on: condition.on,
        of: condition
            .of
            .iter()
            .map(|name| positions[name.as_str()])
            .collect(),
        comparison: condition.comparison,
        places: condition.threshold.scale,
        limit: condition.threshold.digits.mul_pow10(u32::from(scale)),
    }
}

impl Test {
    /// The magnitude of `compared` against the threshold, exactly.
    fn compare(&self, compared: Int) -> Outcome {
        let side = compared
            .abs()
            .mul_pow10(u32::from(self.places))
            .cmp(&self.limit);
        let met = match self.comparison {
            Comparison::AtLeast => side.is_ge(),
            Comparison::Over => side.is_gt(),
            Comparison::UpTo => side.is_le(),
            Comparison::Below => side.is_lt(),
        };
        Outcome { met, compared }
    }
}

/// The units a rate names: each once, in the order written, and where each is.
#[derive(Default)]
struct Units<'a> {
    written: Vec<&'a str>,
    positions: BTreeMap<&'a str, usize>,
}

/// The tree of `rate`, adding the units it names to `units` and its percentages to `share`.
fn plant<'a>(
    rate: &'a LevyRate,
    scale: u16,
    units: &mut Units<'a>,
    share: &mut Ratio,
) -> Result<Tree, Error> {
    let mut parts = |rates: &'a [LevyRate]| {
        rates
            .iter()
            .map(|rate| plant(rate, scale, units, share))
            .collect::<Result<Vec<_>, _>>()
    };
    Ok(match &rate.kind {
        RateKind::Sum(rates) => Tree::Sum(parts(rates)?),
        RateKind::Greatest(rates) => Tree::Greatest(parts(rates)?),
        RateKind::Least(rates) => Tree::Least(parts(rates)?),
        RateKind::Percent(percent) => {
            let own = percent.parse::<Ratio>()?.div(&Ratio::from(100))?;
            *share = share.add(&own);
            Tree::Percent(own)
        }
        // `gate` has refused another currency than the rule's
        RateKind::PerUnit { amount, unit, .. } => {
            let unit = *units.positions.entry(unit).or_insert_with(|| {
                units.written.push(unit);
                units.written.len() - 1
            });
            let steps = Ratio::new(Int::ONE.mul_pow10(u32::from(scale)), 1)?;
            Tree::PerUnit {
                unit,
                each: Ratio::from_decimal(parse_decimal(amount)?).mul(&steps),
            }
        }
    })
}

impl Tree {
    /// The exact value on a line, of `base` and the quantities in the levy's units. `picks` gets
    /// the choice of every greatest and least, outer ones first, those not chosen too. `None` for a
    /// greatest or least of amounts of both signs.
    fn evaluate(
        &self,
        base: &Ratio,
        quantities: &[&Ratio],
        picks: &mut Vec<usize>,
    ) -> Option<Ratio> {
        let (parts, wanted) = match self {
            Self::Percent(share) => return Some(base.mul(share)),
            Self::PerUnit { unit, each } => return Some(quantities[*unit].mul(each)),
            Self::Sum(parts) => {
                return parts.iter().try_fold(Ratio::ZERO, |sum, part| {
                    Some(sum.add(&part.evaluate(base, quantities, picks)?))
                });
            }
            Self::Greatest(parts) => (parts, core::cmp::Ordering::Greater),
            Self::Least(parts) => (parts, core::cmp::Ordering::Less),
        };
        let place = picks.len();
        picks.push(0);
        let mut values = parts
            .iter()
            .map(|part| part.evaluate(base, quantities, picks))
            .collect::<Option<Vec<_>>>()?;
        if values.iter().any(|value| *value > Ratio::ZERO)
            && values.iter().any(|value| *value < Ratio::ZERO)
        {
            return None;
        }
        let mut chosen = 0;
        for at in 1..values.len() {
            // the first of equal magnitudes stays
            if values[at].abs().cmp(&values[chosen].abs()) == wanted {
                chosen = at;
            }
        }
        picks[place] = chosen;
        Some(values.swap_remove(chosen))
    }
}

impl CompiledLevy<'_> {
    /// Takes the magnitude of `exact` to the bound it is strictly past, keeping its sign, and says
    /// which. Nothing to tax is not raised to the minimum.
    fn clamp(&self, exact: &mut Ratio) -> Option<BoundSide> {
        let sign = exact.numer().signum();
        if sign == 0 {
            return None;
        }
        let magnitude = exact.abs();
        let (side, limit) = match (&self.min, &self.max) {
            (Some(min), _) if magnitude < *min => (BoundSide::Min, min),
            (_, Some(max)) if magnitude > *max => (BoundSide::Max, max),
            _ => return None,
        };
        *exact = if sign < 0 { limit.neg() } else { limit.clone() };
        Some(side)
    }

    /// The line's quantities in the levy's units, which `read` has found there.
    fn quantities<'q>(&self, line: &'q Read<'_>) -> Vec<&'q Ratio> {
        self.units
            .iter()
            .map(|unit| &line.quantities[*unit].value)
            .collect()
    }
}

impl Read<'_> {
    /// A fault of the levy `id`, which the line lists.
    fn fault(&self, fault: DocumentFault, line: usize, id: &str) -> AssessError {
        AssessError::Document {
            fault,
            line,
            levy: self.listed.iter().position(|listed| listed == id),
        }
    }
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
            if line.consignment.as_deref() == Some("") {
                return Err(fault(DocumentFault::EmptyConsignment));
            }
            // every quantity given is checked, whether a levy asks for it or not
            let mut quantities = BTreeMap::new();
            for (unit, quantity) in &line.quantities {
                if unit.is_empty() {
                    return Err(fault(DocumentFault::EmptyUnit));
                }
                if quantities.contains_key(unit.as_str()) {
                    return Err(fault(DocumentFault::DuplicateUnit));
                }
                let quantity =
                    Quantity::parse(quantity).map_err(|_| fault(DocumentFault::Quantity))?;
                quantities.insert(unit.as_str(), quantity);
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
                let needed = &self.levies[levy].units;
                if needed.iter().any(|unit| !quantities.contains_key(unit)) {
                    return Err(fault(DocumentFault::MissingQuantity));
                }
                let when = &self.levies[levy].when;
                if line.consignment.is_none()
                    && when.iter().any(|test| test.on == Scope::Consignment)
                {
                    return Err(fault(DocumentFault::MissingConsignment));
                }
            }
            read.push(Read {
                id: &line.id,
                amounts,
                named,
                listed: &line.levies,
                consignment: line.consignment.as_deref(),
                quantities,
            });
        }
        Ok(read)
    }

    /// A quantity left positive on a credit would charge an amount per unit again, so each one a
    /// line's levies ask for has the sign of the line's amounts together, or one of them is zero.
    fn check_signs(&self, lines: &[Read<'_>]) -> Result<(), AssessError> {
        for (at, line) in lines.iter().enumerate() {
            let total = line.price().signum();
            for levy in line.named.iter().map(|&levy| &self.levies[levy]) {
                if levy
                    .quantities(line)
                    .iter()
                    .any(|quantity| quantity.numer().signum() * total < 0)
                {
                    return Err(line.fault(DocumentFault::OppositeSigns, at, levy.id));
                }
            }
        }
        Ok(())
    }

    /// Every levy that a line names, rounded: in the order of the lines, then the rule's. Each
    /// levy is wholly rounded before the next, and those rounded over the document come last.
    fn figures<'a>(&self, lines: &[Read<'a>]) -> Result<Vec<Figure>, AssessError> {
        let mut shared = Shared::new(lines);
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
                    picks: Vec::new(),
                    met: true,
                    when: Vec::new(),
                    bound: None,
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
                self.figure_out(lines, &starts, &mut figures, &mut shared, at)?;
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
        // worked out levy by levy, so that the first fault is the one TypeScript finds
        for (index, levy) in self.levies.iter().enumerate() {
            if levy.level == Level::Document {
                for &at in &naming[index] {
                    self.figure_out(lines, &starts, &mut figures, &mut shared, at)?;
                }
            }
        }
        if let Some(&first) = together.first() {
            // `build` has checked that they all have one step and mode
            let levy = &self.levies[figures[first].levy];
            round_together(&mut figures, &together, &levy.step, levy.mode)?;
        }
        Ok(figures)
    }

    /// What `name`, an amount or an earlier levy as it was rounded, adds up to over the lines
    /// `members`.
    fn sum_over(
        &self,
        name: usize,
        members: &[usize],
        lines: &[Read<'_>],
        starts: &[usize],
        figures: &[Figure],
    ) -> Int {
        members.iter().fold(Int::ZERO, |sum, &line| {
            if name < self.amounts.len() {
                return &sum + &lines[line].amounts[name];
            }
            let own = &figures[starts[line]..starts[line + 1]];
            // a levy the line doesn't name is zero
            match own.binary_search_by_key(&(name - self.amounts.len()), |figure| figure.levy) {
                Ok(found) => &sum + &own[found].amount,
                Err(_) => sum,
            }
        })
    }

    /// What each condition of the levy of the figure at `at` finds: all of them, whether or not
    /// an earlier one failed.
    fn outcomes<'a>(
        &self,
        lines: &[Read<'a>],
        starts: &[usize],
        figures: &[Figure],
        shared: &mut Shared<'a>,
        at: usize,
    ) -> Vec<Outcome> {
        let Figure { line, levy, .. } = figures[at];
        let tests = &self.levies[levy].when;
        tests
            .iter()
            .enumerate()
            .map(|(index, test)| {
                let consignment = match test.on {
                    Scope::Line => {
                        let compared = test.of.iter().fold(Int::ZERO, |sum, &name| {
                            &sum + &self.sum_over(name, &[line], lines, starts, figures)
                        });
                        return test.compare(compared);
                    }
                    // `read` has found it there
                    Scope::Consignment => lines[line].consignment,
                    Scope::Document => None,
                };
                if let Some(found) = shared.outcomes.get(&(levy, index, consignment)) {
                    return found.clone();
                }
                let members = match consignment {
                    Some(consignment) => &shared.consignments[consignment],
                    None => &shared.all,
                };
                let compared = test.of.iter().fold(Int::ZERO, |sum, &name| {
                    let part = shared
                        .sums
                        .entry((name, consignment))
                        .or_insert_with(|| self.sum_over(name, members, lines, starts, figures));
                    &sum + part
                });
                let outcome = test.compare(compared);
                shared
                    .outcomes
                    .insert((levy, index, consignment), outcome.clone());
                outcome
            })
            .collect()
    }

    /// The base and exact value of the figure at `at`, from the amounts of its line and the
    /// levies before it as they were rounded, what its conditions find and which bound it hit. A
    /// levy that doesn't apply is zero, and its rate isn't evaluated.
    fn figure_out<'a>(
        &self,
        lines: &[Read<'a>],
        starts: &[usize],
        figures: &mut [Figure],
        shared: &mut Shared<'a>,
        at: usize,
    ) -> Result<(), AssessError> {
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
        figures[at].base = base.clone();
        let when = self.outcomes(lines, starts, figures, shared, at);
        figures[at].met = when.iter().all(|outcome| outcome.met);
        figures[at].when = when;
        if !figures[at].met {
            return Ok(());
        }
        let compiled = &self.levies[levy];
        let read = &lines[line];
        let mut picks = Vec::new();
        figures[at].exact = compiled
            .tree
            .evaluate(
                &Ratio::new(base, 1)?,
                &compiled.quantities(read),
                &mut picks,
            )
            .ok_or_else(|| read.fault(DocumentFault::MixedSigns, line, compiled.id))?;
        figures[at].bound = compiled.clamp(&mut figures[at].exact);
        figures[at].picks = picks;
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
        let specific = named
            .iter()
            .any(|&levy| !self.levies[levy].units.is_empty());
        Ok(Some(Solved {
            net,
            levies,
            specific,
        }))
    }

    /// What each levy of a line comes to whatever the net, in the rule's order: its amounts per
    /// unit, and its percentages of such parts of earlier levies.
    fn fixed_parts(&self, line: &Read<'_>) -> Vec<Ratio> {
        let mut parts: Vec<(usize, Ratio)> = Vec::with_capacity(line.named.len());
        for &levy in &line.named {
            let compiled = &self.levies[levy];
            let mut of = Ratio::ZERO;
            for &part in &compiled.base {
                // a levy the line doesn't name is zero
                if part >= self.amounts.len()
                    && let Ok(found) =
                        parts.binary_search_by_key(&(part - self.amounts.len()), |&(levy, _)| levy)
                {
                    of = of.add(&parts[found].1);
                }
            }
            // the percentages of no base are nothing: what is left of the rate is per unit
            let own = compiled
                .tree
                .evaluate(&Ratio::ZERO, &compiled.quantities(line), &mut Vec::new())
                .expect("inclusive prices have no greatest or least");
            parts.push((levy, own.add(&of.mul(&compiled.share))));
        }
        parts.into_iter().map(|(_, part)| part).collect()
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
        // each line's price less the parts that don't depend on its net
        let mut left = Vec::with_capacity(lines.len());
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
            let fixed = if solved[set].specific {
                self.fixed_parts(line)
            } else {
                Vec::new()
            };
            let price = fixed
                .iter()
                .fold(Ratio::new(line.price(), 1)?, |price, part| price.sub(part));
            for (position, (&levy, share)) in line.named.iter().zip(&solved[set].levies).enumerate()
            {
                let of_net = price.mul(share);
                figures.push(Figure {
                    line: at,
                    levy,
                    base: Int::ZERO,
                    exact: match fixed.get(position) {
                        Some(part) => of_net.add(part),
                        None => of_net,
                    },
                    amount: Int::ZERO,
                    picks: Vec::new(),
                    met: true,
                    when: Vec::new(),
                    bound: None,
                });
            }
            left.push(price);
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
            let exact = group
                .iter()
                .fold(Ratio::ZERO, |sum, &at| sum.add(&left[at]))
                .mul(&solved[set].net);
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
            let exact = left[at].mul(&solved[set_of[at]].net);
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
                // no quantity was taxed if the levy doesn't apply
                quantities: levy
                    .units
                    .iter()
                    .filter(|_| figure.met)
                    .map(|&unit| (unit.into(), line.quantities[unit].written()))
                    .collect(),
                picks: figure.picks.clone(),
                bound: figure.bound,
                when: figure
                    .when
                    .iter()
                    .map(|outcome| {
                        Ok(LevyTest {
                            met: outcome.met,
                            compared: self.major(&Ratio::new(outcome.compared.clone(), 1)?)?,
                        })
                    })
                    .collect::<Result<_, Error>>()?,
            });
            let sum = sums[figure.levy].get_or_insert(Sum {
                base: Int::ZERO,
                exact: BTreeMap::new(),
                amount: Int::ZERO,
            });
            // a base that wasn't taxed is left out of the total
            if figure.met {
                sum.base = &sum.base + &figure.base;
            }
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

impl<'a> Shared<'a> {
    fn new(lines: &[Read<'a>]) -> Self {
        let mut consignments: BTreeMap<&str, Vec<usize>> = BTreeMap::new();
        for (at, line) in lines.iter().enumerate() {
            if let Some(consignment) = line.consignment {
                consignments.entry(consignment).or_default().push(at);
            }
        }
        Self {
            consignments,
            all: (0..lines.len()).collect(),
            sums: BTreeMap::new(),
            outcomes: BTreeMap::new(),
        }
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

impl Quantity {
    fn parse(text: &str) -> Result<Self, Error> {
        let Decimal {
            mut digits,
            mut scale,
            written,
        } = parse_decimal(text)?;
        // an exponent can leave zeros after the point
        let ten = Int::from(10);
        while scale > 0 {
            let (shorter, rest) = digits.div_rem(&ten);
            if !rest.is_zero() {
                break;
            }
            (digits, scale) = (shorter, scale - 1);
        }
        let value = Ratio::from_decimal(Decimal {
            digits: digits.clone(),
            scale,
            written,
        });
        Ok(Self {
            digits,
            scale,
            value,
        })
    }

    fn written(&self) -> String {
        let mut text = String::new();
        // writing to a string doesn't fail
        let _ = write_scaled(&mut text, &self.digits, self.scale);
        text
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
        rule.check_signs(&read)?;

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
