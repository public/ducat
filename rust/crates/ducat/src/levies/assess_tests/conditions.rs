//! Conditions: cases of their own, and an exact calculation written apart from the assessment.

use super::*;

fn when(on: Scope, of: &[&str], comparison: Comparison, amount: &str) -> Condition {
    Condition::new(on, of.iter().copied(), comparison, amount, eur()).unwrap()
}

fn over_line(comparison: Comparison, amount: &str) -> Condition {
    when(Scope::Line, &["price"], comparison, amount)
}

fn rule(levies: Vec<Levy>) -> LevyRule {
    levies
        .into_iter()
        .fold(builder(), LevyRuleBuilder::levy)
        .build()
        .unwrap()
}

/// A levy's id and amount on a line, and what each of its conditions found.
type Cell = (String, String, Vec<(bool, Ratio)>);

/// The cells of each line.
fn found(assessment: &Assessment) -> Vec<Vec<Cell>> {
    assessment
        .lines()
        .iter()
        .map(|line| {
            line.levies()
                .iter()
                .map(|cell| {
                    let when = cell
                        .when()
                        .iter()
                        .map(|test| (*test.met(), test.compared().value().clone()))
                        .collect();
                    (cell.id().into(), cell.amount().to_decimal(), when)
                })
                .collect()
        })
        .collect()
}

fn a(amount: &str, when: &[(bool, &str)]) -> Cell {
    cell("a", amount, when)
}

fn cell(id: &str, amount: &str, when: &[(bool, &str)]) -> Cell {
    let when = when
        .iter()
        .map(|&(met, compared)| (met, ratio(compared)))
        .collect();
    (id.into(), amount.into(), when)
}

#[test]
fn each_comparison_is_of_the_magnitude_with_the_threshold_as_written() {
    use Comparison::{AtLeast, Below, Over, UpTo};
    // whether it holds below, at and above the threshold
    for (comparison, holds) in [
        (AtLeast, [false, true, true]),
        (Over, [false, false, true]),
        (UpTo, [true, true, false]),
        (Below, [true, false, false]),
    ] {
        for (threshold, prices) in [
            ("1.5", ["1.49", "1.50", "1.51"]),
            ("15000e-4", ["1.49", "1.50", "1.51"]),
            // finer than the step, so no sum is at it
            ("1.005", ["1.00", "", "1.01"]),
            ("0", ["", "0", "0.01"]),
        ] {
            let levy = percent("a", "100").when(over_line(comparison, threshold));
            let rule = rule(vec![levy]);
            for (price, met) in prices.into_iter().zip(holds) {
                for sign in ["", "-"] {
                    if price.is_empty() {
                        continue;
                    }
                    let price = format!("{sign}{price}");
                    let result = assess(&rule, vec![line("1", &price, &["a"])]);
                    let test = &result.lines()[0].levies()[0].when()[0];
                    assert_eq!(*test.met(), met, "{comparison:?} {threshold} {price}");
                    // the sum keeps its sign
                    assert_eq!(*test.compared().value(), ratio(&price));
                }
            }
        }
    }
}

#[test]
fn signs_cancel_within_a_sum_before_its_magnitude_is_taken() {
    let two = |id: &str, price: &str, discount: &str| {
        line(id, price, &["a"])
            .amount("discount", money(discount))
            .consignment("c")
    };
    for on in [Scope::Line, Scope::Consignment, Scope::Document] {
        let rule = builder()
            .amounts(["price", "discount"])
            .levy(percent("a", "10").when(when(
                on,
                &["price", "discount"],
                Comparison::AtLeast,
                "150",
            )))
            .build()
            .unwrap();
        // magnitudes added would be 199.00 and more
        let result = assess(&rule, vec![two("1", "100", "-99")]);
        assert_eq!(found(&result), [[a("0.00", &[(false, "1")])]]);
        let result = assess(&rule, vec![two("1", "-199", "-1")]);
        assert_eq!(found(&result), [[a("-20.00", &[(true, "-200")])]]);
    }
}

