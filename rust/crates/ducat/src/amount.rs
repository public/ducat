//! The arithmetic `Money` and `AnyMoney` share: an exact count of 10^−scale units.

use core::cmp::Ordering;
use core::fmt;

use crate::decimal::{Decimal, MAX_SCALE, faithful_decimal, parse_decimal, write_scaled};
use crate::int::IntSum;
use crate::rounding::{Rounding, RoundingInput, rescale_ratio};
use crate::{CurrencyCode, Error, Int, Ratio};

/// `units × 10^−scale`, with `scale` at most `MAX_SCALE`.
#[derive(Clone, Debug)]
pub(crate) struct Amount {
    pub(crate) units: Int,
    pub(crate) scale: u16,
}

pub(crate) const fn check_scale(scale: u16) -> Result<u16, Error> {
    if scale > MAX_SCALE {
        Err(Error::InvalidScale)
    } else {
        Ok(scale)
    }
}

/// `up` and `down`, the powers of ten that take `from` to `to`.
const fn shift(from: u16, to: u16) -> (u32, u32) {
    if to >= from {
        ((to - from) as u32, 0)
    } else {
        (0, (from - to) as u32)
    }
}

impl Amount {
    pub(crate) fn new(units: Int, scale: u16) -> Result<Self, Error> {
        Ok(Self {
            units,
            scale: check_scale(scale)?,
        })
    }

    pub(crate) fn from_decimal(
        decimal: &Decimal,
        scale: u16,
        rounding: Rounding,
    ) -> Result<Self, Error> {
        let scale = check_scale(scale)?;
        let (up, down) = shift(decimal.scale, scale);
        Ok(Self {
            units: rescale_ratio(&decimal.digits, &Int::ONE, &Int::ONE, up, down, rounding)?,
            scale,
        })
    }

    pub(crate) fn parse(text: &str, scale: u16, rounding: Rounding) -> Result<Self, Error> {
        Self::from_decimal(&parse_decimal(text)?, scale, rounding)
    }

    /// A float under ducat's rule: at its shortest form, rounded with `rounding`, and (when
    /// `check_digits`) with at most 15 significant digits. The checks run in ducat's order: the
    /// scale (`InvalidScale`), then the value (`NotFinite`), then the rounding, then the digits,
    /// so NaN at a scale past `MAX_SCALE` is a scale error and `0.1 + 0.2` at a scale of 2 a
    /// rounding error.
    pub(crate) fn from_f64(
        value: f64,
        scale: u16,
        rounding: Rounding,
        check_digits: bool,
    ) -> Result<Self, Error> {
        let scale = check_scale(scale)?;
        let amount = Self::from_decimal(&faithful_decimal(value, false)?, scale, rounding)?;
        if check_digits {
            faithful_decimal(value, true)?;
        }
        Ok(amount)
    }

    /// The smallest scale, at least `minimum`, that keeps the value exact: trailing zeros dropped,
    /// never digits added (a value at or below `minimum` stays as it is).
    #[cfg(any(feature = "math", feature = "fixed"))]
    pub(crate) fn trim_scale(&self, minimum: u16) -> Result<Self, Error> {
        let minimum = check_scale(minimum)?;
        let ten = Int::from(10u8);
        let (mut units, mut scale) = (self.units.clone(), self.scale);
        while scale > minimum {
            let (quotient, rest) = units.div_rem(&ten);
            if !rest.is_zero() {
                break;
            }
            units = quotient;
            scale -= 1;
        }
        Ok(Self { units, scale })
    }

    /// The smallest exact scale that is at least `minimum`: [`Self::trim_scale`], then zeros up
    /// to the minimum.
    #[cfg(feature = "math")]
    pub(crate) fn fit_scale(&self, minimum: u16) -> Result<Self, Error> {
        let trimmed = self.trim_scale(minimum)?;
        if trimmed.scale >= minimum {
            return Ok(trimmed);
        }
        trimmed.rescale(minimum, Rounding::Unnecessary)
    }

    pub(crate) fn rescale(&self, scale: u16, rounding: Rounding) -> Result<Self, Error> {
        let scale = check_scale(scale)?;
        if scale == self.scale {
            return Ok(self.clone());
        }
        let (up, down) = shift(self.scale, scale);
        Ok(Self {
            units: rescale_ratio(&self.units, &Int::ONE, &Int::ONE, up, down, rounding)?,
            scale,
        })
    }

