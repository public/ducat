//! Rules for taxes, duties and fees set by law: the rates, what each is levied on, when it
//! applies, its minimum and maximum, and how it is rounded. ducat ships no rates and doesn't decide
//! which levy applies to which goods. Every figure here is an illustration.
//!
//! **This module checks rules; it doesn't assess them.** Calculating the levies of a document
//! (ducat's `assess`) isn't ported yet, so a [`LevyRule`] can be built, compared and kept, and
//! nothing more. For one percentage on one amount, `ducat::tax` calculates today.
//!
//! A [`LevyRule`] follows the rules of ducat's `levyRule`: it can only be made by
//! [`LevyRuleBuilder::build`], which refuses one that could not be assessed, and can't be changed
//! afterwards. Every refusal is of the neutral kind [`ErrorKind::Range`](crate::ErrorKind::Range).
//!
//! `==` compares rules and their parts as they were made, not by what they would calculate. A rate
//! keeps its decimals' text, so `"5"`, `"+5"` and `"5.00"` differ. A threshold or bound is compared
//! by its value and decimal places, so `"5"` differs from `"5.00"` but not from `"+5"`. Anything
//! given as its default (a scale, a mode, a base of all the amounts) differs from one left out.
//!
//! ```
//! use ducat::CurrencyCode;
//! use ducat::levies::{Level, Levy, LevyRate, LevyRounding, LevyRule, Prices};
//!
//! let eur = CurrencyCode::iso("EUR")?;
//! let rule = LevyRule::builder(eur, Prices::Exclusive, LevyRounding::new(Level::Line))
//!     .levy(Levy::new("vat", LevyRate::percent("20")?))
//!     .build()?;
//! # let _ = rule;
//! # Ok::<(), ducat::Error>(())
//! ```
//!
//! Several amounts, a levy on a levy, "the greater of" two rates, a threshold and a minimum:
//!
//! ```
//! use ducat::levies::{
//!     Bound, Comparison, Condition, Level, Levy, LevyRate, LevyRounding, LevyRule, Prices, Scope,
//! };
//! use ducat::CurrencyCode;
//!
//! let eur = CurrencyCode::iso("EUR")?;
//! // 10%, but at least 2 per kg, on consignments over 150 EUR, and no less than 5 EUR
//! let duty = Levy::new(
//!     "duty",
//!     LevyRate::greatest(vec![
//!         LevyRate::percent("10")?,
//!         LevyRate::per_unit("2", "kg", None)?,
//!     ])?,
//! )
//! .base(["goods"])
//! .when(Condition::new(Scope::Consignment, ["goods"], Comparison::Over, "150", eur)?)
//! .min(Bound::new(Scope::Consignment, "5", None)?)
//! // a bound per consignment or document needs rounding per rate
//! .rounding(LevyRounding::new(Level::Rate));
//! let vat = Levy::new("vat", LevyRate::percent("20")?).base(["goods", "freight", "duty"]);
//!
//! let rule = LevyRule::builder(eur, Prices::Exclusive, LevyRounding::new(Level::Line))
//!     .amounts(["goods", "freight"])
//!     .levy(duty)
//!     .levy(vat)
//!     .build()?;
//! # let _ = rule;
//! # Ok::<(), ducat::Error>(())
//! ```
//!
//! # What a rule must satisfy
//!
//! - The rule's id (if any), the amount names, the levy ids and the units are not empty. No two
//!   amounts or levies share a name. There is at least one amount (by default `price`); there may be
//!   no levy.
//! - [`Levy::base`] and a [`Condition`] name amounts and **earlier** levies, at least one, each once.
//!   Without a base a levy is on all the amounts.
//! - A rate's decimals are `[+-]digits[.digits][e[+-]digits]`, with at most 1000 decimal places and
//!   an exponent of at most 1000; a percentage may be two of them around one `/`. **The number of
//!   digits isn't limited**, so bound the size of untrusted input first. Rates nest at most
//!   [`MAX_RATE_DEPTH`] deep, and a list holds at least one.
//! - A rounding's scale is at most [`MAX_SCALE`], its increment from 1 to 2^53 − 1, and its mode
//!   one that mirrors a credit note: not `Ceil`, `Floor`, `HalfCeil` or `HalfFloor`.
//! - The rule's step is its increment at its scale (by default the currency's exponent). A levy's
//!   rounding replaces the whole of the rule's, its defaults too, and its step must be a multiple
//!   of the rule's. The payable rounding may be finer.
//! - Levies rounded per document share one step and mode, and no base or condition names one.
//! - A condition's and a bound's amount is a decimal of zero or more. A levy's minimum and maximum
//!   share one scope; in one currency the minimum isn't above the maximum; in the rule's currency
//!   each is a multiple of the levy's step. A bound per consignment or document needs rounding per
//!   rate.
//! - With [`Prices::Inclusive`] there is one amount, every base includes it, and no levy has a
//!   greatest or least, its own rounding, a condition or a bound.
//! - One currency code has one exponent throughout a rule (a
//!   [`CurrencyCode::custom`](crate::CurrencyCode::custom) code can be made with any).

use alloc::collections::{BTreeMap, BTreeSet};
use alloc::string::String;
use alloc::vec::Vec;
use core::fmt;

use crate::decimal::{Decimal, MAX_SCALE, parse_decimal};
use crate::{CurrencyCode, Error, Int, Ratio, Rounding};

// Assessment, private until all of it is ported. Its tests need the exact figures and rates that
// `convert` has; `levies` itself doesn't turn it on.
#[cfg(all(test, feature = "convert"))]
mod assess;
#[cfg(all(test, feature = "convert"))]
mod assess_json;
#[cfg(all(test, feature = "convert"))]
mod assess_tests;
#[cfg(all(test, feature = "convert"))]
mod rule_json;
#[cfg(all(test, feature = "convert"))]
pub(crate) use assess::{Assessment, LevyDocument, LevyLine};

/// The most rates inside one another, the levy's own rate being the first.
pub const MAX_RATE_DEPTH: u8 = 10;

/// The largest rounding increment, 2^53 − 1.
const MAX_INCREMENT: u64 = (1 << 53) - 1;