#[test]
fn an_aggregate_is_of_every_line_of_its_scope_and_a_levy_not_named_is_zero_in_it() {
    let rule = |on| {
        rule(vec![
            percent("a", "10"),
            percent("b", "100").when(when(on, &["price", "a"], Comparison::Over, "0")),
        ])
    };
    // consignments apart from each other, with ids that look like parts of keys
    let lines = || {
        vec![
            line("1", "1", &["b"]).consignment("x"),
            line("2", "2", &["a"]).consignment("x "),
            line("3", "4", &["a", "b"]).consignment("x\" 1"),
            line("4", "8", &[]).consignment("x"),
            line("5", "16", &["a"]).consignment("x\" 1"),
            line("6", "32", &["b"]).consignment("x "),
            line("7", "64", &[]),
        ]
    };
    let compared = |result: &Assessment| -> Vec<Ratio> {
        result
            .lines()
            .iter()
            .flat_map(|line| line.levies())
            .flat_map(|cell| cell.when())
            .map(|test| test.compared().value().clone())
            .collect()
    };
    let ratios = |of: &[&str]| of.iter().copied().map(ratio).collect::<Vec<_>>();
    let result = assess(&rule(Scope::Consignment), lines());
    // x: lines 1 and 4; x" 1: lines 3 and 5, and `a` on both; x : lines 2 and 6
    assert_eq!(compared(&result), ratios(&["9", "22", "171/5"]));
    let result = assess(&rule(Scope::Document), lines());
    // 127 and `a` on lines 2, 3 and 5
    assert_eq!(compared(&result), ratios(&["1292/10"; 3]));
    let result = assess(&rule(Scope::Line), lines());
    assert_eq!(compared(&result), ratios(&["1", "44/10", "32"]));
}

#[test]
fn an_earlier_levy_counts_as_it_was_rounded() {
    for on in [Scope::Line, Scope::Consignment, Scope::Document] {
        let at_least = |amount| when(on, &["a"], Comparison::AtLeast, amount);
        let rule = rule(vec![
            // half a cent, rounded to one
            percent("a", "10"),
            percent("b", "100").when(at_least("0.01")),
            percent("c", "100").when(at_least("0.02")),
        ]);
        let result = assess(
            &rule,
            vec![line("1", "0.05", &["a", "b", "c"]).consignment("c")],
        );
        assert_eq!(
            found(&result),
            [[
                a("0.01", &[]),
                cell("b", "0.05", &[(true, "1/100")]),
                cell("c", "0.00", &[(false, "1/100")]),
            ]]
        );
    }
}

#[test]
fn every_condition_is_reported_in_order_and_all_must_hold() {
    let rule = rule(vec![
        percent("a", "10")
            .when(over_line(Comparison::Over, "100"))
            .when(over_line(Comparison::Over, "1"))
            .when(over_line(Comparison::Below, "2")),
        percent("b", "10")
            .when(over_line(Comparison::Over, "1"))
            .when(over_line(Comparison::Below, "100")),
        // the levy that didn't apply is zero in a base and in a sum
        percent("c", "100").base(["price", "a"]).when(when(
            Scope::Line,
            &["a"],
            Comparison::UpTo,
            "0",
        )),
    ]);
    let result = assess(&rule, vec![line("1", "50", &["a", "b", "c"])]);
    assert_eq!(
        found(&result),
        [[
            a("0.00", &[(false, "50"), (true, "50"), (false, "50")]),
            cell("b", "5.00", &[(true, "50"), (true, "50")]),
            cell("c", "50.00", &[(true, "0")]),
        ]]
    );
    assert_eq!(
        written(&result)["lines"][0]["levies"][1]["decided"],
        json!({ "when": [
            { "met": true, "compared": { "amount": "50/1", "currency": "EUR" } },
            { "met": true, "compared": { "amount": "50/1", "currency": "EUR" } },
        ] })
    );
}

#[test]
fn a_levy_that_does_not_apply_evaluates_nothing_but_its_document_is_still_checked() {
    let mixed = LevyRate::greatest(vec![
        LevyRate::per_unit("1", "kg", None).unwrap(),
        LevyRate::percent("-10").unwrap(),
    ])
    .unwrap();
    let never = || over_line(Comparison::Below, "0");
    for level in [Level::Line, Level::Rate, Level::Document] {
        let unnecessary = LevyRounding::new(level).mode(Rounding::Unnecessary);
        let rule = builder()
            .levy(
                Levy::new("a", mixed.clone())
                    .rounding(unnecessary)
                    .when(never()),
            )
            .levy(percent("b", "0.1").rounding(unnecessary).when(never()))
            .build()
            .unwrap();
        let goods = line("1", "1", &["a", "b"]).quantity("kg", "1");
        let result = assess(&rule, vec![goods]);
        for cell in result.lines()[0].levies() {
            assert_eq!(cell.amount().to_decimal(), "0.00");
            assert_eq!(*cell.exact().value(), ratio("0"));
            assert_eq!(*cell.residual().value(), ratio("0"));
            // the base and the rate are still reported
            assert_eq!(cell.base().to_decimal(), "1.00");
            assert!(cell.picks().is_empty() && cell.quantities().is_empty());
        }
        assert_eq!(*result.lines()[0].levies()[0].rate(), mixed);
        // no total has a base that wasn't taxed
        for total in result.totals() {
            assert_eq!(total.base().to_decimal(), "0.00");
        }
        refused(
            &rule,
            vec![line("1", "1", &["b", "a"])],
            DocumentFault::MissingQuantity,
            1,
        );
        let opposite = line("1", "1", &["b", "a"]).quantity("kg", "-1");
        refused(&rule, vec![opposite], DocumentFault::OppositeSigns, 1);
        let unreadable = line("1", "1", &["b"]).quantity("kg", "x");
        assert_eq!(
            rule.assess(&LevyDocument::new(vec![unreadable]))
                .unwrap_err(),
            AssessError::Document {
                fault: DocumentFault::Quantity,
                line: 0,
                levy: None,
            }
        );
    }
}

