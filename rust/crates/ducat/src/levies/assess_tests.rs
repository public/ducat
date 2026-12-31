//! The private assessment against the shared vectors it covers, its own cases, and an exact
//! calculation written apart from it.

use alloc::collections::BTreeMap;
use alloc::format;
use alloc::string::{String, ToString};
use alloc::vec;
use alloc::vec::Vec;
use std::path::Path;

use num_bigint::BigInt;
use serde_json::{Value, json};

use super::assess::{AssessError, AssessedLine, BoundSide, DocumentFault, Unsupported};
use super::assess_json::{NoDocument, read_document, written};
use super::rule_json::levy_rule;
use super::*;
use crate::convert::AnyRate;
use crate::{AnyMoney, CurrencyCode, ErrorKind, Int, Ratio, Rounding};

// --- the shared vectors ------------------------------------------------------------------------

/// Whether the assessment covers a row, by what its rule and document hold and never by its
/// result. A rule that doesn't build is covered: the validator has the last word on it already.
fn covered(rule: &Value, document: &Value) -> bool {
    if levy_rule(rule).is_err() {
        return true;
    }
    let currency = rule["currency"].as_str().expect("a built rule's currency");
    let plain_levy = |levy: &Value| {
        !converts(&levy["rate"], currency)
            && ["min", "max"]
                .iter()
                .filter_map(|key| levy.get(key))
                .all(|bound| {
                    bound["per"] == "line"
                        && bound.get("currency").is_none_or(|own| own == currency)
                })
            && levy["when"]
                .as_array()
                .into_iter()
                .flatten()
                .all(|condition| condition["amount"]["currency"] == currency)
    };
    // either kind of prices: a rule that builds has one of the two
    rule["levies"]
        .as_array()
        .expect("levies")
        .iter()
        .all(plain_levy)
        && document.get("rates").is_none()
        && !foreign(&document["lines"], currency)
}

/// Whether a rate holds an amount per unit in another currency than the rule's.
fn converts(rate: &Value, currency: &str) -> bool {
    let per_unit = &rate["perUnit"];
    per_unit.get("currency").is_some_and(|own| own != currency)
        || ["sum", "greatest", "least"]
            .iter()
            .filter_map(|kind| rate[*kind].as_array())
            .flatten()
            .any(|part| converts(part, currency))
}

/// What stands between this assessment and a row whose rates the reader didn't decode. A
/// typed document has no difference between an empty list of rates and none, so only the last of
/// these is left out by the reader alone.
fn unread_rates(rule: &LevyRule, document: &Value) -> &'static str {
    // a document of no lines meets only what the rule asks for
    if rule.assess(&LevyDocument::new(Vec::new())).is_err() {
        "unsupported rule"
    } else if !document["rates"].is_array() {
        "rates, not a list"
    } else if document["rates"] != json!([]) {
        "rates listed"
    } else if foreign(&document["lines"], rule.0.currency.as_str()) {
        "empty rates, foreign amount"
    } else {
        "empty rates only"
    }
}

fn foreign(lines: &Value, currency: &str) -> bool {
    lines.as_array().is_some_and(|lines| {
        lines
            .iter()
            .filter_map(|line| line["amounts"].as_object())
            .flat_map(|amounts| amounts.values())
            .any(|amount| amount["currency"] != currency)
    })
}

/// Who decided a row, and what was decided.
fn judge(rule: &Value, document: &Value) -> (&'static str, String, Value) {
    let refused = |by, kind: &str| (by, String::from(kind), json!({ "error": kind }));
    let rule = match levy_rule(rule) {
        Ok(rule) => rule,
        Err(refusal) => return refused("build", refusal.kind()),
    };
    let document = match read_document(document) {
        Ok(document) => document,
        Err(NoDocument::Refused(refusal)) => return refused("reader", refusal.kind()),
        Err(NoDocument::Rates) => {
            let why = unread_rates(&rule, document);
            return ("unread", why.into(), Value::Null);
        }
    };
    match rule.assess(&document) {
        Ok(assessment) => ("assess", "ok".into(), written(&assessment)),
        Err(AssessError::Unsupported(feature)) => {
            ("unsupported", format!("{feature:?}"), Value::Null)
        }
        Err(AssessError::Document { .. }) => refused("assess", "range"),
        Err(AssessError::Calculation { error, .. }) => {
            assert_eq!(error.kind(), ErrorKind::Rounding, "{error}");
            refused("assess", "rounding")
        }
    }
}

fn rows() -> Vec<Value> {
    let path =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../spec/vectors/levies/assess.json");
    let file: Value =
        serde_json::from_str(&std::fs::read_to_string(path).expect("the vectors")).expect("JSON");
    file["tables"][0]["rows"].as_array().expect("rows").clone()
}