/// The amount of a rule that names none.
const PRICE: &str = "price";

/// Why a levy rule, or a part of one, was refused. It comes in [`Error::LevyRule`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum RuleFault {
    /// An empty rule id, amount name, levy id or unit.
    EmptyName,
    /// A name used twice: among the amounts and levies, or in one base or condition.
    DuplicateName,
    /// No amounts.
    NoAmounts,
    /// More than one amount with inclusive prices.
    InclusiveAmounts,
    /// A percentage, quantity rate or amount that isn't a decimal within its limits.
    Decimal,
    /// A percentage with a zero denominator.
    ZeroDenominator,
    /// A condition's or bound's amount below zero.
    NegativeAmount,
    /// A sum, greatest or least of no rates.
    EmptyRate,
    /// Rates more than [`MAX_RATE_DEPTH`] deep.
    TooDeep,
    /// A base or condition that names nothing.
    NoNames,
    /// A base or condition that names no amount or earlier levy.
    UnknownName,
    /// A base without the amount, with inclusive prices.
    InclusiveBase,
    /// A levy's own rounding with inclusive prices.
    InclusiveRounding,
    /// A greatest or least with inclusive prices.
    InclusivePick,
    /// A condition or bound with inclusive prices.
    InclusiveLimit,
    /// A rounding scale above [`MAX_SCALE`].
    Scale,
    /// A rounding increment that isn't from 1 to 2^53 − 1.
    Increment,
    /// A rounding mode that doesn't mirror a credit note: `Ceil`, `Floor`, `HalfCeil` or
    /// `HalfFloor`. Use `Expand`, `Trunc`, `HalfExpand` or `HalfTrunc`.
    Mode,
    /// A levy's step that isn't a multiple of the rule's.
    StepNotMultiple,
    /// A minimum and a maximum over different scopes.
    BoundScopes,
    /// A minimum above the maximum.
    MinAboveMax,
    /// A bound in the rule's currency that isn't a multiple of the levy's step.
    BoundOffStep,
    /// A bound per consignment or document on a levy that isn't rounded per rate.
    BoundLevel,
    /// Levies rounded per document with different steps or modes.
    DocumentStep,
    /// A base or condition that names a levy rounded per document.
    DocumentReference,
    /// One currency code with two exponents.
    CurrencyExponent,
}

impl fmt::Display for RuleFault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::EmptyName => "an id, amount name or unit is empty",
            Self::DuplicateName => "a name is used twice",
            Self::NoAmounts => "a rule needs at least one amount",
            Self::InclusiveAmounts => "inclusive prices take one amount",
            Self::Decimal => "not a decimal with at most 1000 decimal places and exponent",
            Self::ZeroDenominator => "a percentage has a zero denominator",
            Self::NegativeAmount => "a condition's or bound's amount is below zero",
            Self::EmptyRate => "a sum, greatest or least needs at least one rate",
            Self::TooDeep => "rates nest more than 10 deep",
            Self::NoNames => "a base or condition names nothing",
            Self::UnknownName => "a base or condition names no amount or earlier levy",
            Self::InclusiveBase => "with inclusive prices a base must include the amount",
            Self::InclusiveRounding => "inclusive prices don't allow a levy's own rounding",
            Self::InclusivePick => "inclusive prices don't allow a greatest or least",
            Self::InclusiveLimit => "inclusive prices don't allow a condition or a bound",
            Self::Scale => "a rounding scale is at most 1000",
            Self::Increment => "a rounding increment is from 1 to 2^53 - 1",
            Self::Mode => {
                "the rounding mode doesn't mirror a credit note: use expand, trunc, halfExpand or halfTrunc"
            }
            Self::StepNotMultiple => "the levy's rounding step isn't a multiple of the rule's",
            Self::BoundScopes => "min and max differ in scope",
            Self::MinAboveMax => "min is above max",
            Self::BoundOffStep => "a bound isn't a multiple of the levy's rounding step",
            Self::BoundLevel => {
                "a bound per consignment or document needs rounding level rate"
            }
            Self::DocumentStep => "levies rounded per document need one step and mode",
            Self::DocumentReference => {
                "a base or condition names a levy that is rounded per document"
            }
            Self::CurrencyExponent => "a currency code has two different exponents",
        })
    }
}

/// A fault of no particular levy.
fn fault(fault: RuleFault) -> Error {
    Error::LevyRule { fault, levy: None }
}

fn decimal(text: &str) -> Result<Decimal, Error> {
    parse_decimal(text).map_err(|_| fault(RuleFault::Decimal))
}

/// A decimal of zero or more.
fn threshold(text: &str) -> Result<Decimal, Error> {
    let value = decimal(text)?;
    if value.digits.is_negative() {
        return Err(fault(RuleFault::NegativeAmount));
    }
    Ok(value)
}

fn strings<I: IntoIterator<Item: Into<String>>>(names: I) -> Vec<String> {
    names.into_iter().map(Into::into).collect()
}

/// Whether the prices given already hold the levies.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Prices {
    /// Levies are added to the amounts.
    Exclusive,
    /// The one amount of a line already holds them.
    Inclusive,
}

/// What a levy is rounded together over.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Level {
    /// Each line on its own.
    Line,
    /// The lines of one levy.
    Rate,
    /// Every line and levy rounded at this level.
    Document,
}

/// What a condition's amounts are summed over, and what a bound applies to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Scope {
    /// The line.
    Line,
    /// The lines of its consignment.
    Consignment,
    /// Every line.
    Document,
}

/// How a condition compares a sum with its threshold.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Comparison {
    /// At or above it (≥).
    AtLeast,
    /// Above it (>).
    Over,
    /// At or below it (≤).
    UpTo,
    /// Below it (<).
    Below,
}

/// A rate: a percentage of a levy's base, an amount per unit of quantity, or the sum, greatest or
/// least of rates. It is at most [`MAX_RATE_DEPTH`] deep.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LevyRate {
    kind: RateKind,
    /// 1 for a percentage or a quantity rate, else one more than its deepest part.
    depth: u8,
}