    /// The whole major units, truncated toward zero, and what is left in 10^−scale units, with
    /// the amount's sign: (12, 34) for 12.34 and (−12, −34) for −12.34.
    pub(crate) fn parts(&self) -> (Int, Int) {
        if self.scale == 0 {
            return (self.units.clone(), Int::ZERO);
        }
        self.units
            .div_rem(&Int::ONE.mul_pow10(u32::from(self.scale)))
    }

    /// The units at a larger (or equal) scale, exactly.
    fn units_at(&self, scale: u16) -> Int {
        self.units
            .mul_pow10(u32::from(scale.saturating_sub(self.scale)))
    }

    /// `self × factor`, rounded once to `scale`.
    #[cfg(feature = "fixed")]
    pub(crate) fn mul_ratio(
        &self,
        factor: &Ratio,
        scale: u16,
        rounding: Rounding,
    ) -> Result<Self, Error> {
        let scale = check_scale(scale)?;
        let (up, down) = shift(self.scale, scale);
        Ok(Self {
            units: rescale_ratio(
                &self.units,
                factor.numer(),
                factor.denom(),
                up,
                down,
                rounding,
            )?,
            scale,
        })
    }

    /// `self × num / den` (`den` positive, not necessarily reduced), rounded once to `scale`.
    pub(crate) fn round_parts(
        &self,
        num: &Int,
        den: &Int,
        scale: u16,
        rounding: Rounding,
    ) -> Result<Self, Error> {
        let scale = check_scale(scale)?;
        let (up, down) = shift(self.scale, scale);
        Ok(Self {
            units: rescale_ratio(&self.units, num, den, up, down, rounding)?,
            scale,
        })
    }

    /// `self × num / den` (`den` positive) in `currency`, rounded once: with a mode to `scale`,
    /// with a policy to the policy's scale and increment. Every operation that takes a
    /// [`RoundingInput`] rounds through here.
    pub(crate) fn round_input(
        &self,
        num: &Int,
        den: &Int,
        scale: u16,
        rounding: RoundingInput,
        currency: CurrencyCode,
    ) -> Result<Self, Error> {
        // `currency` is only read by a policy
        let _ = currency;
        match rounding {
            RoundingInput::Mode(mode) => self.round_parts(num, den, scale, mode),
            #[cfg(feature = "policy")]
            RoundingInput::Policy(policy) => policy.round_product(self, num, den, currency),
        }
    }

    /// `self × factor` in `currency`, rounded once as [`Amount::round_input`] does.
    pub(crate) fn mul_input(
        &self,
        factor: &Ratio,
        scale: u16,
        rounding: RoundingInput,
        currency: CurrencyCode,
    ) -> Result<Self, Error> {
        self.round_input(factor.numer(), factor.denom(), scale, rounding, currency)
    }

    /// `self ÷ divisor`, rounded once to `scale`.
    #[cfg(feature = "fixed")]
    pub(crate) fn div_ratio(
        &self,
        divisor: &Ratio,
        scale: u16,
        rounding: Rounding,
    ) -> Result<Self, Error> {
        self.mul_ratio(&divisor.recip()?, scale, rounding)
    }

    /// `self + other`, exactly, at the larger scale. Two inline amounts at one scale are one
    /// `checked_add`; anything else (an overflow, a heap value, unequal scales) takes
    /// [`Amount::add_general`], which gives the same result.
    #[inline]
    pub(crate) fn add(&self, other: &Self) -> Self {
        if self.scale == other.scale {
            if let (Some(left), Some(right)) = (self.units.to_i128(), other.units.to_i128()) {
                if let Some(units) = left.checked_add(right) {
                    return Self {
                        units: Int::from(units),
                        scale: self.scale,
                    };
                }
            }
        }
        self.add_general(other)
    }

    /// `self − other`, as [`Amount::add`]: one `checked_sub` on the inline path, else
    /// [`Amount::sub_general`].
    #[inline]
    pub(crate) fn sub(&self, other: &Self) -> Self {
        if self.scale == other.scale {
            if let (Some(left), Some(right)) = (self.units.to_i128(), other.units.to_i128()) {
                if let Some(units) = left.checked_sub(right) {
                    return Self {
                        units: Int::from(units),
                        scale: self.scale,
                    };
                }
            }
        }
        self.sub_general(other)
    }

    /// `self + other` by aligning both to the larger scale: any scales, any sizes. The reference
    /// for [`Amount::add`]'s inline path, and its fallback.
    pub(crate) fn add_general(&self, other: &Self) -> Self {
        let scale = self.scale.max(other.scale);
        Self {
            units: self.units_at(scale) + other.units_at(scale),
            scale,
        }
    }