#[test]
fn every_covered_row_is_matched_and_no_other_is_computed() {
    let mut matched = BTreeMap::new();
    let mut left = BTreeMap::new();
    for (at, row) in rows().iter().enumerate() {
        let (by, what, result) = judge(&row["rule"], &row["document"]);
        if covered(&row["rule"], &row["document"]) {
            assert_eq!(result, row["result"], "row {at}, decided by {by}");
            let kind = result["error"].as_str().unwrap_or("ok");
            *matched.entry((by, String::from(kind))).or_insert(0) += 1;
        } else {
            // not a pass: the row is only accounted for
            assert!(
                matches!(by, "unsupported" | "unread" | "reader"),
                "row {at} is not covered, yet {by} decided it: {what}"
            );
            *left.entry((by, what)).or_insert(0) += 1;
        }
    }
    let of = |pairs: &[(&'static str, &str, u32)]| {
        pairs
            .iter()
            .map(|&(by, what, count)| ((by, String::from(what)), count))
            .collect::<BTreeMap<_, _>>()
    };
    assert_eq!(
        matched,
        of(&[
            ("assess", "ok", 881),
            ("assess", "range", 63),
            ("assess", "rounding", 10),
            ("reader", "range", 1),
            ("reader", "type", 13),
            ("build", "range", 1),
        ])
    );
    assert_eq!(matched.values().sum::<u32>(), 969);
    assert_eq!(left.values().sum::<u32>(), 543);
    // Every row left out, by why:
    // - "unsupported": the gate of the typed assessment refused it
    // - "unread": it has `rates`, which this slice doesn't decode. See `unread_rates`.
    assert_eq!(
        left,
        of(&[
            ("unsupported", "Bounds", 114),
            ("unsupported", "Conversion", 16),
            ("unread", "unsupported rule", 247),
            ("unread", "rates listed", 161),
            ("unread", "rates, not a list", 2),
            ("unread", "empty rates, foreign amount", 1),
            ("unread", "empty rates only", 2),
        ])
    );
}

/// An empty list of rates is no rates to a typed document, which has one form for both. The
/// reader decodes neither a list nor an empty one, and doesn't fall back to ignoring it.
#[test]
fn an_empty_list_of_rates_is_only_the_reader_s_to_refuse() {
    let rule = compound();
    let bare = json!({ "lines": [{
        "id": "1",
        "amounts": { "price": { "amount": "19.99", "currency": "EUR" } },
        "levies": ["a", "b"],
    }] });
    let typed = assess(&rule, vec![line("1", "19.99", &["a", "b"])]);
    let read = read_document(&bare).expect("a document without rates");
    let read = rule.assess(&read).expect("assessed");
    assert_eq!(written(&read), written(&typed));

    let mut listed = bare;
    listed["rates"] = json!([]);
    assert!(matches!(read_document(&listed), Err(NoDocument::Rates)));
}

// --- cases of its own --------------------------------------------------------------------------

fn eur() -> CurrencyCode {
    CurrencyCode::build(b"EUR", 2)
}

fn usd() -> CurrencyCode {
    CurrencyCode::build(b"USD", 2)
}

fn money(text: &str) -> AnyMoney {
    let value: Ratio = text.parse().unwrap();
    let scale = value.terminating_scale(2).unwrap();
    let units = value.round_to_units(scale, Rounding::Unnecessary).unwrap();
    AnyMoney::from_units(units, scale, eur()).unwrap()
}

fn percent(id: &str, percent: &str) -> Levy {
    Levy::new(id, LevyRate::percent(percent).unwrap())
}

fn builder() -> LevyRuleBuilder {
    LevyRule::builder(eur(), Prices::Exclusive, LevyRounding::new(Level::Line))
}

/// `a` at 5% of the price, then `b` at 10% of the price and `a`.
fn compound() -> LevyRule {
    builder()
        .levy(percent("a", "5"))
        .levy(percent("b", "10").base(["price", "a"]))
        .build()
        .unwrap()
}

fn line(id: &str, price: &str, levies: &[&str]) -> LevyLine {
    levies.iter().fold(
        LevyLine::new(id).amount("price", money(price)),
        |line, &id| line.levy(id),
    )
}

fn assess(rule: &LevyRule, lines: Vec<LevyLine>) -> Assessment {
    rule.assess(&LevyDocument::new(lines)).expect("assessed")
}

fn amounts(assessment: &Assessment) -> Vec<(&str, String)> {
    assessment.lines()[0]
        .levies()
        .iter()
        .map(|cell| (cell.id(), cell.amount().to_decimal()))
        .collect()
}

#[test]
fn levies_follow_the_rule_s_order_and_one_not_named_is_zero_in_a_base() {
    let rule = compound();
    let both = assess(&rule, vec![line("1", "19.99", &["b", "a"])]);
    assert_eq!(amounts(&both), [("a", "1.00".into()), ("b", "2.10".into())]);
    assert_eq!(both.payable().to_decimal(), "23.09");
    let alone = assess(&rule, vec![line("1", "19.99", &["b"])]);
    assert_eq!(amounts(&alone), [("b", "2.00".into())]);
    assert_eq!(alone.totals().len(), 1);
}

#[test]
fn a_discount_counts_where_the_base_names_it_and_a_credit_mirrors() {
    let rule = builder()
        .amounts(["price", "discount"])
        .levy(percent("before", "20"))
        .levy(percent("after", "20").base(["price"]))
        .build()
        .unwrap();
    let discounted = |price, discount| {
        LevyLine::new("1")
            .amount("discount", money(discount))
            .amount("price", money(price))
            .levy("before")
            .levy("after")
    };
    let sale = assess(&rule, vec![discounted("100", "-10")]);
    assert_eq!(
        amounts(&sale),
        [("before", "18.00".into()), ("after", "20.00".into())]
    );
    assert_eq!(sale.net().to_decimal(), "90.00");
    let credit = assess(&rule, vec![discounted("-100", "10")]);
    assert_eq!(
        amounts(&credit),
        [("before", "-18.00".into()), ("after", "-20.00".into())]
    );
    assert_eq!(credit.payable().to_decimal(), "-128.00");
}

#[test]
fn ties_round_by_the_mode_and_unnecessary_refuses() {
    // 10% of 0.25 and of 0.35 are both halfway
    let cases = [
        (Rounding::HalfEven, ["0.02", "0.04"]),
        (Rounding::HalfExpand, ["0.03", "0.04"]),
        (Rounding::HalfTrunc, ["0.02", "0.03"]),
        (Rounding::Expand, ["0.03", "0.04"]),
        (Rounding::Trunc, ["0.02", "0.03"]),
    ];
    let rule = |mode| {
        LevyRule::builder(
            eur(),
            Prices::Exclusive,
            LevyRounding::new(Level::Line).mode(mode),
        )
        .levy(percent("a", "10"))
        .build()
        .unwrap()
    };
    for (mode, expected) in cases {
        for (price, expected) in ["0.25", "0.35"].into_iter().zip(expected) {
            let up = assess(&rule(mode), vec![line("1", price, &["a"])]);
            assert_eq!(amounts(&up), [("a", expected.into())], "{mode:?} {price}");
            let down = assess(&rule(mode), vec![line("1", &format!("-{price}"), &["a"])]);
            assert_eq!(amounts(&down), [("a", format!("-{expected}"))]);
        }
    }
    let lines = vec![line("1", "1.00", &["a"]), line("2", "0.25", &["a"])];
    assert_eq!(
        rule(Rounding::Unnecessary)
            .assess(&LevyDocument::new(lines))
            .unwrap_err(),
        AssessError::Calculation {
            error: crate::Error::Rounding,
            line: Some(1),
            levy: Some(0),
        }
    );
}

#[test]
fn what_is_payable_may_be_finer_or_coarser_than_the_step() {
    let payable = |rounding| {
        let rule = builder()
            .levy(percent("a", "10"))
            .payable(rounding)
            .build()
            .unwrap();
        rule.assess(&LevyDocument::new(vec![line("1", "1.02", &["a"])]))
    };
    let finer = payable(PayableRounding::default().scale(4).increment(25)).unwrap();
    assert_eq!(finer.gross().to_decimal(), "1.12");
    assert_eq!(finer.payable().to_decimal(), "1.1200");
    assert_eq!(finer.adjustment().to_decimal(), "0.0000");
    let coarser = payable(PayableRounding::default().scale(1)).unwrap();
    assert_eq!(coarser.payable().to_decimal(), "1.10");
    assert_eq!(coarser.adjustment().to_decimal(), "-0.02");
    let refused = payable(
        PayableRounding::default()
            .scale(1)
            .mode(Rounding::Unnecessary),
    );
    assert_eq!(
        refused.unwrap_err(),
        AssessError::from(crate::Error::Rounding)
    );
}

#[test]
fn an_amount_is_a_multiple_of_the_rule_s_increment_however_it_is_written() {
    let rounding = LevyRounding::new(Level::Line).increment(5);
    let rule = LevyRule::builder(eur(), Prices::Exclusive, rounding)
        .levy(percent("a", "10"))
        .build()
        .unwrap();
    for on in ["9.95", "9.950000", "-0.05", "1e1"] {
        let value: Ratio = on.parse().unwrap();
        let written = value.round_to_units(6, Rounding::Unnecessary).unwrap();
        let amount = AnyMoney::from_units(written, 6, eur()).unwrap();
        let line = LevyLine::new("1").amount("price", amount);
        assess(&rule, vec![line]);
    }
    for off in ["9.99", "0.01", "0.051"] {
        assert_eq!(
            rule.assess(&LevyDocument::new(vec![line("1", off, &["a"])]))
                .unwrap_err(),
            AssessError::Document {
                fault: DocumentFault::OffStep,
                line: 0,
                levy: None,
            },
            "{off}"
        );
    }
}

#[test]
fn an_amount_written_coarser_than_the_rule_s_scale_keeps_its_size_and_sign() {
    let rounding = LevyRounding::new(Level::Line).scale(4);
    let rule = LevyRule::builder(eur(), Prices::Exclusive, rounding)
        .levy(percent("a", "-12.5"))
        .build()
        .unwrap();
    for (price, levy, gross) in [
        ("19.99", "-2.4988", "17.4912"),
        ("-19.99", "2.4988", "-17.4912"),
    ] {
        let result = assess(&rule, vec![line("1", price, &["a"])]);
        assert_eq!(amounts(&result), [("a", levy.into())]);
        assert_eq!(result.gross().to_decimal(), gross);
        assert_eq!(result.payable().to_decimal(), gross);
        let exact = result.lines()[0].levies()[0].exact().value();
        let sign = if price.starts_with('-') { "" } else { "-" };
        assert_eq!(*exact, format!("{sign}19.99/8").parse().unwrap());
    }
}

#[test]
fn large_amounts_stay_exact() {
    let big = "1234567890123456789012345678901234567890.10";
    let result = assess(&compound(), vec![line("1", big, &["a", "b"])]);
    assert_eq!(
        result.payable().to_decimal(),
        "1425925913092592591309259259130925925913.07"
    );
    let cell = &result.lines()[0].levies()[0];
    assert_eq!(
        cell.exact().value().sub(cell.residual().value()),
        cell.amount().to_decimal().parse().unwrap()
    );
}

#[track_caller]
fn faulty(lines: Vec<LevyLine>, fault: DocumentFault, at: usize, levy: Option<usize>) {
    let error = compound()
        .assess(&LevyDocument::new(lines))
        .expect_err("refused");
    assert_eq!(
        error,
        AssessError::Document {
            fault,
            line: at,
            levy,
        }
    );
    // positions, and nothing the document said
    assert!(!format!("{error:?}").contains("secret"), "{error:?}");
}

#[test]
fn a_line_is_read_in_order_and_its_faults_carry_positions_only() {
    use DocumentFault as F;
    let good = || line("secret-1", "1", &["a"]);
    let with = |id| line(id, "1", &["a"]);
    faulty(vec![with("")], F::EmptyId, 0, None);
    faulty(vec![good(), good()], F::DuplicateId, 1, None);
    let unknown = good().amount("secret", money("1"));
    faulty(vec![unknown], F::UnknownAmount, 0, None);
    let twice = good().amount("price", money("1"));
    faulty(vec![twice], F::DuplicateAmount, 0, None);
    faulty(vec![LevyLine::new("secret")], F::MissingAmount, 0, None);
    // one code, two exponents
    let custom = AnyMoney::from_units(1, 2, CurrencyCode::build(b"EUR", 3)).unwrap();
    let custom = LevyLine::new("1").amount("price", custom);
    faulty(vec![custom], F::CurrencyExponent, 0, None);
    faulty(vec![line("1", "1.001", &[])], F::OffStep, 0, None);
    assess(&compound(), vec![line("1", "1.0000", &[])]);
    faulty(vec![good().consignment("")], F::EmptyConsignment, 0, None);
    faulty(vec![good().quantity("", "1")], F::EmptyUnit, 0, None);
    let units = good().quantity("secret", "1").quantity("secret", "2");
    faulty(vec![units], F::DuplicateUnit, 0, None);
    for quantity in ["", "1/2", " 1", "secret"] {
        faulty(vec![good().quantity("kg", quantity)], F::Quantity, 0, None);
    }
    // read and then unused: a sign or size a later slice would judge changes nothing here
    let weighed = good().quantity("kg", "-1.5e3").consignment("c");
    assert_eq!(assess(&compound(), vec![weighed]).lines().len(), 1);
    faulty(
        vec![line("1", "1", &["secret"])],
        F::UnknownLevy,
        0,
        Some(0),
    );
    faulty(
        vec![line("1", "1", &["a", "a"])],
        F::DuplicateLevy,
        0,
        Some(1),
    );
    // the amounts before the levies, and an earlier line before a later one
    faulty(vec![line("1", "1.001", &["secret"])], F::OffStep, 0, None);
    faulty(vec![with("1"), with("")], F::EmptyId, 1, None);
}

#[test]
fn what_is_not_ported_is_refused_before_the_document_is_read() {
    // a document with a fault of its own, which the gate must come before
    let faulty_document = || LevyDocument::new(vec![line("", "1.001", &["z"])]);
    let gated = |rule: LevyRuleBuilder, feature| {
        let rule = rule.build().expect("a valid rule");
        assert_eq!(
            rule.assess(&faulty_document()).unwrap_err(),
            AssessError::Unsupported(feature)
        );
    };
    let rounding = |level| LevyRounding::new(level);
    let one = || percent("a", "5").rounding(rounding(Level::Document));
    let pc = || LevyRate::percent("5").unwrap();
    // an amount per unit in another currency, however deep, and whether a line names it or not
    let foreign = LevyRate::per_unit("1", "kg", Some(usd())).unwrap();
    let nested = LevyRate::sum(vec![pc(), foreign.clone()]).unwrap();
    for rate in [foreign, nested] {
        let inclusive = LevyRule::builder(eur(), Prices::Inclusive, rounding(Level::Line));
        for builder in [inclusive, builder()] {
            gated(
                builder.levy(Levy::new("a", rate.clone())),
                Unsupported::Conversion,
            );
        }
    }
    // a threshold in another currency, after one in the rule's
    let over =
        |currency| Condition::new(Scope::Line, ["price"], Comparison::Over, "1", currency).unwrap();
    gated(
        builder().levy(one().when(over(eur())).when(over(usd()))),
        Unsupported::Conversion,
    );
    // a bound per consignment or document, and one per line in another currency
    for per in [Scope::Consignment, Scope::Document] {
        let bound = || Bound::new(per, "1", None).unwrap();
        let one = || percent("a", "5").rounding(rounding(Level::Rate));
        gated(builder().levy(one().min(bound())), Unsupported::Bounds);
        gated(builder().levy(one().max(bound())), Unsupported::Bounds);
    }
    let bound = || Bound::new(Scope::Line, "1", Some(usd())).unwrap();
    gated(builder().levy(one().min(bound())), Unsupported::Conversion);
    gated(builder().levy(one().max(bound())), Unsupported::Conversion);

    let rule = compound();
    let rate = AnyRate::parse(usd(), eur(), "0.9").unwrap();
    assert_eq!(
        rule.assess(&faulty_document().rate(rate)).unwrap_err(),
        AssessError::Unsupported(Unsupported::Rates)
    );
    let foreign = AnyMoney::from_units(0, 2, usd()).unwrap();
    let foreign = LevyLine::new("").amount("price", foreign);
    assert_eq!(
        rule.assess(&LevyDocument::new(vec![foreign])).unwrap_err(),
        AssessError::Unsupported(Unsupported::Conversion)
    );
}

// --- levels and the spread ---------------------------------------------------------------------

fn rounded(level: Level) -> LevyRounding {
    LevyRounding::new(level)
}

/// A rule rounded at `level` with `mode`, of one levy at `rate` for each id.
fn levels(level: Level, mode: Rounding, levies: &[(&str, &str)]) -> LevyRule {
    levies
        .iter()
        .fold(
            LevyRule::builder(eur(), Prices::Exclusive, rounded(level).mode(mode)),
            |rule, &(id, rate)| rule.levy(percent(id, rate)),
        )
        .build()
        .unwrap()
}

/// Each line's amounts, in cents.
fn cents(assessment: &Assessment) -> Vec<Vec<i64>> {
    assessment
        .lines()
        .iter()
        .map(|line| {
            line.levies()
                .iter()
                .map(|cell| cell.amount().units().to_i64().unwrap())
                .collect()
        })
        .collect()
}

/// A line for each price, numbered, naming `levies`.
fn each(prices: &[&str], levies: &[&str]) -> Vec<LevyLine> {
    prices
        .iter()
        .enumerate()
        .map(|(at, price)| line(&at.to_string(), price, levies))
        .collect()
}

#[test]
fn the_missing_steps_go_to_the_largest_errors_and_ties_to_the_first() {
    let rule = levels(Level::Rate, Rounding::HalfExpand, &[("a", "10")]);
    let of = |prices: &[&str]| cents(&assess(&rule, each(prices, &["a"])));
    // 1.4, 1.4, 1.4 and 1.3, 1.4, 1.4: a step is missing
    assert_eq!(of(&["0.14", "0.14", "0.14"]), [[2], [1], [1]]);
    assert_eq!(of(&["0.13", "0.14", "0.14"]), [[1], [2], [1]]);
    assert_eq!(of(&["0.14", "0.14", "0.13"]), [[2], [1], [1]]);
    // 1.6, 1.6, 1.6 and 1.7, 1.6, 1.6: a step too many
    assert_eq!(of(&["0.16", "0.16", "0.16"]), [[1], [2], [2]]);
    assert_eq!(of(&["0.17", "0.16", "0.16"]), [[2], [1], [2]]);
    assert_eq!(of(&["-0.14", "-0.14", "-0.14"]), [[-2], [-1], [-1]]);
    assert_eq!(of(&["-0.16", "-0.16", "-0.16"]), [[-1], [-2], [-2]]);
    // both signs in one group: 1.4 and -1.6 are zero together
    assert_eq!(of(&["0.14", "-0.16"]), [[2], [-2]]);
    // a negative rate
    let discount = levels(Level::Rate, Rounding::HalfExpand, &[("a", "-10")]);
    let lines = each(&["0.14", "0.14", "0.14"], &["a"]);
    assert_eq!(cents(&assess(&discount, lines)), [[-2], [-1], [-1]]);
    // the sum rounds outwards, and neither zero nor an exact cell takes the step
    let outwards = levels(Level::Rate, Rounding::Expand, &[("a", "10")]);
    let lines = each(&["0.10", "0.14", "0.00"], &["a"]);
    let result = assess(&outwards, lines);
    assert_eq!(cents(&result), [[1], [2], [0]]);
    assert!(result.lines()[0].levies()[0].residual().value().is_zero());
    assert_eq!(result.totals()[0].amount().to_decimal(), "0.03");
    assert_eq!(
        *result.totals()[0].residual().value(),
        "-3/500".parse().unwrap()
    );
}

#[test]
fn a_group_is_one_levy_or_every_line_and_levy_rounded_over_the_document() {
    let same = [("a", "10"), ("b", "10")];
    // named the other way round, which changes nothing
    let lines = || each(&["0.14", "0.14", "0.14"], &["b", "a"]);
    let rate = assess(&levels(Level::Rate, Rounding::HalfExpand, &same), lines());
    assert_eq!(cents(&rate), [[2, 2], [1, 1], [1, 1]]);
    // 8.4 over six cells: the two steps go by line, then by the rule's levies
    let rule = levels(Level::Document, Rounding::HalfExpand, &same);
    assert_eq!(cents(&assess(&rule, lines())), [[2, 2], [1, 1], [1, 1]]);
    let apart = assess(&rule, each(&["0.14", "0.14", "0.14"], &["a"]));
    assert_eq!(cents(&apart), [[2], [1], [1]]);
    let line = assess(&levels(Level::Line, Rounding::HalfExpand, &same), lines());
    assert_eq!(cents(&line), [[1, 1], [1, 1], [1, 1]]);
}

#[test]
fn every_mode_rounds_the_sum_of_a_group_and_only_the_sum() {
    // 1.5 and 1.0 are 2.5
    let cases = [
        (Rounding::HalfEven, Some([1, 1])),
        (Rounding::HalfExpand, Some([2, 1])),
        (Rounding::HalfTrunc, Some([1, 1])),
        (Rounding::Expand, Some([2, 1])),
        (Rounding::Trunc, Some([1, 1])),
        (Rounding::Unnecessary, None),
    ];
    for level in [Level::Rate, Level::Document] {
        let levy = (level == Level::Rate).then_some(0);
        for (mode, expected) in cases {
            let rule = levels(level, mode, &[("a", "10")]);
            for (sign, prices) in [(1, ["0.15", "0.10"]), (-1, ["-0.15", "-0.10"])] {
                let found = rule.assess(&LevyDocument::new(each(&prices, &["a"])));
                match expected {
                    Some(expected) => assert_eq!(
                        cents(&found.expect("assessed")),
                        expected.map(|amount| [sign * amount]),
                        "{level:?} {mode:?}"
                    ),
                    None => assert_eq!(
                        found.unwrap_err(),
                        AssessError::Calculation {
                            error: crate::Error::Rounding,
                            line: None,
                            levy,
                        }
                    ),
                }
            }
        }
        // 1.5 and 2.5 are a whole 4, though neither is
        let exact = levels(level, Rounding::Unnecessary, &[("a", "10")]);
        let result = assess(&exact, each(&["0.15", "0.25"], &["a"]));
        assert_eq!(cents(&result), [[1], [3]], "{level:?}");
    }
}

#[test]
fn a_levy_s_own_rounding_replaces_all_of_the_rule_s() {
    let amount = |rule_rounding: LevyRounding, own: LevyRounding, price| {
        let rule = LevyRule::builder(eur(), Prices::Exclusive, rule_rounding)
            .levy(percent("a", "10").rounding(own))
            .build()
            .unwrap();
        assess(&rule, vec![line("1", price, &["a"])]).lines()[0].levies()[0]
            .amount()
            .to_decimal()
    };
    let fine = rounded(Level::Line).scale(4).mode(Rounding::Trunc);
    let own = rounded(Level::Line);
    // the currency's places and half away from zero, written at the rule's places
    assert_eq!(amount(fine, own, "0.25"), "0.0300");
    assert_eq!(amount(fine, own.scale(3), "0.2549"), "0.0250");
    assert_eq!(amount(fine, own.scale(0), "25.00"), "3.0000");
    // a finer scale whose increment makes a coarser step: 500 of the fourth place is 0.05
    let cents = rounded(Level::Line);
    assert_eq!(amount(cents, own.scale(4).increment(500), "1.27"), "0.15");
    assert_eq!(
        amount(cents.increment(5), own.increment(25), "1.30"),
        "0.25"
    );
}

#[test]
fn what_is_rounded_over_the_document_comes_after_every_other_levy() {
    let mixed = |mode| {
        LevyRule::builder(eur(), Prices::Exclusive, rounded(Level::Line).mode(mode))
            .levy(percent("d", "10").rounding(rounded(Level::Document).mode(mode)))
            .levy(percent("v", "10"))
            .build()
            .unwrap()
    };
    let refused =
        mixed(Rounding::Unnecessary).assess(&LevyDocument::new(each(&["0.15"], &["d", "v"])));
    assert_eq!(
        refused.unwrap_err(),
        AssessError::Calculation {
            error: crate::Error::Rounding,
            line: Some(0),
            levy: Some(1),
        }
    );
    // every line of a levy before the next levy
    let rule = levels(
        Level::Line,
        Rounding::Unnecessary,
        &[("a", "10"), ("b", "10")],
    );
    let lines = vec![line("1", "0.15", &["b"]), line("2", "0.15", &["a"])];
    assert_eq!(
        rule.assess(&LevyDocument::new(lines)).unwrap_err(),
        AssessError::Calculation {
            error: crate::Error::Rounding,
            line: Some(1),
            levy: Some(0),
        }
    );
}

#[test]
fn a_later_base_reads_what_the_spread_left_on_its_line() {
    let rule = LevyRule::builder(eur(), Prices::Exclusive, rounded(Level::Rate))
        .levy(percent("a", "10"))
        .levy(percent("b", "100").base(["a"]))
        .levy(
            percent("c", "100")
                .base(["b"])
                .rounding(rounded(Level::Document)),
        )
        .build()
        .unwrap();
    let result = assess(&rule, each(&["0.14", "0.14", "0.14"], &["a", "b", "c"]));
    assert_eq!(cents(&result), [[2, 2, 2], [1, 1, 1], [1, 1, 1]]);
}

#[test]
fn a_spread_of_large_amounts_stays_exact() {
    let rule = levels(Level::Document, Rounding::HalfExpand, &[("a", "1/3")]);
    let big = "1000000000000000000000000000000000000000.01";
    let result = assess(&rule, each(&[big, big, big], &["a"]));
    // each is a third of a cent and a little past a whole cent, and together they are a cent
    let cells: Vec<String> = result
        .lines()
        .iter()
        .map(|line| line.levies()[0].amount().to_decimal())
        .collect();
    assert_eq!(
        cells,
        [
            "3333333333333333333333333333333333333.34",
            "3333333333333333333333333333333333333.33",
            "3333333333333333333333333333333333333.33",
        ]
    );
    assert_eq!(
        result.totals()[0].amount().to_decimal(),
        "10000000000000000000000000000000000000.00"
    );
    assert_eq!(
        *result.totals()[0].residual().value(),
        "1/10000".parse().unwrap()
    );
}

// --- an exact calculation of its own -----------------------------------------------------------

/// An exact rational with a positive denominator, never reduced.
#[derive(Clone, Debug)]
struct Frac(BigInt, BigInt);

impl Frac {
    fn add(&self, other: &Self) -> Self {
        Self(&self.0 * &other.1 + &other.0 * &self.1, &self.1 * &other.1)
    }

    fn neg(&self) -> Self {
        Self(-&self.0, self.1.clone())
    }

    fn same(&self, other: &Self) -> bool {
        &self.0 * &other.1 == &other.0 * &self.1
    }
}

fn ten(places: u16) -> BigInt {
    BigInt::from(10).pow(u32::from(places))
}

fn units(value: &BigInt, places: u16) -> Frac {
    Frac(value.clone(), ten(places))
}

/// `value` to a whole number, or `None` when `mode` is unnecessary and it isn't one.
fn round(value: &Frac, mode: Rounding) -> Option<BigInt> {
    let zero = BigInt::from(0);
    let negative = value.0 < zero;
    let top = if negative { -&value.0 } else { value.0.clone() };
    let (mut whole, rest) = (&top / &value.1, &top % &value.1);
    if rest != zero {
        let twice: BigInt = &rest * 2;
        let up = match mode {
            Rounding::Unnecessary => return None,
            Rounding::Expand => true,
            Rounding::Trunc => false,
            Rounding::HalfExpand => twice >= value.1,
            Rounding::HalfTrunc => twice > value.1,
            Rounding::HalfEven => twice > value.1 || (twice == value.1 && &whole % 2 != zero),
            other => panic!("no rule has {other:?}"),
        };
        if up {
            whole += 1;
        }
    }
    Some(if negative { -whole } else { whole })
}

const PERCENTS: &[(&str, i64, i64)] = &[
    ("0", 0, 1),
    ("5", 5, 1),
    ("7.7", 77, 10),
    ("-15", -15, 1),
    ("1/3", 1, 3),
    ("-2.5/0.75", -10, 3),
    ("12.5", 25, 2),
    ("100", 100, 1),
    ("1.9e1", 19, 1),
];

const MODES: &[Rounding] = &[
    Rounding::HalfEven,
    Rounding::HalfExpand,
    Rounding::HalfTrunc,
    Rounding::Expand,
    Rounding::Trunc,
    Rounding::Unnecessary,
];

/// xorshift64*, so that the counts below can be pinned.
struct Draw(u64);

impl Draw {
    fn below(&mut self, limit: u64) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 32) % limit
    }

    fn of<T: Copy>(&mut self, choices: &[T]) -> T {
        choices[usize::try_from(self.below(choices.len() as u64)).unwrap()]
    }

    fn flip(&mut self) -> bool {
        self.below(2) == 0
    }
}