/// The decimals are kept as written.
#[derive(Clone, Debug, PartialEq, Eq)]
enum RateKind {
    Percent(String),
    PerUnit {
        amount: String,
        unit: String,
        currency: Option<CurrencyCode>,
    },
    Sum(Vec<LevyRate>),
    Greatest(Vec<LevyRate>),
    Least(Vec<LevyRate>),
}

impl LevyRate {
    /// A percentage of the levy's base: a decimal (`"7.7"`, `"-15"`) or two around one slash
    /// (`"1/3"`).
    ///
    /// # Errors
    ///
    /// [`RuleFault::Decimal`] or [`RuleFault::ZeroDenominator`].
    pub fn percent(percent: &str) -> Result<Self, Error> {
        // Ratio reads exactly this grammar; its value isn't needed to check a rule
        percent.parse::<Ratio>().map_err(|error| {
            fault(match error {
                Error::DivisionByZero => RuleFault::ZeroDenominator,
                _ => RuleFault::Decimal,
            })
        })?;
        Ok(Self {
            kind: RateKind::Percent(percent.into()),
            depth: 1,
        })
    }

    /// `amount`, a decimal of either sign, per `unit` of a line's quantity, in `currency` or else
    /// the rule's. The unit is compared exactly, and nothing is converted.
    ///
    /// # Errors
    ///
    /// [`RuleFault::Decimal`], or [`RuleFault::EmptyName`] for an empty unit.
    pub fn per_unit(
        amount: &str,
        unit: impl Into<String>,
        currency: Option<CurrencyCode>,
    ) -> Result<Self, Error> {
        decimal(amount)?;
        let unit = unit.into();
        if unit.is_empty() {
            return Err(fault(RuleFault::EmptyName));
        }
        Ok(Self {
            kind: RateKind::PerUnit {
                amount: amount.into(),
                unit,
                currency,
            },
            depth: 1,
        })
    }

    /// The rates added.
    ///
    /// # Errors
    ///
    /// [`RuleFault::EmptyRate`] or [`RuleFault::TooDeep`].
    pub fn sum(rates: Vec<Self>) -> Result<Self, Error> {
        Self::list(rates, RateKind::Sum)
    }

    /// The one of the greatest magnitude.
    ///
    /// # Errors
    ///
    /// [`RuleFault::EmptyRate`] or [`RuleFault::TooDeep`].
    pub fn greatest(rates: Vec<Self>) -> Result<Self, Error> {
        Self::list(rates, RateKind::Greatest)
    }

    /// The one of the least magnitude.
    ///
    /// # Errors
    ///
    /// [`RuleFault::EmptyRate`] or [`RuleFault::TooDeep`].
    pub fn least(rates: Vec<Self>) -> Result<Self, Error> {
        Self::list(rates, RateKind::Least)
    }

    fn list(rates: Vec<Self>, kind: fn(Vec<Self>) -> RateKind) -> Result<Self, Error> {
        let Some(deepest) = rates.iter().map(|rate| rate.depth).max() else {
            return Err(fault(RuleFault::EmptyRate));
        };
        if deepest >= MAX_RATE_DEPTH {
            return Err(fault(RuleFault::TooDeep));
        }
        Ok(Self {
            kind: kind(rates),
            depth: deepest + 1,
        })
    }

    /// A percentage's text.
    #[cfg(all(test, feature = "convert"))]
    pub(crate) fn written_percent(&self) -> Option<&str> {
        match &self.kind {
            RateKind::Percent(percent) => Some(percent),
            _ => None,
        }
    }

    fn parts(&self) -> &[Self] {
        match &self.kind {
            RateKind::Sum(parts) | RateKind::Greatest(parts) | RateKind::Least(parts) => parts,
            RateKind::Percent(_) | RateKind::PerUnit { .. } => &[],
        }
    }

    /// Whether it takes a greatest or least somewhere.
    fn picks(&self) -> bool {
        matches!(self.kind, RateKind::Greatest(_) | RateKind::Least(_))
            || self.parts().iter().any(Self::picks)
    }

    /// Calls `visit` with the currency of every quantity rate that writes one.
    fn currencies(
        &self,
        visit: &mut impl FnMut(CurrencyCode) -> Result<(), RuleFault>,
    ) -> Result<(), RuleFault> {
        if let RateKind::PerUnit {
            currency: Some(currency),
            ..
        } = self.kind
        {
            visit(currency)?;
        }
        self.parts()
            .iter()
            .try_for_each(|part| part.currencies(visit))
    }
}

/// How a rule or a levy is rounded. What isn't set is: the currency's exponent, an increment of 1
/// and [`Rounding::HalfExpand`]. [`LevyRuleBuilder::build`] checks it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[must_use]
pub struct LevyRounding {
    level: Level,
    places: PayableRounding,
}

impl LevyRounding {
    /// Rounding at `level`, with the defaults.
    pub fn new(level: Level) -> Self {
        Self {
            level,
            places: PayableRounding::default(),
        }
    }

    /// The decimal places rounded to.
    pub fn scale(mut self, scale: u16) -> Self {
        self.places = self.places.scale(scale);
        self
    }

    /// Round to a multiple of this many units of the scale.
    pub fn increment(mut self, increment: u64) -> Self {
        self.places = self.places.increment(increment);
        self
    }

    /// The rounding mode.
    pub fn mode(mut self, mode: Rounding) -> Self {
        self.places = self.places.mode(mode);
        self
    }
}

/// The cash rounding of what is payable, with the same defaults as a [`LevyRounding`]. It may be
/// finer than the rule's step.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[must_use]
pub struct PayableRounding {
    scale: Option<u16>,
    increment: Option<u64>,
    mode: Option<Rounding>,
}

impl PayableRounding {
    /// The decimal places rounded to.
    pub fn scale(mut self, scale: u16) -> Self {
        self.scale = Some(scale);
        self
    }

    /// Round to a multiple of this many units of the scale.
    pub fn increment(mut self, increment: u64) -> Self {
        self.increment = Some(increment);
        self
    }

