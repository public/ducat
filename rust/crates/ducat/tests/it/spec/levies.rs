//! `levies.levyRule`: a rule's JSON, read as `src/levies/rule_json.rs` does, and built by
//! `ducat::levies`.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Value, json};

use super::{Fields, RowOp};

#[path = "../../../src/levies/rule_json.rs"]
mod rule_json;

use rule_json::{Refusal, levy_rule};

fn result(row: &Value) -> Fields {
    let result = match levy_rule(&row["rule"]) {
        Ok(_) => Value::from("ok"),
        Err(refusal) => json!({ "error": refusal.kind() }),
    };
    vec![("result", result)]
}

pub(super) fn row_op(op: &str) -> Option<RowOp> {
    (op == "levies.levyRule").then_some(result as RowOp)
}

/// How many rows each boundary decides, so that a check can't move from the library into this
/// adapter unnoticed.
#[test]
fn levy_rules_are_judged_by_the_library() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../spec/vectors/levies/rule.json");
    let file: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("the vectors")).expect("JSON");
    let rows = file["tables"][0]["rows"].as_array().expect("rows");
    let mut counts = BTreeMap::new();
    for row in rows {
        let by = match levy_rule(&row["rule"]) {
            Ok(_) => ("build", "ok"),
            Err(refusal) => {
                let by = match &refusal {
                    Refusal::Type | Refusal::Range => "adapter",
                    Refusal::Currency(_) => "CurrencyCode",
                    Refusal::Rule(_) => "levies",
                };
                (by, refusal.kind())
            }
        };
        *counts.entry(by).or_insert(0) += 1;
    }
    let expected = BTreeMap::from([
        (("build", "ok"), 65),
        (("levies", "range"), 102),
        (("CurrencyCode", "range"), 5),
        (("adapter", "range"), 15),
        (("adapter", "type"), 82),
    ]);
    assert_eq!(counts, expected);
}
