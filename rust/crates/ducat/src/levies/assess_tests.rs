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

use super::assess::{AssessError, DocumentFault, Unsupported};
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
        let rate = levy["rate"].as_object().expect("a built rule's rate");
        rate.keys().all(|kind| kind == "percent")
            && ["rounding", "min", "max"]
                .iter()
                .all(|key| levy.get(key).is_none())
            && levy["when"].as_array().is_none_or(Vec::is_empty)
    };
    rule["prices"] == "exclusive"
        && rule["rounding"]["level"] == "line"
        && rule["levies"]
            .as_array()
            .expect("levies")
            .iter()
            .all(plain_levy)
        && document.get("rates").is_none()
        && !foreign(&document["lines"], currency)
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
            ("assess", "ok", 70),
            ("assess", "range", 10),
            ("assess", "rounding", 6),
            ("reader", "range", 1),
            ("reader", "type", 10),
            ("build", "range", 1),
        ])
    );
    assert_eq!(matched.values().sum::<u32>(), 98);
    assert_eq!(left.values().sum::<u32>(), 1414);
    // Every row left out, by why:
    // - "unsupported": the gate of the typed assessment refused it
    // - "reader": a quantity of the wrong JSON type, which no typed line can hold, so it is
    //   refused before there is a document for the gate to see
    // - "unread": it has `rates`, which this slice doesn't decode. See `unread_rates`.
    assert_eq!(
        left,
        of(&[
            ("unsupported", "Inclusive", 258),
            ("unsupported", "RoundingLevel", 307),
            ("unsupported", "OwnRounding", 122),
            ("unsupported", "RateKind", 107),
            ("unsupported", "Conditions", 144),
            ("unsupported", "Bounds", 58),
            ("unsupported", "Conversion", 2),
            ("reader", "type", 3),
            ("unread", "unsupported rule", 381),
            ("unread", "rates listed", 27),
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
    let one = || percent("a", "5");
    let inclusive = LevyRule::builder(eur(), Prices::Inclusive, rounding(Level::Line));
    gated(inclusive.levy(one()), Unsupported::Inclusive);
    for level in [Level::Rate, Level::Document] {
        let rule = LevyRule::builder(eur(), Prices::Exclusive, rounding(level));
        gated(rule, Unsupported::RoundingLevel);
    }
    gated(
        builder().levy(one().rounding(rounding(Level::Line))),
        Unsupported::OwnRounding,
    );
    let pc = || LevyRate::percent("5").unwrap();
    let per_unit = LevyRate::per_unit("1", "kg", None).unwrap();
    for rate in [
        per_unit,
        LevyRate::sum(vec![pc()]).unwrap(),
        LevyRate::greatest(vec![pc()]).unwrap(),
        LevyRate::least(vec![pc()]).unwrap(),
    ] {
        gated(builder().levy(Levy::new("a", rate)), Unsupported::RateKind);
    }
    let condition = Condition::new(Scope::Line, ["price"], Comparison::Over, "1", eur()).unwrap();
    gated(
        builder().levy(one().when(condition)),
        Unsupported::Conditions,
    );
    let bound = || Bound::new(Scope::Line, "1", None).unwrap();
    gated(builder().levy(one().min(bound())), Unsupported::Bounds);
    gated(builder().levy(one().max(bound())), Unsupported::Bounds);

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
    scale: u16,
    step: u64,
    mode: Rounding,
    payable: Option<(u16, u64, Rounding)>,
    /// Percent, and the base as positions among `price`, `discount` and then the levies.
    levies: Vec<(usize, Option<Vec<usize>>)>,
    /// Price and discount in units, the decimals they are written with beyond the scale, and the
    /// levies named.
    lines: Vec<([BigInt; 2], u16, Vec<usize>)>,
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
        scale,
        step,
        mode,
        payable,
        levies,
        lines,
    }
}

/// Every figure of an assessment in order: its name and its value in major units.
type Figures = Vec<(String, Frac)>;

/// The line and levy a rounding was refused at; neither for the payable.
type Refused = (Option<usize>, Option<usize>);

fn oracle(case: &Case) -> Result<Figures, Refused> {
    let major = |value: &BigInt| units(value, case.scale);
    let zero = || BigInt::from(0);
    let step = BigInt::from(case.step);
    let mut figures = Figures::new();
    let mut push = |name: String, value| figures.push((name, value));
    let mut totals: Vec<Option<(BigInt, Frac, BigInt)>> = vec![None; case.levies.len()];
    let (mut net_all, mut gross_all) = (zero(), zero());
    for (at, (amounts, _, named)) in case.lines.iter().enumerate() {
        let net = &amounts[0] + &amounts[1];
        let mut gross = net.clone();
        let mut values = amounts.to_vec();
        push(format!("net {at}"), major(&net));
        for (index, (percent, base)) in case.levies.iter().enumerate() {
            if !named.contains(&index) {
                values.push(zero());
                continue;
            }
            let base: BigInt = match base {
                None => net.clone(),
                Some(of) => of.iter().map(|&part| &values[part]).sum(),
            };
            let (_, top, bottom) = PERCENTS[*percent];
            let exact = Frac(&base * top, BigInt::from(bottom * 100));
            let steps = round(&Frac(exact.0.clone(), &exact.1 * &step), case.mode)
                .ok_or((Some(at), Some(index)))?;
            let amount = steps * &step;
            let exact_major = Frac(exact.0.clone(), &exact.1 * ten(case.scale));
            push(format!("base {at} l{index}"), major(&base));
            push(format!("exact {at} l{index}"), exact_major.clone());
            push(format!("amount {at} l{index}"), major(&amount));
            push(
                format!("residual {at} l{index}"),
                exact_major.add(&major(&amount).neg()),
            );
            let total =
                totals[index].get_or_insert_with(|| (zero(), Frac(zero(), 1.into()), zero()));
            total.0 += &base;
            total.1 = total.1.add(&exact_major);
            total.2 += &amount;
            gross += &amount;
            values.push(amount);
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
        push(format!("total exact l{index}"), exact.clone());
        push(format!("total amount l{index}"), major(&amount));
        push(
            format!("total residual l{index}"),
            exact.add(&major(&amount).neg()),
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
    let mut rounding = LevyRounding::new(Level::Line)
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

#[test]
fn drawn_cases_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x0064_7563_6174);
    let (mut accepted, mut line_refused, mut payable_refused) = (0, 0, 0);
    let mut inexact = 0;
    for at in 0..4000 {
        let mut case = case(&mut draw);
        let expected = oracle(&case);
        let found = native(&case);
        agree(&found, &expected, at);
        match &found {
            Ok(figures) => {
                accepted += 1;
                assert!(adds_up(figures), "case {at}");
                let residual = figures
                    .iter()
                    .any(|(name, value)| name.starts_with("residual") && value.0 != 0.into());
                inexact += i32::from(residual);
            }
            Err((Some(_), _)) => line_refused += 1,
            Err((None, _)) => payable_refused += 1,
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
    assert_eq!(
        (accepted, line_refused, payable_refused, inexact),
        (3534, 345, 121, 1751)
    );
}