    /// The rounding mode.
    pub fn mode(mut self, mode: Rounding) -> Self {
        self.mode = Some(mode);
        self
    }

    /// The scale, increment and mode with the defaults filled in.
    fn resolve(self, currency: CurrencyCode) -> Result<(u16, u64, Rounding), RuleFault> {
        let scale = self.scale.unwrap_or(u16::from(currency.exponent()));
        let increment = self.increment.unwrap_or(1);
        let mode = self.mode.unwrap_or(Rounding::HalfExpand);
        if scale > MAX_SCALE {
            return Err(RuleFault::Scale);
        }
        if !(1..=MAX_INCREMENT).contains(&increment) {
            return Err(RuleFault::Increment);
        }
        match mode {
            Rounding::Ceil | Rounding::Floor | Rounding::HalfCeil | Rounding::HalfFloor => {
                Err(RuleFault::Mode)
            }
            Rounding::HalfEven
            | Rounding::HalfExpand
            | Rounding::HalfTrunc
            | Rounding::Expand
            | Rounding::Trunc
            | Rounding::Unnecessary => Ok((scale, increment, mode)),
        }
    }
}

/// A condition of a levy: the sum of some amounts and earlier levies over a scope, compared with a
/// threshold.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Condition {
    on: Scope,
    of: Vec<String>,
    comparison: Comparison,
    threshold: Decimal,
    currency: CurrencyCode,
}

impl Condition {
    /// The sum of `of` over `on` compared with `amount`, a decimal of zero or more, in `currency`.
    /// The names in `of` are checked by [`LevyRuleBuilder::build`].
    ///
    /// # Errors
    ///
    /// [`RuleFault::Decimal`] or [`RuleFault::NegativeAmount`].
    pub fn new<I: IntoIterator<Item: Into<String>>>(
        on: Scope,
        of: I,
        comparison: Comparison,
        amount: &str,
        currency: CurrencyCode,
    ) -> Result<Self, Error> {
        Ok(Self {
            on,
            of: strings(of),
            comparison,
            threshold: threshold(amount)?,
            currency,
        })
    }
}

/// A levy's minimum or maximum.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bound {
    per: Scope,
    amount: Decimal,
    currency: Option<CurrencyCode>,
}

impl Bound {
    /// `amount`, a decimal of zero or more, per `per`, in `currency` or else the rule's.
    ///
    /// # Errors
    ///
    /// [`RuleFault::Decimal`] or [`RuleFault::NegativeAmount`].
    pub fn new(per: Scope, amount: &str, currency: Option<CurrencyCode>) -> Result<Self, Error> {
        Ok(Self {
            per,
            amount: threshold(amount)?,
            currency,
        })
    }
}

/// One levy of a rule, checked against the rest of it by [`LevyRuleBuilder::build`].
#[derive(Clone, Debug, PartialEq, Eq)]
#[must_use]
pub struct Levy {
    id: String,
    rate: LevyRate,
    base: Option<Vec<String>>,
    when: Vec<Condition>,
    min: Option<Bound>,
    max: Option<Bound>,
    rounding: Option<LevyRounding>,
}

impl Levy {
    /// The levy `id` at `rate`, on all the amounts.
    pub fn new(id: impl Into<String>, rate: LevyRate) -> Self {
        Self {
            id: id.into(),
            rate,
            base: None,
            when: Vec::new(),
            min: None,
            max: None,
            rounding: None,
        }
    }

    /// What the levy is computed on: amounts and earlier levies. An empty list is refused; not
    /// calling this means all the amounts.
    pub fn base<I: IntoIterator<Item: Into<String>>>(mut self, names: I) -> Self {
        self.base = Some(strings(names));
        self
    }

    /// Adds a condition; the levy applies when all of them hold.
    pub fn when(mut self, condition: Condition) -> Self {
        self.when.push(condition);
        self
    }

    /// The least the levy comes to.
    pub fn min(mut self, bound: Bound) -> Self {
        self.min = Some(bound);
        self
    }

    /// The most the levy comes to.
    pub fn max(mut self, bound: Bound) -> Self {
        self.max = Some(bound);
        self
    }

    /// The levy's own rounding, which replaces the whole of the rule's.
    pub fn rounding(mut self, rounding: LevyRounding) -> Self {
        self.rounding = Some(rounding);
        self
    }
}

/// A checked rule. See the [module](self) for what that means; make one with
/// [`LevyRule::builder`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LevyRule(LevyRuleBuilder);

/// The parts of a [`LevyRule`], not yet checked.
#[derive(Clone, Debug, PartialEq, Eq)]
#[must_use]
pub struct LevyRuleBuilder {
    id: Option<String>,
    currency: CurrencyCode,
    prices: Prices,
    amounts: Option<Vec<String>>,
    levies: Vec<Levy>,
    rounding: LevyRounding,
    payable: Option<PayableRounding>,
}

impl LevyRule {
    /// Starts a rule in `currency`, with no levies and the one amount `price`.
    pub fn builder(
        currency: CurrencyCode,
        prices: Prices,
        rounding: LevyRounding,
    ) -> LevyRuleBuilder {
        LevyRuleBuilder {
            id: None,
            currency,
            prices,
            amounts: None,
            levies: Vec::new(),
            rounding,
            payable: None,
        }
    }
}

impl LevyRuleBuilder {
    /// The rule's id.
    pub fn id(mut self, id: impl Into<String>) -> Self {
        self.id = Some(id.into());
        self
    }

    /// The amounts each line gives, such as `["price", "discount"]`. An empty list is refused.
    pub fn amounts<I: IntoIterator<Item: Into<String>>>(mut self, names: I) -> Self {
        self.amounts = Some(strings(names));
        self
    }

    /// Adds a levy. Levies are calculated in the order added.
    pub fn levy(mut self, levy: Levy) -> Self {
        self.levies.push(levy);
        self
    }

    /// The cash rounding of what is payable.
    pub fn payable(mut self, rounding: PayableRounding) -> Self {
        self.payable = Some(rounding);
        self
    }