#[test]
fn a_cell_that_does_not_apply_takes_no_step_of_its_group() {
    for level in [Level::Rate, Level::Document] {
        let rule = builder()
            .levy(
                percent("a", "10")
                    .rounding(LevyRounding::new(level).mode(Rounding::Expand))
                    .when(over_line(Comparison::Below, "1")),
            )
            .build()
            .unwrap();
        // the first would tie with the others, if it had its exact amount
        let lines = ["1.02", "0.02", "0.02"];
        let lines = lines.iter().zip(["1", "2", "3"]);
        let lines = lines.map(|(price, id)| line(id, price, &["a"])).collect();
        let result = assess(&rule, lines);
        assert_eq!(
            found(&result),
            [
                [a("0.00", &[(false, "102/100")])],
                [a("0.01", &[(true, "2/100")])],
                [a("0.00", &[(true, "2/100")])],
            ]
        );
        assert_eq!(result.totals()[0].base().to_decimal(), "0.04");
    }
}

#[track_caller]
fn refused(rule: &LevyRule, lines: Vec<LevyLine>, fault: DocumentFault, levy: usize) {
    let at = lines.len() - 1;
    assert_eq!(
        rule.assess(&LevyDocument::new(lines)).unwrap_err(),
        AssessError::Document {
            fault,
            line: at,
            levy: Some(levy),
        }
    );
}

#[test]
fn a_consignment_is_needed_only_by_a_line_naming_a_levy_that_sums_one() {
    let grouped = when(Scope::Consignment, &["price"], Comparison::Over, "0");
    let weighed = LevyRate::per_unit("1", "kg", None).unwrap();
    let rule = rule(vec![
        percent("a", "10").when(when(Scope::Document, &["price"], Comparison::Over, "0")),
        // one condition that fails doesn't spare the line its consignment
        Levy::new("b", weighed)
            .when(over_line(Comparison::Below, "0"))
            .when(grouped),
    ]);
    assess(&rule, vec![line("1", "1", &["a"])]);
    let weighed = |id| line(id, "1", &["a", "b"]).quantity("kg", "1");
    refused(
        &rule,
        vec![line("1", "1", &["a"]), weighed("2")],
        DocumentFault::MissingConsignment,
        1,
    );
    // the quantity is asked for first
    refused(
        &rule,
        vec![line("1", "1", &["a", "b"])],
        DocumentFault::MissingQuantity,
        1,
    );
    let empty = weighed("1").consignment("");
    assert_eq!(
        rule.assess(&LevyDocument::new(vec![empty])).unwrap_err(),
        AssessError::Document {
            fault: DocumentFault::EmptyConsignment,
            line: 0,
            levy: None,
        }
    );
}

/// Each total's base, exact value, amount and residual.
fn totals(assessment: &Assessment) -> Vec<(String, Ratio, String, Ratio)> {
    assessment
        .totals()
        .iter()
        .map(|total| {
            (
                total.base().to_decimal(),
                total.exact().value().clone(),
                total.amount().to_decimal(),
                total.residual().value().clone(),
            )
        })
        .collect()
}

fn total(base: &str, exact: &str, amount: &str, residual: &str) -> (String, Ratio, String, Ratio) {
    (base.into(), ratio(exact), amount.into(), ratio(residual))
}

#[test]
fn a_total_leaves_out_the_base_of_every_cell_that_does_not_apply() {
    let rule = builder()
        .levy(
            percent("a", "10")
                .rounding(LevyRounding::new(Level::Rate))
                .when(over_line(Comparison::Below, "1")),
        )
        .build()
        .unwrap();
    // one cell, several, and one of two
    for (prices, expected) in [
        (&["1.02"][..], total("0.00", "0", "0.00", "0")),
        (&["1.02", "2.00"], total("0.00", "0", "0.00", "0")),
        (&["1.02", "0.02"], total("0.02", "1/500", "0.00", "1/500")),
    ] {
        let lines = prices
            .iter()
            .enumerate()
            .map(|(at, price)| line(&at.to_string(), price, &["a"]))
            .collect();
        let result = assess(&rule, lines);
        assert_eq!(totals(&result), [expected], "{prices:?}");
        // each cell still reports its own
        for (line, price) in result.lines().iter().zip(prices) {
            assert_eq!(line.levies()[0].base().to_decimal(), *price);
        }
    }
}