struct Case {
    level: Level,
    scale: u16,
    step: u64,
    mode: Rounding,
    payable: Option<(u16, u64, Rounding)>,
    /// Percent, and the base as positions among `price`, `discount` and then the levies.
    levies: Vec<(usize, Option<Vec<usize>>)>,
    /// Each levy's own rounding, if the case draws any: empty when none has one.
    own: Vec<Option<Own>>,
    /// Price and discount in units, the decimals they are written with beyond the scale, and the
    /// levies named.
    lines: Vec<([BigInt; 2], u16, Vec<usize>)>,
}

/// A levy's rounding as it is written: what is left out has the currency's default.
#[derive(Clone, Copy, PartialEq)]
struct Own {
    level: Level,
    scale: Option<u16>,
    increment: Option<u64>,
    mode: Option<Rounding>,
}

impl Case {
    fn own(&self, levy: usize) -> Option<Own> {
        self.own.get(levy).copied().flatten()
    }

    /// The level, the step in units of the rule's scale, and the mode a levy is rounded with.
    fn effective(&self, levy: usize) -> (Level, BigInt, Rounding) {
        match self.own(levy) {
            None => (self.level, self.step.into(), self.mode),
            Some(own) => {
                // the euro's two places
                let places = own.scale.unwrap_or(2);
                let step = BigInt::from(own.increment.unwrap_or(1)) * ten(self.scale) / ten(places);
                let mode = own.mode.unwrap_or(Rounding::HalfExpand);
                (own.level, step, mode)
            }
        }
    }
}

