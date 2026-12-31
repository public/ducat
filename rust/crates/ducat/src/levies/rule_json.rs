//! A rule's JSON read into the native constructors, for the conformance suite and the tests of
//! assessment; both include this file. The JSON projection is only theirs: it refuses what a typed
//! rule can't be told at all (a wrong or unknown field, a string that is no enum value, a number
//! that fits no integer), and leaves every other judgement to `ducat::levies`.

use std::string::String;
use std::vec::Vec;

use ducat::levies::{
    Bound, Comparison, Condition, Level, Levy, LevyRate, LevyRounding, LevyRule, PayableRounding,
    Prices, Scope,
};
use ducat::{CurrencyCode, Error, ErrorKind, Rounding};
use serde_json::{Map, Value};

/// What refused a rule.
#[derive(Debug)]
pub(super) enum Refusal {
    /// The adapter: the JSON has the wrong shape.
    Type,
    /// The adapter: a value the typed API has no way to take.
    Range,
    /// `CurrencyCode`, reading a code.
    Currency(Error),
    /// The constructors and `build` of `ducat::levies`.
    Rule(Error),
}

impl Refusal {
    pub(super) fn kind(&self) -> &'static str {
        match self {
            Self::Type => "type",
            Self::Range => "range",
            Self::Currency(error) | Self::Rule(error) => match error.kind() {
                ErrorKind::Range => "range",
                other => panic!("unexpected {other:?} error: {error}"),
            },
        }
    }
}

pub(super) type Read<T> = Result<T, Refusal>;
type Object = Map<String, Value>;

pub(super) fn object<'a>(value: &'a Value, known: &[&str]) -> Read<&'a Object> {
    let object = value.as_object().ok_or(Refusal::Type)?;
    if object.keys().any(|name| !known.contains(&name.as_str())) {
        return Err(Refusal::Type);
    }
    Ok(object)
}

pub(super) fn required<'a>(object: &'a Object, name: &str) -> Read<&'a Value> {
    object.get(name).ok_or(Refusal::Type)
}

/// A field that may be left out; `null` is not left out, and `read` refuses it.
pub(super) fn optional<'a, T>(
    object: &'a Object,
    name: &str,
    read: impl FnOnce(&'a Value) -> Read<T>,
) -> Read<Option<T>> {
    object.get(name).map(read).transpose()
}

pub(super) fn text(value: &Value) -> Read<&str> {
    value.as_str().ok_or(Refusal::Type)
}

pub(super) fn list<T>(value: &Value, read: impl FnMut(&Value) -> Read<T>) -> Read<Vec<T>> {
    value
        .as_array()
        .ok_or(Refusal::Type)?
        .iter()
        .map(read)
        .collect()
}

pub(super) fn names(value: &Value) -> Read<Vec<&str>> {
    value
        .as_array()
        .ok_or(Refusal::Type)?
        .iter()
        .map(text)
        .collect()
}

fn choice<T: Copy>(value: &Value, choices: &[(&str, T)]) -> Read<T> {
    let given = text(value)?;
    choices
        .iter()
        .find_map(|&(name, choice)| (name == given).then_some(choice))
        .ok_or(Refusal::Range)
}

pub(super) fn currency(value: &Value) -> Read<CurrencyCode> {
    CurrencyCode::iso(text(value)?).map_err(Refusal::Currency)
}

/// A JSON number that is a whole number of zero or more (`2`, `2.0`, `-0`) and fits `T`.
fn whole<T: TryFrom<u64>>(value: &Value) -> Read<T> {
    let Value::Number(number) = value else {
        return Err(Refusal::Type);
    };
    let whole = number.as_u64().or_else(|| {
        let float = number.as_f64()?;
        // beyond 2^53 a float no longer says which integer was written
        (float.fract() == 0.0 && (0.0..=9_007_199_254_740_992.0).contains(&float))
            .then_some(float as u64)
    });
    whole
        .and_then(|whole| T::try_from(whole).ok())
        .ok_or(Refusal::Range)
}

const SCOPES: &[(&str, Scope)] = &[
    ("line", Scope::Line),
    ("consignment", Scope::Consignment),
    ("document", Scope::Document),
];

/// The `scale`, `increment` and `mode` of a rounding.
struct Places {
    scale: Option<u16>,
    increment: Option<u64>,
    mode: Option<Rounding>,
}

fn places(object: &Object) -> Read<Places> {
    Ok(Places {
        scale: optional(object, "scale", whole)?,
        increment: optional(object, "increment", whole)?,
        mode: optional(object, "mode", |value| {
            text(value)?.parse().map_err(|_| Refusal::Range)
        })?,
    })
}