#[test]
fn a_grouped_condition_reads_an_earlier_levy_as_its_group_rounded_it() {
    let whole = |id| percent(id, "100").base(["price"]);
    let rule = builder()
        .levy(percent("a", "10").rounding(LevyRounding::new(Level::Rate)))
        // computed after the levies that follow it
        .levy(
            whole("b")
                .rounding(LevyRounding::new(Level::Document))
                .when(when(Scope::Document, &["a"], Comparison::AtLeast, "0.01")),
        )
        .levy(whole("c").when(when(Scope::Line, &["a"], Comparison::AtLeast, "0.01")))
        .levy(whole("d").when(when(Scope::Consignment, &["a"], Comparison::Over, "0.01")))
        .payable(PayableRounding::default().increment(5))
        .build()
        .unwrap();
    // exactly, `a` is 0.009 over the lines and 0.003 on each: rounded, a cent on the first
    let lines = ["1", "2", "3"]
        .map(|id| line(id, "0.03", &["a", "b", "c", "d"]).consignment("c"))
        .into();
    let result = assess(&rule, lines);
    let rest = |c: (&str, bool)| {
        [
            cell("b", "0.03", &[(true, "1/100")]),
            cell("c", c.0, &[(c.1, if c.1 { "1/100" } else { "0" })]),
            cell("d", "0.00", &[(false, "1/100")]),
        ]
    };
    for ((cells, a_amount), c) in found(&result).iter().zip(["0.01", "0.00", "0.00"]).zip([
        ("0.03", true),
        ("0.00", false),
        ("0.00", false),
    ]) {
        assert_eq!(cells[0], a(a_amount, &[]));
        assert_eq!(cells[1..], rest(c));
    }
    assert_eq!(
        totals(&result),
        [
            total("0.09", "9/1000", "0.01", "-1/1000"),
            total("0.09", "9/100", "0.09", "0"),
            total("0.03", "3/100", "0.03", "0"),
            total("0.00", "0", "0.00", "0"),
        ]
    );
    assert_eq!(result.payable().to_decimal(), "0.20");
    assert_eq!(result.adjustment().to_decimal(), "-0.02");
}

#[test]
fn all_four_comparisons_are_reported_in_the_order_written() {
    use Comparison::{AtLeast, Below, Over, UpTo};
    let written = [AtLeast, Over, UpTo, Below];
    let reversed = [Below, UpTo, Over, AtLeast];
    for (order, holds) in [
        (written, [true, false, true, false]),
        (reversed, [false, true, false, true]),
    ] {
        let levy = order.iter().fold(percent("a", "10"), |levy, &comparison| {
            levy.when(over_line(comparison, "1"))
        });
        let result = assess(&rule(vec![levy]), vec![line("1", "1", &["a"])]);
        assert_eq!(found(&result), [[a("0.00", &holds.map(|met| (met, "1")))]]);
    }
}

// --- an exact calculation of conditions ----------------------------------------------------------

const SCOPES: [Scope; 3] = [Scope::Line, Scope::Consignment, Scope::Document];
const COMPARISONS: [Comparison; 4] = [
    Comparison::AtLeast,
    Comparison::Over,
    Comparison::UpTo,
    Comparison::Below,
];
const LEVELS: [Level; 3] = [Level::Line, Level::Rate, Level::Document];
const IDS: [&str; 4] = ["a", "a ", "a\" 1", "0"];
/// Thresholds as written, in thousandths.
const THRESHOLDS: [(&str, i64); 8] = [
    ("0", 0),
    ("0.005", 5),
    ("0.01", 10),
    ("0.5", 500),
    ("1", 1000),
    ("15e-1", 1500),
    ("2.995", 2995),
    ("3.00", 3000),
];
/// Percentages as written, and their value.
const PERCENTS: [(&str, i64, i64); 4] =
    [("10", 1, 10), ("50", 1, 2), ("-20", -1, 5), ("0.5", 1, 200)];

#[derive(Debug)]
enum Charge {
    Percent(usize),
    /// So many cents per kg.
    PerKg(i64),
    /// The greater in magnitude, or the lesser, of a percentage and an amount per kg.
    Pick(bool, usize, i64),
}

struct Test {
    on: Scope,
    /// Positions among `price`, `discount` and then the levies.
    of: Vec<usize>,
    comparison: Comparison,
    threshold: usize,
}

pub(super) struct Taxed {
    charge: Charge,
    level: Level,
    base: Vec<usize>,
    when: Vec<Test>,
    /// The minimum and maximum per line, in steps.
    pub(super) limits: [Option<i64>; 2],
}

struct Good {
    /// `price` and `discount`, in cents.
    amounts: [i64; 2],
    kg: Option<i64>,
    consignment: Option<usize>,
    named: Vec<usize>,
}