fn case(draw: &mut Draw) -> Case {
    let mode = draw.of(MODES);
    let scale = draw.of(&[0, 2, 2, 4]);
    let step = draw.of(&[1, 1, 5, 25]);
    let levies: Vec<_> = (0..draw.below(5) as usize)
        .map(|at| {
            let mut base: Vec<usize> = (0..2 + at).filter(|_| draw.flip()).collect();
            if base.is_empty() {
                base.push(0);
            }
            let percent = draw.below(PERCENTS.len() as u64) as usize;
            (percent, draw.flip().then_some(base))
        })
        .collect();
    let payable = draw
        .flip()
        .then(|| (draw.of(&[0, 1, 2, 4]), draw.of(&[1, 5]), draw.of(MODES)));
    let lines = (0..draw.below(5))
        .map(|_| {
            let size = if draw.below(8) == 0 { ten(30) } else { ten(0) };
            let amounts = [(); 2].map(|()| {
                let steps = BigInt::from(draw.below(200_001)) - 100_000;
                steps * step * &size
            });
            let mut named: Vec<usize> = (0..levies.len()).filter(|_| draw.below(4) > 0).collect();
            if draw.flip() {
                named.reverse();
            }
            (amounts, draw.of(&[0, 0, 3]), named)
        })
        .collect();
    Case {
        level: Level::Line,
        scale,
        step,
        mode,
        payable,
        levies,
        own: Vec::new(),
        lines,
    }
}

const LEVELS: &[Level] = &[Level::Line, Level::Rate, Level::Document];

/// A rounding whose step is a multiple of the rule's, or `None` if the drawn one isn't.
fn own(draw: &mut Draw, scale: u16, step: u64) -> Option<Own> {
    let own = Own {
        level: draw.of(LEVELS),
        scale: draw.of(&[None, Some(0), Some(1), Some(2), Some(4), Some(5)]),
        increment: draw.of(&[None, Some(1), Some(5), Some(25), Some(500), Some(1000)]),
        mode: draw.flip().then(|| draw.of(MODES)),
    };
    let top = BigInt::from(own.increment.unwrap_or(1)) * ten(scale);
    let bottom = ten(own.scale.unwrap_or(2)) * step;
    (&top % &bottom == BigInt::from(0)).then_some(own)
}

/// Cases with every level and own roundings, and lines small and alike enough to tie.
fn spread_case(draw: &mut Draw) -> Case {
    let mut case = case(draw);
    case.level = draw.of(LEVELS);
    case.own = (0..case.levies.len())
        .map(|_| {
            draw.flip()
                .then(|| own(draw, case.scale, case.step))
                .flatten()
        })
        .collect();
    // more lines, a few small amounts among them, and repeats
    let more = draw.below(5);
    for _ in 0..more {
        let amounts = [(); 2].map(|()| (BigInt::from(draw.below(61)) - 30) * case.step);
        let named = (0..case.levies.len())
            .filter(|_| draw.below(4) > 0)
            .collect();
        case.lines.push((amounts, 0, named));
        if draw.flip() {
            let repeated = case.lines[case.lines.len() - 1].clone();
            case.lines.push(repeated);
        }
    }
    // the levies rounded over the document have one step and mode
    let mut first: Option<(BigInt, Rounding, usize)> = None;
    for at in 0..case.levies.len() {
        let (level, step, mode) = case.effective(at);
        if level != Level::Document {
            continue;
        }
        match &first {
            None => first = Some((step, mode, at)),
            Some((wanted, other, from)) => {
                if (&step, mode) != (wanted, *other) {
                    case.own[at] = case.own[*from];
                }
            }
        }
    }
    // and no base names one
    for at in 0..case.levies.len() {
        let together: Vec<usize> = (0..at)
            .filter(|&earlier| case.effective(earlier).0 == Level::Document)
            .collect();
        if let Some(base) = &mut case.levies[at].1 {
            base.retain(|&part| part < 2 || !together.contains(&(part - 2)));
            if base.is_empty() {
                base.push(0);
            }
        }
    }
    case
}

/// Every figure of an assessment in order: its name and its value in major units.
type Figures = Vec<(String, Frac)>;

/// The line and levy a rounding was refused at; neither for the payable.
type Refused = (Option<usize>, Option<usize>);

/// Every percentage is a whole number of this part of a unit.
const PART: i64 = 3000;

/// How often the spread had something to do.
#[derive(Debug, Default, PartialEq)]
struct Spreads {
    up: u32,
    down: u32,
    /// The last step went to one of several equal errors.
    tied_up: u32,
    tied_down: u32,
    /// Groups with cells of both signs that needed steps.
    mixed: u32,
}

/// The exact values are in parts of a unit; the amounts returned are in units.
fn spread(
    exact: &[BigInt],
    step: &BigInt,
    mode: Rounding,
    seen: &mut Spreads,
) -> Option<Vec<BigInt>> {
    let whole = step * PART;
    let sum: BigInt = exact.iter().sum();
    let goal = round(&Frac(sum, whole.clone()), mode)?;
    let steps = spread_to(exact, &whole, goal, seen);
    Some(steps.into_iter().map(|steps| steps * step).collect())
}