    /// Checks the rule.
    ///
    /// # Errors
    ///
    /// [`Error::LevyRule`], with the position of the levy at fault if it is one's.
    pub fn build(self) -> Result<LevyRule, Error> {
        self.check()?;
        Ok(LevyRule(self))
    }

    fn check(&self) -> Result<(), Error> {
        // first, so that no step or bound is compared across two exponents of one code
        self.check_currencies()?;
        if self.id.as_deref() == Some("") {
            return Err(fault(RuleFault::EmptyName));
        }
        // where each amount and levy is, which is also what a later base may name
        let mut names = BTreeMap::new();
        match &self.amounts {
            None => {
                names.insert(PRICE, 0);
            }
            Some(amounts) => {
                if amounts.is_empty() {
                    return Err(fault(RuleFault::NoAmounts));
                }
                for (at, name) in amounts.iter().enumerate() {
                    add_name(&mut names, name, at).map_err(fault)?;
                }
                if self.prices == Prices::Inclusive && amounts.len() > 1 {
                    return Err(fault(RuleFault::InclusiveAmounts));
                }
            }
        }
        let amounts = names.len();
        let (scale, increment, mode) =
            self.rounding.places.resolve(self.currency).map_err(fault)?;
        let finest = Step {
            units: Int::from(increment),
            mode,
        };
        let mut checked = Checked {
            names,
            amounts,
            scale,
            finest,
            document: Vec::new(),
            document_step: None,
        };
        for (index, levy) in self.levies.iter().enumerate() {
            self.check_levy(levy, &mut checked)
                .map_err(|fault| Error::LevyRule {
                    fault,
                    levy: Some(index),
                })?;
        }
        if let Some(payable) = self.payable {
            payable.resolve(self.currency).map_err(fault)?;
        }
        Ok(())
    }

    fn check_currencies(&self) -> Result<(), Error> {
        let code = String::from(self.currency.as_str());
        let mut exponents = BTreeMap::from([(code, self.currency.exponent())]);
        let mut visit = |currency: CurrencyCode| {
            let known = *exponents
                .entry(String::from(currency.as_str()))
                .or_insert_with(|| currency.exponent());
            if known == currency.exponent() {
                Ok(())
            } else {
                Err(RuleFault::CurrencyExponent)
            }
        };
        for (index, levy) in self.levies.iter().enumerate() {
            let conditions = levy.when.iter().map(|condition| condition.currency);
            let bounds = [&levy.min, &levy.max]
                .into_iter()
                .flatten()
                .filter_map(|bound| bound.currency);
            levy.rate
                .currencies(&mut visit)
                .and_then(|()| conditions.chain(bounds).try_for_each(&mut visit))
                .map_err(|fault| Error::LevyRule {
                    fault,
                    levy: Some(index),
                })?;
        }
        Ok(())
    }

    /// Checks `levy` against the rule and the levies before it, then adds it to them.
    fn check_levy<'a>(&self, levy: &'a Levy, rule: &mut Checked<'a>) -> Result<(), RuleFault> {
        if levy.id.is_empty() {
            return Err(RuleFault::EmptyName);
        }
        if rule.names.contains_key(levy.id.as_str()) {
            return Err(RuleFault::DuplicateName);
        }
        if let Some(base) = &levy.base {
            rule.check_names(base)?;
        }
        if self.prices == Prices::Inclusive {
            check_inclusive(levy, &rule.names)?;
        }
        for condition in &levy.when {
            rule.check_names(&condition.of)?;
        }
        let rounding = levy.rounding.unwrap_or(self.rounding);
        let step = match levy.rounding {
            None => rule.finest.clone(),
            Some(own) => rule.step(own.places.resolve(self.currency)?)?,
        };
        self.check_bounds(levy, rounding.level, &step.units, rule.scale)?;

        let document = rounding.level == Level::Document;
        if document {
            if rule
                .document_step
                .as_ref()
                .is_some_and(|first| *first != step)
            {
                return Err(RuleFault::DocumentStep);
            }
            rule.document_step = Some(step);
        }
        rule.names
            .insert(levy.id.as_str(), rule.amounts + rule.document.len());
        rule.document.push(document);
        Ok(())
    }

    fn check_bounds(
        &self,
        levy: &Levy,
        level: Level,
        step: &Int,
        scale: u16,
    ) -> Result<(), RuleFault> {
        let currency = |bound: &Bound| bound.currency.unwrap_or(self.currency);
        if let (Some(min), Some(max)) = (&levy.min, &levy.max) {
            if min.per != max.per {
                return Err(RuleFault::BoundScopes);
            }
            let (low, high) = (&min.amount, &max.amount);
            if currency(min) == currency(max)
                && low.digits.mul_pow10(u32::from(high.scale))
                    > high.digits.mul_pow10(u32::from(low.scale))
            {
                return Err(RuleFault::MinAboveMax);
            }
        }
        for bound in [&levy.min, &levy.max].into_iter().flatten() {
            if currency(bound) == self.currency {
                let amount = &bound.amount;
                let value = amount.digits.mul_pow10(u32::from(scale));
                let (_, rest) = value.div_rem(&step.mul_pow10(u32::from(amount.scale)));
                if !rest.is_zero() {
                    return Err(RuleFault::BoundOffStep);
                }
            }
            if bound.per != Scope::Line && level != Level::Rate {
                return Err(RuleFault::BoundLevel);
            }
        }
        Ok(())
    }
}

/// What inclusive prices don't allow a levy. They have one amount, whose position is 0.
fn check_inclusive(levy: &Levy, names: &BTreeMap<&str, usize>) -> Result<(), RuleFault> {
    if levy.rate.picks() {
        return Err(RuleFault::InclusivePick);
    }
    let without_amount =
        |base: &Vec<String>| !base.iter().any(|name| names.get(name.as_str()) == Some(&0));
    if levy.base.as_ref().is_some_and(without_amount) {
        return Err(RuleFault::InclusiveBase);
    }
    if levy.rounding.is_some() {
        return Err(RuleFault::InclusiveRounding);
    }
    if !levy.when.is_empty() || levy.min.is_some() || levy.max.is_some() {
        return Err(RuleFault::InclusiveLimit);
    }
    Ok(())
}