pub(super) struct Mix {
    step: u64,
    mode: Rounding,
    pub(super) levies: Vec<Taxed>,
    lines: Vec<Good>,
}

impl Mix {
    /// The same case for the credit of every line.
    pub(super) fn mirror(&mut self) {
        for line in &mut self.lines {
            line.amounts = line.amounts.map(|amount| -amount);
            line.kg = line.kg.map(|kg| -kg);
        }
    }
}

fn name(part: usize) -> String {
    match part {
        0 => "price".into(),
        1 => "discount".into(),
        _ => format!("l{}", part - 2),
    }
}

/// Some of `names`, at least one.
fn some_of(draw: &mut Draw, names: &[usize]) -> Vec<usize> {
    let mut chosen: Vec<usize> = names.iter().copied().filter(|_| draw.flip()).collect();
    if chosen.is_empty() {
        chosen.push(draw.of(names));
    }
    chosen
}

pub(super) fn mix(draw: &mut Draw) -> Mix {
    // what a base or a condition may name: nothing rounded over the document
    let mut names = vec![0, 1];
    let levies = (0..1 + usize::try_from(draw.below(4)).unwrap())
        .map(|at| {
            let percent = usize::try_from(draw.below(4)).unwrap();
            let per = i64::try_from(draw.below(41)).unwrap() - 10;
            let charge = match draw.below(6) {
                0 => Charge::PerKg(per),
                1 => Charge::Pick(draw.flip(), percent, per),
                _ => Charge::Percent(percent),
            };
            let level = draw.of(&LEVELS);
            let base = some_of(draw, &names);
            let when = (0..draw.below(3))
                .map(|_| Test {
                    on: draw.of(&SCOPES),
                    of: some_of(draw, &names),
                    comparison: draw.of(&COMPARISONS),
                    threshold: usize::try_from(draw.below(8)).unwrap(),
                })
                .collect();
            if level != Level::Document {
                names.push(2 + at);
            }
            Taxed {
                charge,
                level,
                base,
                when,
                limits: [None; 2],
            }
        })
        .collect::<Vec<_>>();
    let sign = if draw.flip() { 1 } else { -1 };
    let lines = (0..1 + draw.below(5))
        .map(|_| Good {
            amounts: [
                sign * i64::try_from(draw.below(301)).unwrap(),
                -sign * i64::try_from(draw.below(121)).unwrap(),
            ],
            kg: (draw.below(12) > 0).then(|| sign * i64::try_from(draw.below(20)).unwrap()),
            consignment: (draw.below(12) > 0).then(|| usize::try_from(draw.below(4)).unwrap()),
            named: (0..levies.len()).filter(|_| draw.below(4) > 0).collect(),
        })
        .collect();
    let step = draw.of(&[1, 1, 5]);
    // every step is whole, so `unnecessary` asks little enough to be met now and then
    let mode = draw.of(&[
        Rounding::HalfExpand,
        Rounding::HalfEven,
        Rounding::HalfTrunc,
        Rounding::Expand,
        Rounding::Trunc,
        Rounding::Unnecessary,
    ]);
    Mix {
        step,
        mode,
        levies,
        lines,
    }
}

fn cents(value: i64) -> String {
    let sign = if value < 0 { "-" } else { "" };
    let value = value.unsigned_abs();
    format!("{sign}{}.{:02}", value / 100, value % 100)
}

impl Mix {
    fn rule(&self) -> LevyRule {
        let per = |amount: i64| LevyRate::per_unit(&cents(amount), "kg", None).unwrap();
        let percent = |at: usize| LevyRate::percent(PERCENTS[at].0).unwrap();
        let mut rule = builder().amounts(["price", "discount"]);
        for (at, levy) in self.levies.iter().enumerate() {
            let rate = match levy.charge {
                Charge::Percent(of) => percent(of),
                Charge::PerKg(amount) => per(amount),
                Charge::Pick(true, of, amount) => {
                    LevyRate::greatest(vec![percent(of), per(amount)]).unwrap()
                }
                Charge::Pick(false, of, amount) => {
                    LevyRate::least(vec![percent(of), per(amount)]).unwrap()
                }
            };
            let rounding = LevyRounding::new(levy.level)
                .mode(self.mode)
                .increment(self.step);
            let mut made = Levy::new(name(2 + at), rate)
                .base(levy.base.iter().map(|&part| name(part)))
                .rounding(rounding);
            for test in &levy.when {
                let of: Vec<String> = test.of.iter().map(|&part| name(part)).collect();
                let amount = THRESHOLDS[test.threshold].0;
                made =
                    made.when(Condition::new(test.on, of, test.comparison, amount, eur()).unwrap());
            }
            let step = i64::try_from(self.step).unwrap();
            let [min, max] = levy.limits.map(|limit| {
                limit.map(|steps| Bound::new(Scope::Line, &cents(steps * step), None).unwrap())
            });
            if let Some(min) = min {
                made = made.min(min);
            }
            if let Some(max) = max {
                made = made.max(max);
            }
            rule = rule.levy(made);
        }
        // the amounts are multiples of the finest step
        rule.build().unwrap()
    }