/// The spread of exact values, each over `whole`, one step, to a number of steps.
fn spread_to(exact: &[BigInt], whole: &BigInt, goal: BigInt, seen: &mut Spreads) -> Vec<BigInt> {
    let zero = BigInt::from(0);
    let mut steps: Vec<BigInt> = exact
        .iter()
        .map(|value| round(&Frac(value.clone(), whole.clone()), Rounding::HalfExpand).unwrap())
        .collect();
    let mut missing = goal - steps.iter().sum::<BigInt>();
    if missing == zero {
        return steps;
    }
    let sign = if missing > zero { 1 } else { -1 };
    let errors: Vec<BigInt> = exact
        .iter()
        .zip(&steps)
        .map(|(value, steps)| (value - steps * whole) * sign)
        .collect();
    *(if sign > 0 {
        &mut seen.up
    } else {
        &mut seen.down
    }) += 1;
    seen.mixed += u32::from(
        exact.iter().any(|value| *value > zero) && exact.iter().any(|value| *value < zero),
    );
    // one at a time, the first of the largest errors not yet taken
    let mut taken = vec![false; exact.len()];
    let mut last = 0;
    while missing != zero {
        let mut best: Option<usize> = None;
        for at in 0..exact.len() {
            if !taken[at] && best.is_none_or(|best| errors[at] > errors[best]) {
                best = Some(at);
            }
        }
        let best = best.expect("a figure for every missing step");
        assert!(errors[best] > zero, "an exact figure is never changed");
        taken[best] = true;
        steps[best] += sign;
        missing -= sign;
        last = best;
    }
    if (0..exact.len()).any(|at| !taken[at] && errors[at] == errors[last]) {
        *(if sign > 0 {
            &mut seen.tied_up
        } else {
            &mut seen.tied_down
        }) += 1;
    }
    steps
}

fn oracle(case: &Case, seen: &mut Spreads) -> Result<Figures, Refused> {
    let major = |value: &BigInt| units(value, case.scale);
    let in_parts = |value: &BigInt| Frac(value.clone(), ten(case.scale) * PART);
    let zero = || BigInt::from(0);
    let count = case.levies.len();
    // for each line, its amounts and then every levy as rounded
    let mut values: Vec<Vec<BigInt>> = case
        .lines
        .iter()
        .map(|(amounts, ..)| {
            let mut values = amounts.to_vec();
            values.resize(2 + count, zero());
            values
        })
        .collect();
    let mut bases = vec![vec![zero(); count]; case.lines.len()];
    let mut exacts = vec![vec![zero(); count]; case.lines.len()];
    let work = |line: usize, levy: usize, values: &[Vec<BigInt>]| {
        let (percent, base) = &case.levies[levy];
        let base: BigInt = match base {
            None => &values[line][0] + &values[line][1],
            Some(of) => of.iter().map(|&part| &values[line][part]).sum(),
        };
        let (_, top, bottom) = PERCENTS[*percent];
        let exact = &base * top * (PART / (bottom * 100));
        (base, exact)
    };
    let naming =
        |levy: usize| (0..case.lines.len()).filter(move |&line| case.lines[line].2.contains(&levy));
    for levy in 0..count {
        let (level, step, mode) = case.effective(levy);
        if level == Level::Document {
            continue;
        }
        let lines: Vec<usize> = naming(levy).collect();
        for &line in &lines {
            (bases[line][levy], exacts[line][levy]) = work(line, levy, &values);
        }
        let groups: Vec<Vec<usize>> = if level == Level::Line {
            lines.iter().map(|&line| vec![line]).collect()
        } else if lines.is_empty() {
            Vec::new()
        } else {
            vec![lines]
        };
        for group in groups {
            let exact: Vec<BigInt> = group
                .iter()
                .map(|&line| exacts[line][levy].clone())
                .collect();
            let at = (level == Level::Line).then(|| group[0]);
            let amounts = spread(&exact, &step, mode, seen).ok_or((at, Some(levy)))?;
            for (line, amount) in group.into_iter().zip(amounts) {
                values[line][2 + levy] = amount;
            }
        }
    }
    let mut together = Vec::new();
    for line in 0..case.lines.len() {
        for levy in 0..count {
            if case.effective(levy).0 == Level::Document && case.lines[line].2.contains(&levy) {
                (bases[line][levy], exacts[line][levy]) = work(line, levy, &values);
                together.push((line, levy));
            }
        }
    }
    if let Some(&(_, first)) = together.first() {
        let (_, step, mode) = case.effective(first);
        let exact: Vec<BigInt> = together
            .iter()
            .map(|&(line, levy)| exacts[line][levy].clone())
            .collect();
        let amounts = spread(&exact, &step, mode, seen).ok_or((None, None))?;
        for ((line, levy), amount) in together.into_iter().zip(amounts) {
            values[line][2 + levy] = amount;
        }
    }

    let mut figures = Figures::new();
    let mut push = |name: String, value| figures.push((name, value));
    let mut totals: Vec<Option<(BigInt, BigInt, BigInt)>> = vec![None; count];
    let (mut net_all, mut gross_all) = (zero(), zero());
    for (at, (amounts, _, named)) in case.lines.iter().enumerate() {
        let net = &amounts[0] + &amounts[1];
        let mut gross = net.clone();
        push(format!("net {at}"), major(&net));
        for index in (0..count).filter(|index| named.contains(index)) {
            let amount = &values[at][2 + index];
            let exact = &exacts[at][index];
            push(format!("base {at} l{index}"), major(&bases[at][index]));
            push(format!("exact {at} l{index}"), in_parts(exact));
            push(format!("amount {at} l{index}"), major(amount));
            push(
                format!("residual {at} l{index}"),
                in_parts(&(exact - amount * PART)),
            );
            let total = totals[index].get_or_insert_with(|| (zero(), zero(), zero()));
            total.0 += &bases[at][index];
            total.1 += exact;
            total.2 += amount;
            gross += amount;
        }
        push(format!("gross {at}"), major(&gross));
        net_all += net;
        gross_all += gross;
    }
    for (index, total) in totals.into_iter().enumerate() {
        let Some((base, exact, amount)) = total else {
            continue;
        };
        push(format!("total base l{index}"), major(&base));
        push(format!("total exact l{index}"), in_parts(&exact));
        push(format!("total amount l{index}"), major(&amount));
        push(
            format!("total residual l{index}"),
            in_parts(&(exact - amount * PART)),
        );
    }
    let payable = match case.payable {
        None => major(&gross_all),
        Some((places, increment, mode)) => {
            let steps = Frac(&gross_all * ten(places), ten(case.scale) * increment);
            let steps = round(&steps, mode).ok_or((None, None))?;
            units(&(steps * increment), places)
        }
    };
    push("net".into(), major(&net_all));
    push("gross".into(), major(&gross_all));
    push("adjustment".into(), payable.add(&major(&gross_all).neg()));
    push("payable".into(), payable);
    Ok(figures)
}

fn native(case: &Case) -> Result<Figures, Refused> {
    let name = |at: usize| match at {
        0 => "price".into(),
        1 => "discount".into(),
        _ => format!("l{}", at - 2),
    };
    let mut rounding = LevyRounding::new(case.level)
        .scale(case.scale)
        .increment(case.step);
    rounding = rounding.mode(case.mode);
    let mut rule =
        LevyRule::builder(eur(), Prices::Exclusive, rounding).amounts([name(0), name(1)]);
    for (at, (percent_at, base)) in case.levies.iter().enumerate() {
        let mut levy = percent(&name(at + 2), PERCENTS[*percent_at].0);
        if let Some(of) = base {
            levy = levy.base(of.iter().map(|&part| name(part)));
        }
        if let Some(own) = case.own(at) {
            let mut rounding = LevyRounding::new(own.level);
            if let Some(scale) = own.scale {
                rounding = rounding.scale(scale);
            }
            if let Some(increment) = own.increment {
                rounding = rounding.increment(increment);
            }
            if let Some(mode) = own.mode {
                rounding = rounding.mode(mode);
            }
            levy = levy.rounding(rounding);
        }
        rule = rule.levy(levy);
    }
    if let Some((places, increment, mode)) = case.payable {
        rule = rule.payable(
            PayableRounding::default()
                .scale(places)
                .increment(increment)
                .mode(mode),
        );
    }
    let lines = case
        .lines
        .iter()
        .enumerate()
        .map(|(at, (amounts, extra, named))| {
            let mut line = LevyLine::new(at.to_string());
            for (which, value) in amounts.iter().enumerate() {
                let value = Int::from_big(value * ten(*extra));
                let amount = AnyMoney::from_units(value, case.scale + extra, eur()).unwrap();
                line = line.amount(name(which), amount);
            }
            named
                .iter()
                .fold(line, |line, &levy| line.levy(name(levy + 2)))
        })
        .collect();
    let result = match rule
        .build()
        .expect("a valid rule")
        .assess(&LevyDocument::new(lines))
    {
        Ok(result) => result,
        Err(AssessError::Calculation { error, line, levy }) => {
            assert_eq!(error, crate::Error::Rounding);
            return Err((line, levy));
        }
        Err(other) => panic!("{other:?}"),
    };

    let money = |value: &AnyMoney| units(&value.units().to_big(), value.scale());
    let exact = |value: &crate::exact::AnyExactMoney| {
        let value = value.value();
        Frac(value.numer().to_big(), value.denom().to_big())
    };
    let index = |id: &str| id.strip_prefix('l').unwrap().parse::<usize>().unwrap();
    let mut figures = Figures::new();
    let mut push = |name: String, value| figures.push((name, value));
    for (at, line) in result.lines().iter().enumerate() {
        assert_eq!(line.id(), at.to_string());
        assert!(line.net_residual().value().is_zero());
        push(format!("net {at}"), money(line.net()));
        for cell in line.levies() {
            let l = index(cell.id());
            assert_eq!(
                cell.rate().written_percent(),
                Some(PERCENTS[case.levies[l].0].0)
            );
            push(format!("base {at} l{l}"), money(cell.base()));
            push(format!("exact {at} l{l}"), exact(cell.exact()));
            push(format!("amount {at} l{l}"), money(cell.amount()));
            push(format!("residual {at} l{l}"), exact(cell.residual()));
        }
        push(format!("gross {at}"), money(line.gross()));
    }
    for total in result.totals() {
        let l = index(total.id());
        push(format!("total base l{l}"), money(total.base()));
        push(format!("total exact l{l}"), exact(total.exact()));
        push(format!("total amount l{l}"), money(total.amount()));
        push(format!("total residual l{l}"), exact(total.residual()));
    }
    push("net".into(), money(result.net()));
    push("gross".into(), money(result.gross()));
    push("adjustment".into(), money(result.adjustment()));
    push("payable".into(), money(result.payable()));
    Ok(figures)
}

