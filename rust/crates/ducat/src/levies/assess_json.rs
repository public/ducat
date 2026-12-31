//! An assessment's document read from JSON and its result written as JSON, as the conformance
//! suite's vectors have them. Only the shape is judged here.

use std::format;
use std::string::String;
use std::vec::Vec;

use ducat::exact::AnyExactMoney;
use ducat::levies::{Assessment, LevyDocument, LevyLine, LevyRate};
use ducat::{AnyMoney, Ratio, Rounding};
use serde_json::{Map, Value, json};

use super::RateKind;
use super::assess::BoundSide;
use super::rule_json::{Read, Refusal, currency, names, object, optional, required, text};

/// Why the reader gave no document.
#[derive(Debug)]
pub(super) enum NoDocument {
    Refused(Refusal),
    /// Exchange rates, which aren't read yet.
    Rates,
}

impl From<Refusal> for NoDocument {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

fn amount(value: &Value) -> Read<AnyMoney> {
    let object = object(value, &["amount", "currency"])?;
    let written = text(required(object, "amount")?)?;
    let currency = currency(required(object, "currency")?)?;
    if written.contains('/') {
        return Err(Refusal::Range);
    }
    // any number of decimals: whether they are on the step is the library's to judge
    let value: Ratio = written.parse().map_err(|_| Refusal::Range)?;
    let scale = value
        .terminating_scale(u16::from(currency.exponent()))
        .ok_or(Refusal::Range)?;
    let units = value
        .round_to_units(scale, Rounding::Unnecessary)
        .map_err(|_| Refusal::Range)?;
    AnyMoney::from_units(units, scale, currency).map_err(|_| Refusal::Range)
}

fn map(value: &Value) -> Read<&Map<String, Value>> {
    value.as_object().ok_or(Refusal::Type)
}

fn line(value: &Value) -> Read<LevyLine> {
    let object = object(
        value,
        &["id", "amounts", "levies", "consignment", "quantity"],
    )?;
    let mut line = LevyLine::new(text(required(object, "id")?)?);
    // a line without amounts lacks each of them, which the library says
    for (name, value) in optional(object, "amounts", map)?.into_iter().flatten() {
        line = line.amount(name, amount(value)?);
    }
    // the typed line can't lack its list of levies
    let levies = object.get("levies").ok_or(Refusal::Range)?;
    for levy in names(levies)? {
        line = line.levy(levy);
    }
    if let Some(consignment) = optional(object, "consignment", text)? {
        line = line.consignment(consignment);
    }
    for (unit, quantity) in optional(object, "quantity", map)?.into_iter().flatten() {
        line = line.quantity(unit, text(quantity)?);
    }
    Ok(line)
}

pub(super) fn read_document(value: &Value) -> Result<LevyDocument, NoDocument> {
    let object = object(value, &["lines", "rates"])?;
    if object.contains_key("rates") {
        return Err(NoDocument::Rates);
    }
    let lines = super::rule_json::list(required(object, "lines")?, line)?;
    Ok(LevyDocument::new(lines))
}

fn money(money: &AnyMoney) -> Value {
    json!({ "amount": money.to_decimal(), "currency": money.currency().as_str() })
}

fn exact(exact: &AnyExactMoney) -> Value {
    let value = exact.value();
    Value::from(format!("{}/{}", value.numer(), value.denom()))
}

/// The rate as it was written.
fn rate(tree: &LevyRate) -> Value {
    let parts = |rates: &[LevyRate]| rates.iter().map(rate).collect::<Vec<_>>();
    match &tree.kind {
        RateKind::Percent(percent) => json!({ "percent": percent }),
        RateKind::PerUnit {
            amount,
            unit,
            currency,
        } => {
            let mut per = json!({ "amount": amount, "unit": unit });
            if let Some(currency) = currency {
                per["currency"] = Value::from(currency.as_str());
            }
            json!({ "perUnit": per })
        }
        RateKind::Sum(rates) => json!({ "sum": parts(rates) }),
        RateKind::Greatest(rates) => json!({ "greatest": parts(rates) }),
        RateKind::Least(rates) => json!({ "least": parts(rates) }),
    }
}

pub(super) fn written(assessment: &Assessment) -> Value {
    let lines: Vec<Value> = assessment
        .lines()
        .iter()
        .map(|line| {
            let levies: Vec<Value> = line
                .levies()
                .iter()
                .map(|cell| {
                    let mut decided = Map::new();
                    if !cell.when().is_empty() {
                        let when: Vec<Value> = cell
                            .when()
                            .iter()
                            .map(|test| {
                                json!({
                                    "met": test.met(),
                                    "compared": {
                                        "amount": exact(test.compared()),
                                        "currency": test.compared().currency().as_str(),
                                    },
                                })
                            })
                            .collect();
                        decided.insert("when".into(), Value::Array(when));
                    }
                    if !cell.picks().is_empty() {
                        decided.insert("picks".into(), json!(cell.picks()));
                    }
                    if let Some(side) = cell.bound() {
                        let side = match side {
                            BoundSide::Min => "min",
                            BoundSide::Max => "max",
                        };
                        decided.insert("bound".into(), Value::from(side));
                    }
                    let mut written = json!({
                        "id": cell.id(),
                        "base": money(cell.base()),
                        "rate": rate(cell.rate()),
                        "exact": exact(cell.exact()),
                        "amount": money(cell.amount()),
                        "residual": exact(cell.residual()),
                        "decided": decided,
                    });
                    if !cell.quantities().is_empty() {
                        let quantities: Map<String, Value> = cell
                            .quantities()
                            .iter()
                            .map(|(unit, quantity)| (unit.clone(), Value::from(quantity.as_str())))
                            .collect();
                        written["quantities"] = Value::Object(quantities);
                    }
                    written
                })
                .collect();
            json!({
                "id": line.id(),
                "net": money(line.net()),
                "netResidual": exact(line.net_residual()),
                "levies": levies,
                "gross": money(line.gross()),
            })
        })
        .collect();
    let totals: Vec<Value> = assessment
        .totals()
        .iter()
        .map(|total| {
            json!({
                "id": total.id(),
                "rate": rate(total.rate()),
                "base": money(total.base()),
                "exact": exact(total.exact()),
                "amount": money(total.amount()),
                "residual": exact(total.residual()),
            })
        })
        .collect();
    let mut result = json!({
        "lines": lines,
        "totals": totals,
        "conversions": [],
        "net": money(assessment.net()),
        "gross": money(assessment.gross()),
        "adjustment": money(assessment.adjustment()),
        "payable": money(assessment.payable()),
    });
    if let Some(rule) = assessment.rule() {
        result["rule"] = Value::from(rule);
    }
    result
}