    fn document(&self) -> LevyDocument {
        let step = i64::try_from(self.step).unwrap();
        let lines = self.lines.iter().enumerate().map(|(at, good)| {
            let mut line = LevyLine::new(at.to_string())
                .amount("price", money(&cents(good.amounts[0] * step)))
                .amount("discount", money(&cents(good.amounts[1] * step)));
            if let Some(kg) = good.kg {
                line = line.quantity("kg", kg.to_string());
            }
            if let Some(id) = good.consignment {
                line = line.consignment(IDS[id]);
            }
            good.named
                .iter()
                .fold(line, |line, &levy| line.levy(name(2 + levy)))
        });
        LevyDocument::new(lines.collect())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Halt {
    Missing(usize),
    NoConsignment(usize),
    Signs(usize),
    Mixed(usize),
    Rounding,
}

#[derive(Clone)]
struct Modelled {
    base: i64,
    exact: Frac,
    amount: BigInt,
    picks: Vec<usize>,
    /// For each condition, whether it held and the sum in cents.
    when: Vec<(bool, i64)>,
    bound: Option<BoundSide>,
}

fn frac(top: i64, bottom: i64) -> Frac {
    Frac(top.into(), bottom.into())
}

/// Every figure, by line and levy.
fn model(case: &Mix) -> Result<Vec<Vec<Option<Modelled>>>, Halt> {
    let step = i64::try_from(case.step).unwrap();
    let weighs = |levy: usize| !matches!(case.levies[levy].charge, Charge::Percent(_));
    for (at, line) in case.lines.iter().enumerate() {
        for &levy in &line.named {
            if weighs(levy) && line.kg.is_none() {
                return Err(Halt::Missing(at));
            }
            let grouped = |test: &Test| test.on == Scope::Consignment;
            if line.consignment.is_none() && case.levies[levy].when.iter().any(grouped) {
                return Err(Halt::NoConsignment(at));
            }
        }
    }
    for (at, line) in case.lines.iter().enumerate() {
        let total = (line.amounts[0] + line.amounts[1]).signum();
        if line.named.iter().any(|&levy| weighs(levy)) && line.kg.unwrap_or(0).signum() * total < 0
        {
            return Err(Halt::Signs(at));
        }
    }

    let mut cells: Vec<Vec<Option<Modelled>>> =
        vec![vec![None; case.levies.len()]; case.lines.len()];
    let value = |cells: &[Vec<Option<Modelled>>], at: usize, part: usize| -> i64 {
        if part < 2 {
            case.lines[at].amounts[part] * step
        } else {
            cells[at][part - 2]
                .as_ref()
                .map_or(0, |cell| i64::try_from(cell.amount.clone()).unwrap())
        }
    };
    let figure = |cells: &mut Vec<Vec<Option<Modelled>>>, at: usize, levy: usize| {
        let taxed = &case.levies[levy];
        let base: i64 = taxed.base.iter().map(|&part| value(cells, at, part)).sum();
        let when: Vec<(bool, i64)> = taxed
            .when
            .iter()
            .map(|test| {
                let compared: i64 = (0..case.lines.len())
                    .filter(|&other| match test.on {
                        Scope::Line => other == at,
                        Scope::Consignment => {
                            case.lines[other].consignment == case.lines[at].consignment
                        }
                        Scope::Document => true,
                    })
                    .flat_map(|other| test.of.iter().map(move |&part| (other, part)))
                    .map(|(other, part)| value(cells, other, part))
                    .sum();
                // cents to thousandths
                let (size, limit) = (compared.abs() * 10, THRESHOLDS[test.threshold].1);
                let met = match test.comparison {
                    Comparison::AtLeast => size >= limit,
                    Comparison::Over => size > limit,
                    Comparison::UpTo => size <= limit,
                    Comparison::Below => size < limit,
                };
                (met, compared)
            })
            .collect();
        let mut picks = Vec::new();
        let exact = if when.iter().all(|&(met, _)| met) {
            let share = |of: usize| frac(base * PERCENTS[of].1, PERCENTS[of].2);
            let per = |amount: i64| frac(amount * case.lines[at].kg.unwrap(), 1);
            match taxed.charge {
                Charge::Percent(of) => share(of),
                Charge::PerKg(amount) => per(amount),
                Charge::Pick(most, of, amount) => {
                    let (first, second) = (share(of), per(amount));
                    let sign = |value: &Frac| value.0.cmp(&0.into());
                    if sign(&first) as i8 * sign(&second) as i8 == -1 {
                        return Err(Halt::Mixed(at));
                    }
                    let size =
                        |value: &Frac, by: &BigInt| BigInt::from(value.0.magnitude().clone()) * by;
                    let (one, two) = (size(&first, &second.1), size(&second, &first.1));
                    let later = if most { two > one } else { two < one };
                    picks.push(usize::from(later));
                    if later { second } else { first }
                }
            }
        } else {
            frac(0, 1)
        };
        // past a bound strictly, and nothing is no amount to raise
        let mut exact = exact;
        let mut bound = None;
        let past = |steps: i64, side: core::cmp::Ordering| {
            let size = BigInt::from(exact.0.magnitude().clone());
            size.cmp(&(&exact.1 * steps * step)) == side
        };
        if exact.0 != 0.into() {
            let sign = if exact.0 < 0.into() { -1 } else { 1 };
            let [min, max] = taxed.limits;
            if let Some(min) = min.filter(|&min| past(min, core::cmp::Ordering::Less)) {
                (exact, bound) = (frac(sign * min * step, 1), Some(BoundSide::Min));
            } else if let Some(max) = max.filter(|&max| past(max, core::cmp::Ordering::Greater)) {
                (exact, bound) = (frac(sign * max * step, 1), Some(BoundSide::Max));
            }
        }
        cells[at][levy] = Some(Modelled {
            base,
            exact,
            bound,
            amount: 0.into(),
            picks,
            when,
        });
        Ok(())
    };
    let round_all = |cells: &mut Vec<Vec<Option<Modelled>>>, group: &[(usize, usize)]| {
        let steps = |value: &Frac| Frac(value.0.clone(), &value.1 * step);
        let exact: Vec<Frac> = group
            .iter()
            .map(|&(at, levy)| cells[at][levy].as_ref().unwrap().exact.clone())
            .collect();
        let sum = exact
            .iter()
            .fold(frac(0, 1), |sum, part| sum.add(part).reduced());
        let mut missing = round(&steps(&sum), case.mode).ok_or(Halt::Rounding)?;
        let mut own = Vec::new();
        for value in &exact {
            own.push(round(&steps(value), Rounding::HalfExpand).unwrap());
            missing -= own.last().unwrap();
        }
        let sign: i64 = if missing < 0.into() { -1 } else { 1 };
        // a step each to the largest errors, the first of equals first
        while missing != 0.into() {
            let mut best: Option<(usize, Frac)> = None;
            for (at, value) in exact.iter().enumerate() {
                let rounded = round(&steps(value), Rounding::HalfExpand).unwrap();
                if own[at] != rounded {
                    continue;
                }
                let error = steps(value).add(&Frac(-rounded, 1.into()));
                let error = Frac(error.0 * sign, error.1);
                if best
                    .as_ref()
                    .is_none_or(|(_, found)| &error.0 * &found.1 > &found.0 * &error.1)
                {
                    best = Some((at, error));
                }
            }
            own[best.expect("a cell for the step").0] += sign;
            missing -= sign;
        }
        for (&(at, levy), units) in group.iter().zip(own) {
            cells[at][levy].as_mut().unwrap().amount = units * step;
        }
        Ok(())
    };
    let naming = |levy: usize| {
        (0..case.lines.len())
            .filter(move |&at| case.lines[at].named.contains(&levy))
            .map(move |at| (at, levy))
    };
    let document = |levy: &usize| case.levies[*levy].level == Level::Document;
    for levy in (0..case.levies.len()).filter(|levy| !document(levy)) {
        for (at, levy) in naming(levy) {
            figure(&mut cells, at, levy)?;
        }
        if case.levies[levy].level == Level::Line {
            for cell in naming(levy) {
                round_all(&mut cells, &[cell])?;
            }
        } else {
            round_all(&mut cells, &naming(levy).collect::<Vec<_>>())?;
        }
    }
    let mut together: Vec<(usize, usize)> = (0..case.levies.len())
        .filter(document)
        .flat_map(naming)
        .collect();
    for &(at, levy) in &together {
        figure(&mut cells, at, levy)?;
    }
    together.sort_unstable();
    round_all(&mut cells, &together)?;
    Ok(cells)
}

/// The assessment of `case` held against the model. Also how many cells didn't apply and did, and
/// how many were at their minimum and maximum.
pub(super) fn check(case: &Mix, at: usize) -> Result<[u32; 4], Halt> {
    let wanted = model(case);
    let found = match case.rule().assess(&case.document()) {
        Ok(found) => Ok(found),
        Err(AssessError::Document { fault, line, .. }) => Err(match fault {
            DocumentFault::MissingQuantity => Halt::Missing(line),
            DocumentFault::MissingConsignment => Halt::NoConsignment(line),
            DocumentFault::OppositeSigns => Halt::Signs(line),
            DocumentFault::MixedSigns => Halt::Mixed(line),
            other => panic!("case {at}: {other:?}"),
        }),
        Err(AssessError::Calculation { error, .. }) => {
            assert_eq!(error, crate::Error::Rounding, "case {at}");
            Err(Halt::Rounding)
        }
        Err(other) => panic!("case {at}: {other:?}"),
    };
    let (cells, found) = match (wanted, found) {
        (Ok(wanted), Ok(found)) => (wanted, found),
        (wanted, found) => {
            let (wanted, found) = (wanted.err(), found.err());
            assert_eq!(found, wanted, "case {at}");
            return Err(found.expect("refused"));
        }
    };
    let money = |value: &AnyMoney| units(&value.units().to_big(), value.scale());
    let exact = |value: &crate::exact::AnyExactMoney| {
        let value = value.value();
        Frac(value.numer().to_big(), value.denom().to_big())
    };
    let is = |found: Frac, wanted: Frac, what: &str| {
        assert!(
            found.same(&wanted),
            "case {at} {what}: {found:?} {wanted:?}"
        );
    };
    let major = |value: &Frac| Frac(value.0.clone(), &value.1 * 100);
    // cells with conditions that didn't apply and did, and cells at their minimum and maximum
    let mut decided = [0; 4];
    // each levy's taxed base, exact value and amount
    let mut totals = vec![None; case.levies.len()];
    for (assessed, row) in found.lines().iter().zip(&cells) {
        let mut rest = assessed.levies().iter();
        for (levy, wanted) in row.iter().enumerate() {
            let Some(wanted) = wanted else { continue };
            let cell = rest.next().expect("a cell");
            let met = wanted.when.iter().all(|&(met, _)| met);
            if !wanted.when.is_empty() {
                decided[usize::from(met)] += 1;
            }
            assert_eq!(cell.id(), name(2 + levy), "case {at}");
            assert_eq!(cell.when().len(), wanted.when.len(), "case {at}");
            for (test, &(held, compared)) in cell.when().iter().zip(&wanted.when) {
                assert_eq!(*test.met(), held, "case {at}");
                is(exact(test.compared()), frac(compared, 100), "compared");
            }
            assert_eq!(cell.picks(), wanted.picks, "case {at}");
            assert_eq!(*cell.bound(), wanted.bound, "case {at}");
            if let Some(side) = wanted.bound {
                decided[2 + usize::from(side == BoundSide::Max)] += 1;
            }
            let weighs = met && !matches!(case.levies[levy].charge, Charge::Percent(_));
            assert_eq!(cell.quantities().len(), usize::from(weighs), "case {at}");
            is(money(cell.base()), frac(wanted.base, 100), "base");
            is(exact(cell.exact()), major(&wanted.exact), "exact");
            let amount = Frac(wanted.amount.clone(), 1.into());
            is(money(cell.amount()), major(&amount), "amount");
            let total = totals[levy].get_or_insert_with(|| (0, frac(0, 1), BigInt::from(0)));
            total.0 += if met { wanted.base } else { 0 };
            total.1 = total.1.add(&wanted.exact).reduced();
            total.2 += &wanted.amount;
        }
        assert!(rest.next().is_none(), "case {at}");
    }
    let mut rest = found.totals().iter();
    for (base, value, amount) in totals.into_iter().flatten() {
        let total = rest.next().expect("a total");
        is(money(total.base()), frac(base, 100), "total base");
        is(exact(total.exact()), major(&value), "total exact");
        is(
            money(total.amount()),
            major(&Frac(amount, 1.into())),
            "total amount",
        );
    }
    assert!(rest.next().is_none(), "case {at}");
    Ok(decided)
}

#[test]
fn drawn_conditions_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x7768_656e);
    // accepted, then each refusal
    let mut tally = [0; 6];
    let mut decided = [0; 2];
    for at in 0..8000 {
        let mut case = mix(&mut draw);
        let outcome = check(&case, at).map(|cells| {
            assert_eq!(cells[2..], [0, 0]);
            decided = [decided[0] + cells[0], decided[1] + cells[1]];
        });
        tally[match outcome {
            Ok(()) => 0,
            Err(Halt::Missing(_)) => 1,
            Err(Halt::NoConsignment(_)) => 2,
            Err(Halt::Signs(_)) => 3,
            Err(Halt::Mixed(_)) => 4,
            Err(Halt::Rounding) => 5,
        }] += 1;
        case.mirror();
        assert_eq!(check(&case, at).map(drop), outcome, "case {at}: mirrored");
    }
    assert_eq!(tally, [4433, 787, 781, 1214, 304, 481]);
    assert_eq!(decided, [8365, 4545]);
}