fn add_name<'a>(
    names: &mut BTreeMap<&'a str, usize>,
    name: &'a str,
    at: usize,
) -> Result<(), RuleFault> {
    if name.is_empty() {
        return Err(RuleFault::EmptyName);
    }
    match names.insert(name, at) {
        None => Ok(()),
        Some(_) => Err(RuleFault::DuplicateName),
    }
}

/// A rounding's step, in units of the rule's scale.
#[derive(Clone, PartialEq, Eq)]
struct Step {
    units: Int,
    mode: Rounding,
}

/// What the levies checked so far leave for the next.
struct Checked<'a> {
    names: BTreeMap<&'a str, usize>,
    /// How many of `names` are amounts.
    amounts: usize,
    scale: u16,
    /// The rule's step: every levy's is a multiple of it.
    finest: Step,
    /// For each levy, whether it is rounded per document.
    document: Vec<bool>,
    document_step: Option<Step>,
}

impl Checked<'_> {
    /// The names of a base or condition: at least one, each once, and none a levy rounded per
    /// document, which has no rounded amount until all of them are computed.
    fn check_names(&self, written: &[String]) -> Result<(), RuleFault> {
        if written.is_empty() {
            return Err(RuleFault::NoNames);
        }
        let mut seen = BTreeSet::new();
        for name in written {
            let &at = self
                .names
                .get(name.as_str())
                .ok_or(RuleFault::UnknownName)?;
            if !seen.insert(at) {
                return Err(RuleFault::DuplicateName);
            }
            if at
                .checked_sub(self.amounts)
                .is_some_and(|levy| self.document[levy])
            {
                return Err(RuleFault::DocumentReference);
            }
        }
        Ok(())
    }

    fn step(&self, (scale, increment, mode): (u16, u64, Rounding)) -> Result<Step, RuleFault> {
        let increment = Int::from(increment);
        let units = if scale > self.scale {
            let (units, rest) =
                increment.div_rem(&Int::ONE.mul_pow10(u32::from(scale - self.scale)));
            if !rest.is_zero() {
                return Err(RuleFault::StepNotMultiple);
            }
            units
        } else {
            increment.mul_pow10(u32::from(self.scale - scale))
        };
        if !units.div_rem(&self.finest.units).1.is_zero() {
            return Err(RuleFault::StepNotMultiple);
        }
        Ok(Step { units, mode })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ErrorKind;
    use alloc::format;
    use alloc::string::ToString;
    use alloc::vec;

    fn eur() -> CurrencyCode {
        CurrencyCode::build(b"EUR", 2)
    }

    fn usd() -> CurrencyCode {
        CurrencyCode::build(b"USD", 2)
    }

    fn line() -> LevyRounding {
        LevyRounding::new(Level::Line)
    }

    fn rate() -> LevyRate {
        LevyRate::percent("5").unwrap()
    }

    fn rule() -> LevyRuleBuilder {
        LevyRule::builder(eur(), Prices::Exclusive, line())
    }

    fn inclusive() -> LevyRuleBuilder {
        LevyRule::builder(eur(), Prices::Inclusive, line())
    }

    fn levy(id: &str) -> Levy {
        Levy::new(id, rate())
    }

    #[track_caller]
    fn refused<T: fmt::Debug>(result: Result<T, Error>, why: RuleFault) {
        let error = result.expect_err("refused");
        assert_eq!(error.kind(), ErrorKind::Range, "{error}");
        assert!(
            matches!(error, Error::LevyRule { fault, .. } if fault == why),
            "{error:?}, not {why:?}"
        );
    }

    #[track_caller]
    fn accepted(rule: LevyRuleBuilder) {
        rule.build().expect("accepted");
    }

    fn on(of: &[&str]) -> Condition {
        Condition::new(Scope::Line, of.to_vec(), Comparison::Over, "1", eur()).unwrap()
    }

    fn bound(per: Scope, amount: &str, currency: Option<CurrencyCode>) -> Bound {
        Bound::new(per, amount, currency).unwrap()
    }

    #[test]
    fn names() {
        accepted(rule());
        accepted(rule().id("r").levy(levy("a")));
        refused(rule().id("").build(), RuleFault::EmptyName);
        refused(rule().levy(levy("")).build(), RuleFault::EmptyName);
        refused(rule().amounts(["a", ""]).build(), RuleFault::EmptyName);
        refused(rule().amounts(["a", "a"]).build(), RuleFault::DuplicateName);
        refused(rule().levy(levy("price")).build(), RuleFault::DuplicateName);
        refused(
            rule().levy(levy("a")).levy(levy("a")).build(),
            RuleFault::DuplicateName,
        );
        // with other amounts, "price" is free
        accepted(rule().amounts(["goods"]).levy(levy("price")));
        refused(rule().amounts([""; 0]).build(), RuleFault::NoAmounts);
        refused(
            inclusive().amounts(["a", "b"]).build(),
            RuleFault::InclusiveAmounts,
        );
    }

    #[test]
    fn a_base_and_a_condition_name_amounts_and_earlier_levies() {
        let cases: [(&[&str], Option<RuleFault>); 7] = [
            (&["price"], None),
            (&["price", "a"], None),
            (&[], Some(RuleFault::NoNames)),
            (&["price", "price"], Some(RuleFault::DuplicateName)),
            (&["b"], Some(RuleFault::UnknownName)),
            (&["c"], Some(RuleFault::UnknownName)),
            (&["freight"], Some(RuleFault::UnknownName)),
        ];
        for (names, why) in cases {
            let based = levy("b").base(names.to_vec());
            let conditional = levy("b").when(on(names));
            for second in [based, conditional] {
                let built = rule().levy(levy("a")).levy(second).levy(levy("c")).build();
                match why {
                    None => {
                        built.expect("accepted");
                    }
                    Some(why) => refused(built, why),
                }
            }
        }
    }

    #[test]
    fn an_omitted_base_or_condition_is_not_an_empty_one() {
        accepted(rule().levy(levy("a")));
        refused(
            rule().levy(levy("a").base([""; 0])).build(),
            RuleFault::NoNames,
        );
        // the default base is the amounts alone, never an earlier levy
        let document = levy("a").rounding(LevyRounding::new(Level::Document));
        accepted(rule().levy(document.clone()).levy(levy("b")));
        refused(
            rule().levy(document).levy(levy("b").base(["a"])).build(),
            RuleFault::DocumentReference,
        );
    }

    #[test]
    fn decimals() {
        let long = format!("1.{}", "0".repeat(1000));
        for good in [
            "7.7", "-15", "+1", "1.9e1", "1/3", "1.5/2", "0", "-0.0", "1e1000", &long,
        ] {
            LevyRate::percent(good).expect(good);
        }
        let longer = format!("{long}0");
        for bad in [
            "", "1.", ".5", "1/2/3", "1 ", "١", "1e1001", "1e-1001", "/2", "2/", &longer,
        ] {
            refused(LevyRate::percent(bad), RuleFault::Decimal);
        }
        refused(LevyRate::percent("1/0"), RuleFault::ZeroDenominator);
        refused(LevyRate::percent("1/-0.00"), RuleFault::ZeroDenominator);

        LevyRate::per_unit("-2.5", " kg", None).unwrap();
        refused(LevyRate::per_unit("1/2", "kg", None), RuleFault::Decimal);
        refused(LevyRate::per_unit("1", "", None), RuleFault::EmptyName);

        Bound::new(Scope::Line, "-0.00", None).unwrap();
        refused(
            Bound::new(Scope::Line, "-0.0000000000000000001", None),
            RuleFault::NegativeAmount,
        );
        refused(Bound::new(Scope::Line, "1/2", None), RuleFault::Decimal);
        refused(
            Condition::new(Scope::Line, ["price"], Comparison::Over, "-1", eur()),
            RuleFault::NegativeAmount,
        );
        refused(
            Condition::new(Scope::Line, ["price"], Comparison::Over, "x", eur()),
            RuleFault::Decimal,
        );
    }

    #[test]
    fn a_rate_keeps_its_text() {
        assert_ne!(
            LevyRate::percent("5").unwrap(),
            LevyRate::percent("5.00").unwrap()
        );
        assert_ne!(rate(), LevyRate::percent("+5").unwrap());
        // a bound keeps the places written, not the text
        let five = bound(Scope::Line, "5", None);
        assert_ne!(five, bound(Scope::Line, "5.00", None));
        assert_eq!(five, bound(Scope::Line, "+5", None));
        // a default that is given isn't one left out
        assert_ne!(line(), line().mode(Rounding::HalfExpand));
        assert_ne!(levy("a"), levy("a").base(["price"]));
    }

    #[test]
    fn rates_are_at_most_ten_deep() {
        type Nest = fn(Vec<LevyRate>) -> Result<LevyRate, Error>;
        let kinds: [Nest; 3] = [LevyRate::sum, LevyRate::greatest, LevyRate::least];
        for nest in kinds {
            refused(nest(vec![]), RuleFault::EmptyRate);
        }
        let mut deep = rate();
        for depth in 2..=10 {
            // a shallow part beside the deep one
            deep = kinds[depth % 3](vec![rate(), deep]).unwrap();
            assert_eq!(usize::from(deep.depth), depth);
        }
        accepted(rule().levy(Levy::new("a", deep.clone())));
        for nest in kinds {
            refused(nest(vec![rate(), deep.clone()]), RuleFault::TooDeep);
            refused(nest(vec![deep.clone(), rate()]), RuleFault::TooDeep);
        }
    }

    #[test]
    fn rounding_limits() {
        let ok = [
            line().scale(1000),
            line().increment(1),
            line().increment(MAX_INCREMENT),
        ];
        for rounding in ok {
            accepted(LevyRule::builder(eur(), Prices::Exclusive, rounding));
        }
        let bad = [
            (line().scale(1001), RuleFault::Scale),
            (line().increment(0), RuleFault::Increment),
            (line().increment(MAX_INCREMENT + 1), RuleFault::Increment),
        ];
        for (rounding, why) in bad {
            refused(
                LevyRule::builder(eur(), Prices::Exclusive, rounding).build(),
                why,
            );
            refused(rule().levy(levy("a").rounding(rounding)).build(), why);
            refused(rule().payable(rounding.places).build(), why);
        }
        for mode in Rounding::ALL {
            let built = rule().payable(PayableRounding::default().mode(mode));
            if matches!(
                mode,
                Rounding::Ceil | Rounding::Floor | Rounding::HalfCeil | Rounding::HalfFloor
            ) {
                refused(built.build(), RuleFault::Mode);
            } else {
                accepted(built);
            }
        }
    }

    #[test]
    fn a_levy_step_is_a_multiple_of_the_rules() {
        let with = |main: LevyRounding, own: LevyRounding| {
            LevyRule::builder(eur(), Prices::Exclusive, main).levy(levy("a").rounding(own))
        };
        // the levy's scale defaults to the currency's, not the rule's
        accepted(with(line().scale(4), line()));
        refused(
            with(line().scale(0), line()).build(),
            RuleFault::StepNotMultiple,
        );
        // as does its increment
        refused(
            with(line().increment(5), line()).build(),
            RuleFault::StepNotMultiple,
        );
        refused(
            with(line().increment(2), line().increment(5)).build(),
            RuleFault::StepNotMultiple,
        );
        // a finer scale with a step the rule's scale can hold
        accepted(with(line().increment(5), line().scale(4).increment(500)));
        refused(
            with(line(), line().scale(4).increment(150)).build(),
            RuleFault::StepNotMultiple,
        );
        refused(
            with(line(), line().scale(1000)).build(),
            RuleFault::StepNotMultiple,
        );
        // payable may be finer, and needn't be a multiple
        accepted(
            LevyRule::builder(eur(), Prices::Exclusive, line().increment(5))
                .payable(PayableRounding::default().scale(3).increment(7)),
        );
    }

    #[test]
    fn document_levies_share_a_step_and_mode_and_are_not_named() {
        let document = || LevyRounding::new(Level::Document);
        let pair = |first: LevyRounding, second: LevyRounding| {
            rule()
                .levy(levy("a").rounding(first))
                .levy(levy("b").rounding(second))
        };
        accepted(pair(document(), document()));
        accepted(pair(
            document().scale(1).increment(1),
            document().increment(10),
        ));
        accepted(pair(document().mode(Rounding::HalfExpand), document()));
        refused(
            pair(document(), document().increment(5)).build(),
            RuleFault::DocumentStep,
        );
        refused(
            pair(document(), document().mode(Rounding::HalfEven)).build(),
            RuleFault::DocumentStep,
        );
        // the rule's own level counts for a levy without one
        refused(
            LevyRule::builder(eur(), Prices::Exclusive, document())
                .levy(levy("a"))
                .levy(levy("b").base(["a"]))
                .build(),
            RuleFault::DocumentReference,
        );
        // a document levy may name a line levy
        accepted(
            rule()
                .levy(levy("a"))
                .levy(levy("b").base(["a"]).rounding(document())),
        );
        refused(
            rule()
                .levy(levy("a").rounding(document()))
                .levy(levy("b").when(on(&["a"])))
                .build(),
            RuleFault::DocumentReference,
        );
    }

    #[test]
    fn bounds() {
        let both = |low: &str, high: &str, currency| {
            rule().levy(levy("a").min(bound(Scope::Line, low, None)).max(bound(
                Scope::Line,
                high,
                currency,
            )))
        };
        accepted(both("5", "5.00", None));
        accepted(both("6", "5", Some(usd())));
        refused(both("6", "5", None).build(), RuleFault::MinAboveMax);
        refused(both("6", "5", Some(eur())).build(), RuleFault::MinAboveMax);
        refused(both("50.01", "50", None).build(), RuleFault::MinAboveMax);
        // only a bound in the rule's currency must be on the step
        refused(
            rule()
                .levy(levy("a").max(bound(Scope::Line, "5.001", None)))
                .build(),
            RuleFault::BoundOffStep,
        );
        accepted(rule().levy(levy("a").max(bound(Scope::Line, "5.001", Some(usd())))));
        accepted(rule().levy(levy("a").min(bound(Scope::Line, "5.000", None))));
        // the levy's step, not the rule's
        refused(
            rule()
                .levy(
                    levy("a")
                        .rounding(line().scale(0))
                        .min(bound(Scope::Line, "5.50", None)),
                )
                .build(),
            RuleFault::BoundOffStep,
        );
        refused(
            rule()
                .levy(levy("a").min(bound(Scope::Line, "1", None)).max(bound(
                    Scope::Document,
                    "2",
                    None,
                )))
                .build(),
            RuleFault::BoundScopes,
        );
        for per in [Scope::Consignment, Scope::Document] {
            for level in [Level::Line, Level::Rate, Level::Document] {
                let built = rule().levy(
                    levy("a")
                        .rounding(LevyRounding::new(level))
                        .max(bound(per, "1", None)),
                );
                if level == Level::Rate {
                    accepted(built);
                } else {
                    refused(built.build(), RuleFault::BoundLevel);
                }
            }
        }
    }

    #[test]
    fn inclusive_prices() {
        accepted(
            inclusive()
                .levy(levy("a"))
                .levy(levy("b").base(["a", "price"])),
        );
        refused(
            inclusive()
                .levy(levy("a"))
                .levy(levy("b").base(["a"]))
                .build(),
            RuleFault::InclusiveBase,
        );
        let greatest = LevyRate::greatest(vec![rate()]).unwrap();
        let nested = LevyRate::sum(vec![greatest]).unwrap();
        refused(
            inclusive().levy(Levy::new("a", nested)).build(),
            RuleFault::InclusivePick,
        );
        accepted(inclusive().levy(Levy::new("a", LevyRate::sum(vec![rate()]).unwrap())));
        refused(
            inclusive().levy(levy("a").rounding(line())).build(),
            RuleFault::InclusiveRounding,
        );
        for limited in [
            levy("a").when(on(&["price"])),
            levy("a").min(bound(Scope::Line, "1", None)),
            levy("a").max(bound(Scope::Line, "1", None)),
        ] {
            refused(inclusive().levy(limited).build(), RuleFault::InclusiveLimit);
        }
    }

    #[test]
    fn one_code_has_one_exponent() {
        let two = CurrencyCode::custom("PTS", 2).unwrap();
        let four = CurrencyCode::custom("PTS", 4).unwrap();
        let rule = || LevyRule::builder(two, Prices::Exclusive, line());
        let per_unit = |currency| {
            let part = LevyRate::per_unit("1", "kg", Some(currency)).unwrap();
            Levy::new("a", LevyRate::sum(vec![part]).unwrap())
        };
        let condition = |currency| {
            levy("a").when(
                Condition::new(Scope::Line, ["price"], Comparison::Over, "1", currency).unwrap(),
            )
        };
        // off the step at exponent 2, were it taken for the rule's currency
        let min = |currency| levy("a").min(bound(Scope::Line, "0.001", Some(currency)));
        accepted(rule().levy(per_unit(two)));
        accepted(rule().levy(condition(two)));
        accepted(rule().levy(min(eur())));
        for levy in [per_unit(four), condition(four), min(four)] {
            refused(rule().levy(levy).build(), RuleFault::CurrencyExponent);
        }
        // two exponents of a code that isn't the rule's
        let mut second = condition(four);
        second.id = "b".into();
        refused(
            self::rule().levy(per_unit(two)).levy(second).build(),
            RuleFault::CurrencyExponent,
        );
    }

    #[test]
    fn an_error_says_which_levy_and_why() {
        let error = rule().levy(levy("a")).levy(levy("a")).build().unwrap_err();
        assert_eq!(
            error,
            Error::LevyRule {
                fault: RuleFault::DuplicateName,
                levy: Some(1)
            }
        );
        assert_eq!(
            error.to_string(),
            "levy rule, levy at index 1: a name is used twice"
        );
        assert_eq!(
            rule().id("").build().unwrap_err().to_string(),
            "levy rule: an id, amount name or unit is empty"
        );
    }
}
