//! Exact, typed money: a Rust port of [@ducatjs/money](https://github.com/public/ducat), verified
//! against ducat's conformance suite.
//!
//! - [`Money<C>`] is an amount in a currency known at compile time (`Money<Eur>`), and
//!   [`AnyMoney`] one whose currency is known only at run time. Both are an exact count of
//!   10^−scale units of any size ([`Int`]: machine arithmetic while it is small, growing
//!   onto the heap beyond), and never use floats in arithmetic.
//! - Every operation that may round takes a [`Rounding`]; there is no default.
//! - Every factor (multiplier, divisor, rate) is an exact [`Ratio`].
//! - Fallible operations return [`Result`] with an [`Error`].
//!
//! ```
//! use ducat::{AnyMoney, Money, Rounding};
//! use ducat::iso::{Eur, Gbp};
//!
//! let net: Money<Gbp> = "9.99".parse()?;
//! assert_eq!(net.divide("1.2", Rounding::HalfEven)?.to_string(), "8.32 GBP");
//!
//! let bill: Money<Eur> = "100.00".parse()?;
//! let third = bill.divide(3, Rounding::Trunc)?;
//! assert_eq!(third.to_decimal(), "33.33");
//!
//! let any: AnyMoney = "12.34 EUR".parse()?;
//! assert_eq!(Money::<Eur>::try_from(any)?, "12.34".parse::<Money<Eur>>()?);
//! # Ok::<(), ducat::Error>(())
//! ```
//!
//! The optional `tz` feature (off by default; it implies `std`) reads Adyen's Creation Date in an
//! account's IANA time zone (`convert::adyen_fx::adyen_rate_with`). It embeds the IANA time zone
//! database that jiff bundles (tzdb 2026f with jiff 1.0.0) and never reads the host's, so its
//! results follow that bundled version.
#![cfg_attr(not(feature = "std"), no_std)]
#![forbid(unsafe_code)]
#![warn(missing_docs)]

extern crate alloc;

// the test glue that the integration tests share names this crate and `std` as they do
#[cfg(all(test, feature = "levies", feature = "convert"))]
extern crate self as ducat;
#[cfg(all(test, feature = "levies", feature = "convert"))]
extern crate std;

/// Defines the ISO marker types, from the generated table.
#[cfg(feature = "iso")]
macro_rules! iso_markers {
    ($($name:ident = $code:literal, $exponent:literal, $doc:literal;)*) => {$(
        #[doc = $doc]
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name;

        impl $crate::Currency for $name {
            const CODE: $crate::CurrencyCode = $crate::currency::__iso_or_panic($code);
        }
    )*};
}

#[cfg(feature = "allocate")]
pub mod allocate;
mod amount;
mod any;
#[cfg(feature = "cash")]
pub mod cash;
#[cfg(feature = "convert")]
pub mod convert;
#[cfg(feature = "crypto")]
pub mod crypto;
#[cfg(feature = "currencies")]
pub mod currencies;
mod currency;
#[cfg(any(
    feature = "cash",
    feature = "crypto",
    feature = "currencies",
    feature = "historic",
    feature = "territories"
))]
#[rustfmt::skip] // generated: tests/it/currency_data.rs checks it byte for byte
mod currency_data;
#[cfg(any(feature = "finance", feature = "convert"))]
mod date;
mod decimal;
mod error;
#[cfg(feature = "exact")]
pub mod exact;
#[cfg(feature = "excel")]
pub mod excel;
#[cfg(feature = "finance")]
pub mod finance;
#[cfg(feature = "fixed")]
pub mod fixed;
mod float;
#[cfg(feature = "historic")]
pub mod historic;
mod int;
#[cfg(feature = "iso")]
pub mod iso;
mod kind;
#[cfg(feature = "levies")]
pub mod levies;
#[cfg(feature = "math")]
pub mod math;
#[cfg(feature = "policy")]
pub mod policy;
#[cfg(feature = "pricing")]
pub mod pricing;
#[cfg(any(
    feature = "stripe",
    feature = "adyen",
    feature = "checkout",
    feature = "paypal",
    feature = "braintree",
    feature = "klarna"
))]
pub mod processors;
#[rustfmt::skip] // generated: tests/it/iso_table.rs checks it byte for byte
mod iso_table;
mod money;
mod ratio;
mod rounding;
#[cfg(feature = "serde")]
mod serde_impl;
// the sum and add fast paths against the general paths they replaced
#[cfg(all(
    test,
    feature = "iso",
    feature = "fixed",
    feature = "convert",
    feature = "math"
))]
mod sum_tests;
#[cfg(feature = "tax")]
pub mod tax;
#[cfg(feature = "territories")]
pub mod territories;
// unit tests use the strategies too, without the `proptest` feature (proptest is a dev-dependency)
#[cfg(any(test, feature = "proptest"))]
pub mod testing;
mod wide;
#[cfg(feature = "wire")]
pub mod wire;

pub use amount::Factor;
pub use any::AnyMoney;
#[doc(hidden)]
pub use currency::__custom_or_panic;
pub use currency::{Currency, CurrencyCode, MAX_CUSTOM_EXPONENT};
pub use decimal::MAX_SCALE;
pub use error::{Error, ErrorKind};
pub use float::ToMinorF64Options;
pub use int::Int;
pub use iso_table::ISO_4217_PUBLISHED;
pub use kind::MoneyKind;
pub use money::Money;
pub use ratio::Ratio;
pub use rounding::{Rounding, RoundingInput};