    /// `self − other` by aligning both to the larger scale, as [`Amount::add_general`].
    pub(crate) fn sub_general(&self, other: &Self) -> Self {
        let scale = self.scale.max(other.scale);
        Self {
            units: self.units_at(scale) - other.units_at(scale),
            scale,
        }
    }

    pub(crate) fn neg(&self) -> Self {
        Self {
            units: -&self.units,
            scale: self.scale,
        }
    }

    pub(crate) fn abs(&self) -> Self {
        Self {
            units: self.units.abs(),
            scale: self.scale,
        }
    }

    /// The order of the two values, whatever their scales.
    pub(crate) fn cmp_value(&self, other: &Self) -> Ordering {
        if self.scale == other.scale {
            return self.units.cmp(&other.units);
        }
        let scale = self.scale.max(other.scale);
        self.units_at(scale).cmp(&other.units_at(scale))
    }

    /// The value at its smallest exact scale (trailing zeros dropped): equal values give the same
    /// key, whatever their scales and however their units are held, so it is what `Hash` uses.
    pub(crate) fn normalized(&self) -> (Int, u16) {
        if self.units.is_zero() {
            return (Int::ZERO, 0);
        }
        let ten = Int::from(10u8);
        let (mut units, mut scale) = (self.units.clone(), self.scale);
        while scale > 0 {
            let (quotient, remainder) = units.div_rem(&ten);
            if !remainder.is_zero() {
                break;
            }
            units = quotient;
            scale -= 1;
        }
        (units, scale)
    }

    /// Whether the two hold the same units at the same scale.
    pub(crate) fn identical(&self, other: &Self) -> bool {
        self.scale == other.scale && self.units == other.units
    }

    pub(crate) fn write(&self, f: &mut dyn fmt::Write) -> fmt::Result {
        write_scaled(f, &self.units, self.scale)
    }
}

/// A running sum of amounts: the units at the largest scale seen so far, in an [`IntSum`] (an
/// `i128` with `checked_add`, moving to the heap once on overflow and staying there). Adding the
/// amounts one by one into it gives what folding them with [`Amount::add`] from the same start
/// gives, value and scale, without building an amount per step.
#[derive(Clone, Debug)]
pub(crate) struct AmountSum {
    total: IntSum,
    scale: u16,
}

impl AmountSum {
    /// Zero at `scale` (a valid scale: the currency's exponent, or 0).
    pub(crate) const fn zero(scale: u16) -> Self {
        Self {
            total: IntSum::Small(0),
            scale,
        }
    }

    /// A sum starting at `start`, at its scale.
    #[cfg(any(feature = "math", feature = "convert"))]
    pub(crate) fn starting_at(start: &Amount) -> Self {
        Self {
            total: IntSum::new(&start.units),
            scale: start.scale,
        }
    }

    /// `sum += amount`, at the larger of the two scales.
    #[inline]
    pub(crate) fn add(&mut self, amount: &Amount) {
        if amount.scale > self.scale {
            self.total.mul_pow10(u32::from(amount.scale - self.scale));
            self.scale = amount.scale;
        }
        self.total
            .add_scaled(&amount.units, u32::from(self.scale - amount.scale));
    }

    /// The sum.
    pub(crate) fn finish(self) -> Amount {
        Amount {
            units: self.total.finish(),
            scale: self.scale,
        }
    }
}

/// Anything that can be read as an exact factor: a [`Ratio`], an integer, or a decimal or fraction
/// string (`"1.075"`, `"1/3"`). A float is not a factor: convert it explicitly with
/// [`Ratio::try_from`], which applies the binary64 rule.
pub trait Factor {
    /// The factor as an exact ratio.
    ///
    /// # Errors
    ///
    /// Whatever building the [`Ratio`] fails with: [`Error::Syntax`] for a string outside the
    /// grammar, [`Error::DivisionByZero`] for `"1/0"`, and so on.
    fn to_ratio(self) -> Result<Ratio, Error>;
}

impl Factor for Ratio {
    fn to_ratio(self) -> Result<Ratio, Error> {
        Ok(self)
    }
}

impl Factor for &Ratio {
    fn to_ratio(self) -> Result<Ratio, Error> {
        Ok(self.clone())
    }
}

impl Factor for &str {
    fn to_ratio(self) -> Result<Ratio, Error> {
        self.parse()
    }
}

macro_rules! integer_factor {
    ($($integer:ty),*) => {$(
        impl Factor for $integer {
            fn to_ratio(self) -> Result<Ratio, Error> {
                Ok(Ratio::from(self))
            }
        }
    )*};
}
integer_factor!(i8, i16, i32, i64, i128, u8, u16, u32, u64, u128, usize, Int);