#[track_caller]
fn agree(found: &Result<Figures, Refused>, expected: &Result<Figures, Refused>, at: usize) {
    match (found, expected) {
        (Ok(found), Ok(expected)) => {
            assert_eq!(found.len(), expected.len(), "case {at}");
            for ((name, value), (wanted, other)) in found.iter().zip(expected) {
                assert_eq!(name, wanted, "case {at}");
                assert!(value.same(other), "case {at}: {name}: {value:?} {other:?}");
            }
        }
        _ => assert_eq!(
            found.as_ref().err(),
            expected.as_ref().err(),
            "case {at}: one refused"
        ),
    }
}

/// The net and the totals of the levies make the gross.
fn adds_up(figures: &Figures) -> bool {
    let of = |wanted: &str| {
        figures
            .iter()
            .filter(|(name, _)| name == wanted || name.starts_with(&format!("{wanted} l")))
            .fold(Frac(0.into(), 1.into()), |sum, (_, value)| sum.add(value))
    };
    of("net").add(&of("total amount")).same(&of("gross"))
}

/// Draws and compares `count` cases and their mirrors: how many were accepted, refused at a
/// line, at a levy's group, or at the document or payable, and left something over.
fn compare(count: usize, mut draw: impl FnMut() -> Case, seen: &mut Spreads) -> [u32; 5] {
    let mut tally = [0; 5];
    for at in 0..count {
        let mut case = draw();
        let expected = oracle(&case, seen);
        let found = native(&case);
        agree(&found, &expected, at);
        match &found {
            Ok(figures) => {
                tally[0] += 1;
                assert!(adds_up(figures), "case {at}");
                within_a_step(&case, figures, at);
                let residual = figures
                    .iter()
                    .any(|(name, value)| name.starts_with("residual") && value.0 != 0.into());
                tally[4] += u32::from(residual);
            }
            Err((Some(_), _)) => tally[1] += 1,
            Err((None, Some(_))) => tally[2] += 1,
            Err((None, None)) => tally[3] += 1,
        }
        // every mode a rule may have mirrors, so a credit is the sale negated
        for (amounts, ..) in &mut case.lines {
            for amount in amounts {
                *amount = -core::mem::take(amount);
            }
        }
        let mirrored = found.map(|figures| {
            figures
                .into_iter()
                .map(|(name, value)| (name, value.neg()))
                .collect()
        });
        agree(&native(&case), &mirrored, at);
    }
    tally
}

/// Every cell is less than its levy's step from its exact value.
fn within_a_step(case: &Case, figures: &Figures, at: usize) {
    for (name, value) in figures {
        let Some((_, levy)) = name
            .strip_prefix("residual ")
            .and_then(|rest| rest.split_once(" l"))
        else {
            continue;
        };
        let step = case.effective(levy.parse().unwrap()).1;
        let size = if value.0 < 0.into() {
            -&value.0
        } else {
            value.0.clone()
        };
        assert!(
            size * ten(case.scale) < step * &value.1,
            "case {at}: {name}"
        );
    }
}

#[test]
fn drawn_cases_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x0064_7563_6174);
    let mut seen = Spreads::default();
    let tally = compare(4000, || case(&mut draw), &mut seen);
    assert_eq!(tally, [3534, 345, 0, 121, 1751]);
}

#[test]
fn drawn_cases_with_every_level_and_own_roundings_agree() {
    let mut draw = Draw(0x6c65_7679);
    let mut seen = Spreads::default();
    let tally = compare(6000, || spread_case(&mut draw), &mut seen);
    assert_eq!(tally, [5056, 271, 256, 417, 3353]);
    assert_eq!(
        seen,
        Spreads {
            up: 1633,
            down: 1661,
            tied_up: 278,
            tied_down: 274,
            mixed: 1231,
        }
    );
}

// --- inclusive prices --------------------------------------------------------------------------

fn inclusive(level: Level, mode: Rounding, levies: Vec<Levy>) -> LevyRule {
    levies
        .into_iter()
        .fold(
            LevyRule::builder(eur(), Prices::Inclusive, rounded(level).mode(mode)),
            LevyRuleBuilder::levy,
        )
        .build()
        .unwrap()
}

/// A line's net, its levies and its gross, as decimals.
fn parts(line: &AssessedLine) -> (String, Vec<String>, String) {
    (
        line.net().to_decimal(),
        line.levies()
            .iter()
            .map(|cell| cell.amount().to_decimal())
            .collect(),
        line.gross().to_decimal(),
    )
}

fn ratio(text: &str) -> Ratio {
    text.parse().unwrap()
}

fn no_net(rule: &LevyRule, lines: Vec<LevyLine>, at: usize) {
    assert_eq!(
        rule.assess(&LevyDocument::new(lines)).unwrap_err(),
        AssessError::Document {
            fault: DocumentFault::NoNet,
            line: at,
            levy: None,
        }
    );
}

#[test]
fn inclusive_percentages_compose_over_the_levies_a_line_names() {
    let rule = inclusive(
        Level::Line,
        Rounding::Unnecessary,
        vec![
            percent("a", "10"),
            percent("b", "10").base(["price", "a"]),
            percent("c", "5").base(["price", "a", "b"]),
        ],
    );
    let lines = vec![
        line("1", "127.05", &["c", "a", "b"]),
        line("2", "115.50", &["c", "b"]),
    ];
    let result = assess(&rule, lines);
    assert_eq!(
        parts(&result.lines()[0]),
        (
            "100.00".into(),
            vec!["10.00".into(), "11.00".into(), "6.05".into()],
            "127.05".into()
        )
    );
    // `a` is skipped, and is zero in the bases that name it
    assert_eq!(
        parts(&result.lines()[1]),
        (
            "100.00".into(),
            vec!["10.00".into(), "5.50".into()],
            "115.50".into()
        )
    );
    let bases: Vec<String> = result.lines()[1]
        .levies()
        .iter()
        .map(|cell| cell.base().to_decimal())
        .collect();
    assert_eq!(bases, ["100.00", "110.00"]);
    assert_eq!(result.net().to_decimal(), "200.00");
    assert_eq!(result.gross().to_decimal(), "242.55");
    assert_eq!(result.payable().to_decimal(), "242.55");
}

#[test]
fn a_reported_base_is_of_the_rounded_net_and_levies() {
    let rule = inclusive(
        Level::Line,
        Rounding::HalfExpand,
        vec![percent("a", "10"), percent("b", "10").base(["price", "a"])],
    );
    let result = assess(&rule, vec![line("1", "100.00", &["a", "b"])]);
    // exactly: net 82.6446…, a 8.2645…, b 9.0909…
    assert_eq!(
        parts(&result.lines()[0]),
        (
            "82.64".into(),
            vec!["8.27".into(), "9.09".into()],
            "100.00".into()
        )
    );
    let [a, b] = result.lines()[0].levies() else {
        panic!("two levies")
    };
    assert_eq!(a.base().to_decimal(), "82.64");
    assert_eq!(b.base().to_decimal(), "90.91");
    assert_eq!(*a.exact().value(), ratio("1000/121"));
    assert_eq!(*b.exact().value(), ratio("100/11"));
    assert_eq!(
        *result.lines()[0].net_residual().value(),
        ratio("10000/121").sub(&ratio("82.64"))
    );
}

#[test]
fn a_mode_rounds_the_net_and_unnecessary_asks_it_of_the_net_alone() {
    let ten = |mode| inclusive(Level::Line, mode, vec![percent("a", "10")]);
    // the net is 10/11: rounding it up leaves less tax
    for (mode, net, tax) in [
        (Rounding::Trunc, "0.90", "0.10"),
        (Rounding::Expand, "0.91", "0.09"),
    ] {
        for sign in ["", "-"] {
            let price = format!("{sign}1.00");
            let result = assess(&ten(mode), vec![line("1", &price, &["a"])]);
            let cell = &result.lines()[0].levies()[0];
            assert_eq!(result.lines()[0].net().to_decimal(), format!("{sign}{net}"));
            assert_eq!(cell.amount().to_decimal(), format!("{sign}{tax}"));
            let signed = |text: &str| ratio(&format!("{sign}1")).mul(&ratio(text));
            assert_eq!(*cell.exact().value(), signed("1/11"));
            assert_eq!(
                *cell.residual().value(),
                signed("1/11").sub(&signed(tax)),
                "{mode:?}"
            );
            assert_eq!(
                *result.lines()[0].net_residual().value(),
                signed("10/11").sub(&signed(net)),
                "{mode:?}"
            );
        }
    }
    // a whole net of 0.10, of which neither levy is a whole number of cents
    let halves = inclusive(
        Level::Line,
        Rounding::Unnecessary,
        vec![
            percent("a", "5").base(["price"]),
            percent("b", "5").base(["price"]),
        ],
    );
    let result = assess(&halves, vec![line("1", "0.11", &["a", "b"])]);
    assert_eq!(cents(&result), [[0, 1]]);
    assert_eq!(result.lines()[0].net().to_decimal(), "0.10");
    // 0.10 at 10% has no whole net, per line or over the lines that name it
    for (level, line_at) in [
        (Level::Line, Some(0)),
        (Level::Rate, None),
        (Level::Document, None),
    ] {
        let rule = inclusive(level, Rounding::Unnecessary, vec![percent("a", "10")]);
        assert_eq!(
            rule.assess(&LevyDocument::new(each(&["0.10"], &["a"])))
                .unwrap_err(),
            AssessError::Calculation {
                error: crate::Error::Rounding,
                line: line_at,
                levy: None,
            }
        );
    }
    // neither line has a whole net, and the two together have
    let rule = inclusive(Level::Rate, Rounding::Unnecessary, vec![percent("a", "10")]);
    let result = assess(&rule, each(&["0.05", "0.06"], &["a"]));
    assert_eq!(result.net().to_decimal(), "0.10");
    assert_eq!(cents(&result), [[0], [1]]);
}