fn rounding(value: &Value) -> Read<LevyRounding> {
    let object = object(value, &["level", "scale", "increment", "mode"])?;
    let level = choice(
        required(object, "level")?,
        &[
            ("line", Level::Line),
            ("rate", Level::Rate),
            ("document", Level::Document),
        ],
    )?;
    let Places {
        scale,
        increment,
        mode,
    } = places(object)?;
    let mut rounding = LevyRounding::new(level);
    if let Some(scale) = scale {
        rounding = rounding.scale(scale);
    }
    if let Some(increment) = increment {
        rounding = rounding.increment(increment);
    }
    if let Some(mode) = mode {
        rounding = rounding.mode(mode);
    }
    Ok(rounding)
}

fn payable(value: &Value) -> Read<PayableRounding> {
    let Places {
        scale,
        increment,
        mode,
    } = places(object(value, &["scale", "increment", "mode"])?)?;
    let mut rounding = PayableRounding::default();
    if let Some(scale) = scale {
        rounding = rounding.scale(scale);
    }
    if let Some(increment) = increment {
        rounding = rounding.increment(increment);
    }
    if let Some(mode) = mode {
        rounding = rounding.mode(mode);
    }
    Ok(rounding)
}

fn rate(value: &Value) -> Read<LevyRate> {
    let object = object(value, &["percent", "perUnit", "sum", "greatest", "least"])?;
    let mut kinds = object.iter();
    let Some((kind, held)) = kinds.next() else {
        return Err(Refusal::Range);
    };
    if kinds.next().is_some() {
        return Err(Refusal::Type);
    }
    match kind.as_str() {
        "percent" => LevyRate::percent(text(held)?),
        "perUnit" => {
            let held = self::object(held, &["amount", "unit", "currency"])?;
            LevyRate::per_unit(
                text(required(held, "amount")?)?,
                text(required(held, "unit")?)?,
                optional(held, "currency", currency)?,
            )
        }
        "sum" => LevyRate::sum(list(held, rate)?),
        "greatest" => LevyRate::greatest(list(held, rate)?),
        _ => LevyRate::least(list(held, rate)?),
    }
    .map_err(Refusal::Rule)
}

fn condition(value: &Value) -> Read<Condition> {
    let object = object(value, &["on", "of", "is", "amount"])?;
    let amount = self::object(required(object, "amount")?, &["amount", "currency"])?;
    Condition::new(
        choice(required(object, "on")?, SCOPES)?,
        names(required(object, "of")?)?,
        choice(
            required(object, "is")?,
            &[
                ("atLeast", Comparison::AtLeast),
                ("over", Comparison::Over),
                ("upTo", Comparison::UpTo),
                ("below", Comparison::Below),
            ],
        )?,
        text(required(amount, "amount")?)?,
        currency(required(amount, "currency")?)?,
    )
    .map_err(Refusal::Rule)
}

fn bound(value: &Value) -> Read<Bound> {
    let object = object(value, &["amount", "currency", "per"])?;
    Bound::new(
        choice(required(object, "per")?, SCOPES)?,
        text(required(object, "amount")?)?,
        optional(object, "currency", currency)?,
    )
    .map_err(Refusal::Rule)
}

fn levy(value: &Value) -> Read<Levy> {
    let object = object(
        value,
        &["id", "rate", "base", "when", "min", "max", "rounding"],
    )?;
    let id = text(required(object, "id")?)?;
    // the format calls a missing rate a bad value, not a missing field
    let mut levy = Levy::new(id, rate(object.get("rate").ok_or(Refusal::Range)?)?);
    if let Some(base) = optional(object, "base", names)? {
        levy = levy.base(base);
    }
    let conditions = optional(object, "when", |value| list(value, condition))?;
    for condition in conditions.into_iter().flatten() {
        levy = levy.when(condition);
    }
    if let Some(min) = optional(object, "min", bound)? {
        levy = levy.min(min);
    }
    if let Some(max) = optional(object, "max", bound)? {
        levy = levy.max(max);
    }
    if let Some(rounding) = optional(object, "rounding", rounding)? {
        levy = levy.rounding(rounding);
    }
    Ok(levy)
}

pub(super) fn levy_rule(value: &Value) -> Read<LevyRule> {
    let object = object(
        value,
        &[
            "id", "currency", "prices", "amounts", "levies", "rounding", "payable",
        ],
    )?;
    let mut rule = LevyRule::builder(
        currency(required(object, "currency")?)?,
        choice(
            required(object, "prices")?,
            &[
                ("exclusive", Prices::Exclusive),
                ("inclusive", Prices::Inclusive),
            ],
        )?,
        rounding(required(object, "rounding")?)?,
    );
    if let Some(id) = optional(object, "id", |value| text(value).map(String::from))? {
        rule = rule.id(id);
    }
    if let Some(amounts) = optional(object, "amounts", names)? {
        rule = rule.amounts(amounts);
    }
    for levy in list(required(object, "levies")?, levy)? {
        rule = rule.levy(levy);
    }
    if let Some(payable) = optional(object, "payable", payable)? {
        rule = rule.payable(payable);
    }
    rule.build().map_err(Refusal::Rule)
}