#[test]
fn lines_that_name_the_same_levies_share_a_net_however_they_are_placed() {
    let levies = || {
        vec![
            percent("a", "10").base(["price"]),
            percent("b", "10").base(["price"]),
        ]
    };
    let lines = || {
        vec![
            line("1", "0.05", &["a", "b"]),
            line("2", "0.05", &["a"]),
            line("3", "0.05", &["b", "a"]),
        ]
    };
    for level in [Level::Rate, Level::Document] {
        let rule = inclusive(level, Rounding::HalfExpand, levies());
        // lines 1 and 3: 0.10 / 1.2 is 0.08, and four equal cells take the two steps of tax in
        // the order of the lines, then the rule's
        let result = assess(&rule, lines());
        assert_eq!(
            cents(&result),
            [vec![1, 1], vec![0], vec![0, 0]],
            "{level:?}"
        );
        assert_eq!(result.net().to_decimal(), "0.13");
        // the same percentage under another id is another set: `b` pooled with `a` would give
        // the step to the first line
        let apart = vec![
            line("1", "0.05", &["b"]),
            line("2", "0.05", &["a"]),
            line("3", "0.05", &["a"]),
        ];
        assert_eq!(cents(&assess(&rule, apart)), [[0], [1], [0]], "{level:?}");
    }
    let rule = inclusive(Level::Line, Rounding::HalfExpand, levies());
    assert_eq!(
        cents(&assess(&rule, lines())),
        [vec![1, 0], vec![0], vec![1, 0]]
    );
}

#[test]
fn a_price_that_is_no_positive_multiple_of_a_net_is_refused_before_any_rounding() {
    let rule = inclusive(
        Level::Line,
        Rounding::Unnecessary,
        vec![
            percent("all", "-100").base(["price"]),
            percent("more", "-150").base(["price"]),
            percent("most", "-99.99").base(["price"]),
            percent("x", "-60").base(["price"]),
            percent("y", "-60").base(["price"]),
            percent("half", "-50").base(["price"]),
            percent("much", "250").base(["price"]),
        ],
    );
    for price in ["0", "1.00", "-1.00"] {
        for levies in [&["all"][..], &["more"], &["x", "y"]] {
            no_net(&rule, vec![line("1", price, levies)], 0);
        }
    }
    // the first line's net isn't whole, and the second has none
    let lines = vec![line("1", "0.01", &["much"]), line("2", "1", &["more"])];
    no_net(&rule, lines, 1);
    // a levy no line names refuses nothing, and a positive divisor however small is taken
    let lines = vec![
        line("1", "0.01", &["most"]),
        line("2", "5.00", &["half"]),
        line("3", "-5.00", &["half"]),
        line("4", "35.00", &["much"]),
        line("5", "1.23", &[]),
        line("6", "0", &["x"]),
    ];
    let result = assess(&rule, lines);
    let found: Vec<_> = result.lines().iter().map(parts).collect();
    let of = |net: &str, levies: &[&str], gross: &str| {
        let levies: Vec<String> = levies.iter().map(|&levy| levy.into()).collect();
        (String::from(net), levies, String::from(gross))
    };
    assert_eq!(
        found,
        [
            of("100.00", &["-99.99"], "0.01"),
            of("10.00", &["-5.00"], "5.00"),
            of("-10.00", &["5.00"], "-5.00"),
            of("10.00", &["25.00"], "35.00"),
            of("1.23", &[], "1.23"),
            of("0.00", &["0.00"], "0.00"),
        ]
    );
    assert!(result.lines()[4].net_residual().value().is_zero());
}

#[test]
fn large_inclusive_amounts_stay_exact() {
    let rule = inclusive(
        Level::Document,
        Rounding::HalfExpand,
        vec![percent("a", "1/3")],
    );
    let big = "1000000000000000000000000000000000000000.01";
    let result = assess(&rule, each(&[big, big, big], &["a"]));
    let exact = ratio("3000000000000000000000000000000000000000.03").div(&ratio("301/300"));
    let net = result.net().to_decimal();
    let residual = exact.unwrap().sub(&ratio(&net));
    assert!(residual > ratio("-0.005") && residual < ratio("0.005"));
    let sum = result.lines().iter().fold(Ratio::ZERO, |sum, line| {
        sum.add(line.net_residual().value())
    });
    assert_eq!(sum, residual);
    assert_eq!(
        ratio(&net).add(&ratio(&result.totals()[0].amount().to_decimal())),
        ratio("3000000000000000000000000000000000000000.03")
    );
}

// --- an exact calculation of inclusive prices --------------------------------------------------

const SHARES: &[(&str, i64, i64)] = &[
    ("0", 0, 1),
    ("5", 5, 1),
    ("7.7", 77, 10),
    ("-15", -15, 1),
    ("1/3", 1, 3),
    ("-2.5/0.75", -10, 3),
    ("12.5", 25, 2),
    ("100", 100, 1),
    ("1.9e1", 19, 1),
    ("250", 250, 1),
    ("-60", -60, 1),
    ("-100", -100, 1),
];

struct Priced {
    level: Level,
    scale: u16,
    step: u64,
    mode: Rounding,
    payable: Option<(u16, u64, Rounding)>,
    /// Percent, and the base as positions among `price` and then the levies.
    levies: Vec<(usize, Option<Vec<usize>>)>,
    /// Price in units, the decimals it is written with beyond the scale, and the levies named.
    lines: Vec<(BigInt, u16, Vec<usize>)>,
}

#[derive(Clone, Debug, PartialEq)]
enum Stop {
    NoNet(usize),
    /// The line of the net that isn't whole, when each line is rounded by itself; else a
    /// group's or the payable.
    Rounding(Option<usize>),
}

fn priced(draw: &mut Draw) -> Priced {
    let level = draw.of(LEVELS);
    let mode = draw.of(MODES);
    let scale = draw.of(&[0, 2, 2, 4]);
    let step = draw.of(&[1, 1, 5, 25]);
    let levies: Vec<_> = (0..draw.below(5) as usize)
        .map(|at| {
            let base: Vec<usize> = (0..1 + at)
                // over the document no base may name a levy
                .filter(|&part| part == 0 || (level != Level::Document && draw.flip()))
                .collect();
            let percent = draw.below(SHARES.len() as u64) as usize;
            (percent, draw.flip().then_some(base))
        })
        .collect();
    let payable = draw
        .flip()
        .then(|| (draw.of(&[0, 1, 2, 4]), draw.of(&[1, 5]), draw.of(MODES)));
    // a few sets of levies, so that lines share them
    let sets: Vec<Vec<usize>> = (0..3)
        .map(|_| (0..levies.len()).filter(|_| draw.below(3) > 0).collect())
        .collect();
    let lines = (0..draw.below(9))
        .map(|_| {
            let price = match draw.below(8) {
                0 => (BigInt::from(draw.below(200_001)) - 100_000) * ten(30),
                1..=3 => BigInt::from(draw.below(200_001)) - 100_000,
                _ => BigInt::from(draw.below(61)) - 30,
            };
            let mut named = sets[draw.below(3) as usize].clone();
            if draw.flip() {
                named.reverse();
            }
            (price * step, draw.of(&[0, 0, 3]), named)
        })
        .collect();
    Priced {
        level,
        scale,
        step,
        mode,
        payable,
        levies,
        lines,
    }
}

fn expected(case: &Priced, seen: &mut Spreads) -> Result<Figures, Stop> {
    let zero = || BigInt::from(0);
    let count = case.levies.len();
    let step = BigInt::from(case.step);
    // every multiple of the net is a whole number of these parts
    let one = BigInt::from(PART).pow(u32::try_from(count).unwrap());
    // for each line, what each levy is of the net, and the net and levies together
    let mut solved: Vec<(Vec<BigInt>, BigInt)> = Vec::new();
    for (at, (_, _, named)) in case.lines.iter().enumerate() {
        let mut multiples = vec![zero(); count];
        let mut whole = one.clone();
        for levy in (0..count).filter(|levy| named.contains(levy)) {
            let (percent, base) = &case.levies[levy];
            let of: BigInt = base
                .clone()
                .unwrap_or_else(|| vec![0])
                .iter()
                .map(|&part| match part {
                    0 => one.clone(),
                    _ => multiples[part - 1].clone(),
                })
                .sum();
            let (_, top, bottom) = SHARES[*percent];
            multiples[levy] = of * top * (PART / (bottom * 100)) / PART;
            whole += &multiples[levy];
        }
        if whole <= zero() {
            return Err(Stop::NoNet(at));
        }
        solved.push((multiples, whole));
    }

    let mut groups: Vec<Vec<usize>> = Vec::new();
    for at in 0..case.lines.len() {
        let of = |line: usize| {
            let mut named = case.lines[line].2.clone();
            named.sort_unstable();
            named
        };
        match groups.iter_mut().find(|group| of(group[0]) == of(at)) {
            Some(group) if case.level != Level::Line => group.push(at),
            _ => groups.push(vec![at]),
        }
    }
    let mut values: Vec<Vec<BigInt>> = vec![vec![zero(); 1 + count]; case.lines.len()];
    for group in &groups {
        let whole = &solved[group[0]].1;
        let price: BigInt = group.iter().map(|&line| &case.lines[line].0).sum();
        let net = round(&Frac(&price * &one, whole * &step), case.mode)
            .ok_or_else(|| Stop::Rounding((case.level == Level::Line).then(|| group[0])))?;
        let mut cells = Vec::new();
        for &line in group {
            for levy in 0..count {
                if case.lines[line].2.contains(&levy) {
                    cells.push((line, levy));
                }
            }
        }
        let exact: Vec<BigInt> = cells
            .iter()
            .map(|&(line, levy)| &case.lines[line].0 * &solved[line].0[levy])
            .collect();
        let goal = &price / &step - net;
        let steps = spread_to(&exact, &(whole * &step), goal, seen);
        for ((line, levy), steps) in cells.into_iter().zip(steps) {
            values[line][1 + levy] = steps * &step;
        }
    }

    let major = |value: &BigInt| units(value, case.scale);
    let exact = |top: BigInt, whole: &BigInt| Frac(top, whole * ten(case.scale));
    let mut figures = Figures::new();
    let mut push = |name: String, value| figures.push((name, value));
    let mut totals: Vec<Option<(BigInt, Frac, BigInt)>> = vec![None; count];
    let (mut net_all, mut gross_all) = (zero(), zero());
    for (at, (price, _, named)) in case.lines.iter().enumerate() {
        let (multiples, whole) = &solved[at];
        let cells = (0..count).filter(|levy| named.contains(levy));
        let net = price
            - cells
                .clone()
                .map(|levy| &values[at][1 + levy])
                .sum::<BigInt>();
        values[at][0] = net.clone();
        push(format!("net {at}"), major(&net));
        push(
            format!("net residual {at}"),
            exact(price * &one - &net * whole, whole),
        );
        for levy in cells {
            let base: BigInt = case.levies[levy]
                .1
                .clone()
                .unwrap_or_else(|| vec![0])
                .iter()
                .map(|&part| &values[at][part])
                .sum();
            let amount = values[at][1 + levy].clone();
            let value = exact(price * &multiples[levy], whole);
            push(format!("base {at} l{levy}"), major(&base));
            push(format!("exact {at} l{levy}"), value.clone());
            push(format!("amount {at} l{levy}"), major(&amount));
            push(
                format!("residual {at} l{levy}"),
                value.add(&major(&amount).neg()),
            );
            let total =
                totals[levy].get_or_insert_with(|| (zero(), Frac(zero(), 1.into()), zero()));
            total.0 += base;
            total.1 = total.1.add(&value);
            total.2 += amount;
        }
        push(format!("gross {at}"), major(price));
        net_all += net;
        gross_all += price;
    }
    for (levy, total) in totals.into_iter().enumerate() {
        let Some((base, value, amount)) = total else {
            continue;
        };
        push(format!("total base l{levy}"), major(&base));
        push(format!("total exact l{levy}"), value.clone());
        push(format!("total amount l{levy}"), major(&amount));
        push(
            format!("total residual l{levy}"),
            value.add(&major(&amount).neg()),
        );
    }
    let payable = match case.payable {
        None => major(&gross_all),
        Some((places, increment, mode)) => {
            let steps = Frac(&gross_all * ten(places), ten(case.scale) * increment);
            let steps = round(&steps, mode).ok_or(Stop::Rounding(None))?;
            units(&(steps * increment), places)
        }
    };
    push("net".into(), major(&net_all));
    push("gross".into(), major(&gross_all));
    push("adjustment".into(), payable.add(&major(&gross_all).neg()));
    push("payable".into(), payable);
    Ok(figures)
}

fn assessed(case: &Priced) -> Result<Figures, Stop> {
    let name = |at: usize| match at {
        0 => "price".into(),
        _ => format!("l{}", at - 1),
    };
    let rounding = LevyRounding::new(case.level)
        .scale(case.scale)
        .increment(case.step)
        .mode(case.mode);
    let mut rule = LevyRule::builder(eur(), Prices::Inclusive, rounding);
    for (at, (percent_at, base)) in case.levies.iter().enumerate() {
        let mut levy = percent(&name(at + 1), SHARES[*percent_at].0);
        if let Some(of) = base {
            levy = levy.base(of.iter().map(|&part| name(part)));
        }
        rule = rule.levy(levy);
    }
    if let Some((places, increment, mode)) = case.payable {
        rule = rule.payable(
            PayableRounding::default()
                .scale(places)
                .increment(increment)
                .mode(mode),
        );
    }
    let lines = case
        .lines
        .iter()
        .enumerate()
        .map(|(at, (price, extra, named))| {
            let value = Int::from_big(price * ten(*extra));
            let amount = AnyMoney::from_units(value, case.scale + extra, eur()).unwrap();
            let line = LevyLine::new(at.to_string()).amount("price", amount);
            named
                .iter()
                .fold(line, |line, &levy| line.levy(name(levy + 1)))
        })
        .collect();
    let rule = rule.build().expect("a valid rule");
    let result = match rule.assess(&LevyDocument::new(lines)) {
        Ok(result) => result,
        Err(AssessError::Calculation { error, line, levy }) => {
            assert_eq!((error, levy), (crate::Error::Rounding, None));
            return Err(Stop::Rounding(line));
        }
        Err(AssessError::Document {
            fault: DocumentFault::NoNet,
            line,
            levy: None,
        }) => return Err(Stop::NoNet(line)),
        Err(other) => panic!("{other:?}"),
    };

    let money = |value: &AnyMoney| units(&value.units().to_big(), value.scale());
    let exact = |value: &crate::exact::AnyExactMoney| {
        let value = value.value();
        Frac(value.numer().to_big(), value.denom().to_big())
    };
    let index = |id: &str| id.strip_prefix('l').unwrap().parse::<usize>().unwrap();
    let mut figures = Figures::new();
    let mut push = |name: String, value| figures.push((name, value));
    for (at, line) in result.lines().iter().enumerate() {
        push(format!("net {at}"), money(line.net()));
        push(format!("net residual {at}"), exact(line.net_residual()));
        for cell in line.levies() {
            let l = index(cell.id());
            push(format!("base {at} l{l}"), money(cell.base()));
            push(format!("exact {at} l{l}"), exact(cell.exact()));
            push(format!("amount {at} l{l}"), money(cell.amount()));
            push(format!("residual {at} l{l}"), exact(cell.residual()));
        }
        push(format!("gross {at}"), money(line.gross()));
    }
    for total in result.totals() {
        let l = index(total.id());
        push(format!("total base l{l}"), money(total.base()));
        push(format!("total exact l{l}"), exact(total.exact()));
        push(format!("total amount l{l}"), money(total.amount()));
        push(format!("total residual l{l}"), exact(total.residual()));
    }
    push("net".into(), money(result.net()));
    push("gross".into(), money(result.gross()));
    push("adjustment".into(), money(result.adjustment()));
    push("payable".into(), money(result.payable()));
    Ok(figures)
}

/// Net and tax make the price on every line, in every group and over the document. A group's
/// net is the sum of its exact nets rounded once, and its tax what that leaves of its prices.
fn conserved(case: &Priced, figures: &Figures, at: usize) {
    let value = |name: String| {
        let found = figures.iter().find(|(found, _)| *found == name);
        found.unwrap_or_else(|| panic!("no {name}")).1.clone()
    };
    let none = || Frac(0.into(), 1.into());
    // each group's prices, exact nets, nets and tax
    let mut groups: BTreeMap<Vec<usize>, [Frac; 4]> = BTreeMap::new();
    let mut all = none();
    for (line, (price, _, named)) in case.lines.iter().enumerate() {
        let price = units(price, case.scale);
        let sum = |what: &str| {
            named.iter().fold(none(), |sum, levy| {
                sum.add(&value(format!("{what} {line} l{levy}")))
            })
        };
        let tax = sum("amount");
        let net = value(format!("net {line}"));
        assert!(net.add(&tax).same(&price), "case {at}: line {line}");
        assert!(value(format!("gross {line}")).same(&price), "case {at}");
        all = all.add(&price);
        let mut key = named.clone();
        key.sort_unstable();
        if case.level == Level::Line {
            key = vec![line];
        }
        let group = groups
            .entry(key)
            .or_insert_with(|| [(); 4].map(|()| none()));
        let exact = price.add(&sum("exact").neg());
        for (total, part) in group.iter_mut().zip([price, exact, net, tax]) {
            *total = total.add(&part);
        }
    }
    for [price, exact, net, tax] in groups.values() {
        let steps = Frac(&exact.0 * ten(case.scale), &exact.1 * case.step);
        let rounded = round(&steps, case.mode).expect("an accepted case");
        let rounded = units(&(rounded * case.step), case.scale);
        assert!(net.same(&rounded), "case {at}: {net:?} {rounded:?}");
        assert!(tax.add(&rounded).same(price), "case {at}: {tax:?}");
    }
    assert!(value("gross".into()).same(&all), "case {at}");
    let taxes = figures
        .iter()
        .filter(|(name, _)| name.starts_with("total amount "))
        .fold(none(), |sum, (_, value)| sum.add(value));
    assert!(value("net".into()).add(&taxes).same(&all), "case {at}");
}

#[test]
fn drawn_inclusive_cases_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x696e_636c);
    let mut seen = Spreads::default();
    // accepted, without a net, refused at a line, at a group or the payable, and with something
    // left over
    let mut tally = [0; 5];
    for at in 0..6000 {
        let mut case = priced(&mut draw);
        let wanted = expected(&case, &mut seen);
        let found = assessed(&case);
        let against =
            |found: &Result<Figures, Stop>, wanted: &Result<Figures, Stop>| match (found, wanted) {
                (Ok(found), Ok(wanted)) => agree(&Ok(found.clone()), &Ok(wanted.clone()), at),
                _ => assert_eq!(
                    found.as_ref().err(),
                    wanted.as_ref().err(),
                    "case {at}: one refused"
                ),
            };
        against(&found, &wanted);
        match &found {
            Ok(figures) => {
                tally[0] += 1;
                conserved(&case, figures, at);
                let residual = figures
                    .iter()
                    .any(|(name, value)| name.contains("residual") && value.0 != 0.into());
                tally[4] += u32::from(residual);
            }
            Err(Stop::NoNet(_)) => tally[1] += 1,
            Err(Stop::Rounding(Some(_))) => tally[2] += 1,
            Err(Stop::Rounding(None)) => tally[3] += 1,
        }
        for (price, ..) in &mut case.lines {
            *price = -core::mem::take(price);
        }
        let mirrored = found.map(|figures| {
            figures
                .into_iter()
                .map(|(name, value)| (name, value.neg()))
                .collect()
        });
        against(&assessed(&case), &mirrored);
    }
    assert_eq!(tally, [4774, 510, 194, 522, 2739]);
    assert_eq!(
        seen,
        Spreads {
            up: 1167,
            down: 1202,
            tied_up: 161,
            tied_down: 159,
            mixed: 1311,
        }
    );
}

// --- rates of amounts per unit, sums, greatest and least ----------------------------------------

mod rates;

// --- conditions ----------------------------------------------------------------------------------

mod conditions;

// --- line bounds ---------------------------------------------------------------------------------

mod bounds;
