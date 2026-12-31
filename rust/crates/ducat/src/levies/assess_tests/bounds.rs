//! Bounds per line: cases of their own, and the exact calculation of conditions with bounds.

use super::conditions::{Halt, check, mix};
use super::*;

fn bound(amount: &str) -> Bound {
    Bound::new(Scope::Line, amount, None).unwrap()
}

fn ratio(text: &str) -> Ratio {
    text.parse().unwrap()
}

/// `a` at 10% between `min` and `max`.
fn tenth() -> Levy {
    percent("a", "10")
}

fn one(levy: Levy) -> LevyRule {
    builder().levy(levy).build().unwrap()
}

/// A line naming `a` for each price.
fn prices(prices: &[&str]) -> Vec<LevyLine> {
    each(prices, &["a"])
}

/// A cell's amount, exact value, residual and bound hit.
type Cell = (String, Ratio, Ratio, Option<BoundSide>);

/// The cells of the levy at `levy` on every line.
fn column(assessment: &Assessment, levy: usize) -> Vec<Cell> {
    assessment
        .lines()
        .iter()
        .map(|line| {
            let cell = &line.levies()[levy];
            (
                cell.amount().to_decimal(),
                cell.exact().value().clone(),
                cell.residual().value().clone(),
                *cell.bound(),
            )
        })
        .collect()
}

fn at(amount: &str, exact: &str, residual: &str, bound: Option<BoundSide>) -> Cell {
    (amount.into(), ratio(exact), ratio(residual), bound)
}

const MIN: Option<BoundSide> = Some(BoundSide::Min);
const MAX: Option<BoundSide> = Some(BoundSide::Max);

#[test]
fn only_strictly_past_a_bound_is_a_hit_and_a_credit_mirrors() {
    // the rule's currency, left out or written
    for own in [None, Some(eur())] {
        let bound = |amount| Bound::new(Scope::Line, amount, own).unwrap();
        let rule = one(tenth().min(bound("1")).max(bound("5.00")));
        for sign in ["", "-"] {
            let sold =
                ["5.00", "10.00", "30.00", "50.00", "60.00"].map(|price| format!("{sign}{price}"));
            let sold: Vec<&str> = sold.iter().map(String::as_str).collect();
            let result = assess(&rule, prices(&sold));
            let signed = |amount: &str, exact: &str, bound| {
                let exact = format!("{sign}{exact}");
                at(&format!("{sign}{amount}"), &exact, "0", bound)
            };
            assert_eq!(
                column(&result, 0),
                [
                    signed("1.00", "1", MIN),
                    signed("1.00", "1", None),
                    signed("3.00", "3", None),
                    signed("5.00", "5", None),
                    signed("5.00", "5", MAX),
                ]
            );
            let total = &result.totals()[0];
            assert_eq!(
                *total.exact().value(),
                ratio(&format!("{sign}15")),
                "{own:?}"
            );
            assert_eq!(total.base().to_decimal(), format!("{sign}155.00"));
        }
    }
}

#[test]
fn a_bound_is_compared_with_the_value_before_it_is_rounded() {
    // 5.004 and 0.996 both round to their bound
    let rule = one(tenth().min(bound("1")).max(bound("5")));
    let result = assess(&rule, prices(&["50.04", "9.96"]));
    assert_eq!(
        column(&result, 0),
        [at("5.00", "5", "0", MAX), at("1.00", "1", "0", MIN)]
    );
}

#[test]
fn nothing_is_not_raised_and_a_maximum_of_zero_takes_either_sign() {
    let raised = one(tenth().min(bound("1")));
    assert_eq!(
        column(&assess(&raised, prices(&["0"])), 0),
        [at("0.00", "0", "0", None)]
    );
    let none = one(tenth().max(bound("0")));
    assert_eq!(
        column(&assess(&none, prices(&["10", "-10", "0"])), 0),
        [
            at("0.00", "0", "0", MAX),
            at("0.00", "0", "0", MAX),
            at("0.00", "0", "0", None),
        ]
    );
    // both at once: every value but nothing comes to them
    let flat = one(tenth().min(bound("2")).max(bound("2")));
    assert_eq!(
        column(&assess(&flat, prices(&["10", "30", "20", "-10"])), 0),
        [
            at("2.00", "2", "0", MIN),
            at("2.00", "2", "0", MAX),
            at("2.00", "2", "0", None),
            at("-2.00", "-2", "0", MIN),
        ]
    );
}

#[test]
fn a_bound_is_on_the_levy_s_own_step() {
    let coarse = |increment| {
        LevyRounding::new(Level::Line)
            .mode(Rounding::Trunc)
            .increment(increment)
    };
    // the levy's step of 10 is coarser than the rule's of 5, which `b` keeps
    let rule = LevyRule::builder(eur(), Prices::Exclusive, coarse(5))
        .levy(tenth().rounding(coarse(10)).min(bound("0.10")))
        .levy(percent("b", "10").base(["price"]).min(bound("0.05")))
        .build()
        .unwrap();
    let result = assess(&rule, vec![line("1", "0.05", &["a", "b"])]);
    assert_eq!(column(&result, 0), [at("0.10", "0.1", "0", MIN)]);
    assert_eq!(column(&result, 1), [at("0.05", "0.05", "0", MIN)]);
}

#[test]
fn a_clamped_value_is_on_the_step_so_unnecessary_accepts_it() {
    let strict = LevyRounding::new(Level::Line).mode(Rounding::Unnecessary);
    let rule = one(tenth().rounding(strict).min(bound("0.05")).max(bound("1")));
    // 0.025 and 1.005 are both between cents
    let result = assess(&rule, prices(&["0.25", "10.05"]));
    assert_eq!(
        column(&result, 0),
        [at("0.05", "0.05", "0", MIN), at("1.00", "1", "0", MAX)]
    );
    // 0.055 is between the bounds, so it stays between cents
    assert_eq!(
        rule.assess(&LevyDocument::new(prices(&["0.55"])))
            .unwrap_err(),
        AssessError::Calculation {
            error: crate::Error::Rounding,
            line: Some(0),
            levy: Some(0),
        }
    );
}

#[test]
fn a_group_is_rounded_over_its_clamped_values() {
    for level in [Level::Rate, Level::Document] {
        let rule = one(tenth().rounding(LevyRounding::new(level)).max(bound("1")));
        // 0.012 and a clamped 1: one cent is left for the first of the equal errors
        let result = assess(&rule, prices(&["0.04", "0.04", "0.04", "100"]));
        assert_eq!(
            column(&result, 0),
            [
                at("0.01", "0.004", "-0.006", None),
                at("0.00", "0.004", "0.004", None),
                at("0.00", "0.004", "0.004", None),
                at("1.00", "1", "0", MAX),
            ],
            "{level:?}"
        );
        let total = &result.totals()[0];
        assert_eq!(*total.exact().value(), ratio("1.012"));
        assert_eq!(total.amount().to_decimal(), "1.01");
        assert_eq!(*total.residual().value(), ratio("0.002"));
    }
}

#[test]
fn lines_of_both_signs_in_one_group_are_clamped_each_by_itself() {
    let rounding = LevyRounding::new(Level::Rate);
    let rule = one(tenth().rounding(rounding).min(bound("1")));
    let result = assess(&rule, prices(&["100", "-0.01"]));
    assert_eq!(
        column(&result, 0),
        [at("10.00", "10", "0", None), at("-1.00", "-1", "0", MIN)]
    );
    assert_eq!(result.totals()[0].amount().to_decimal(), "9.00");
}

#[test]
fn a_cell_that_does_not_apply_is_not_raised_to_a_minimum() {
    let over = Condition::new(Scope::Line, ["price"], Comparison::Over, "100", eur()).unwrap();
    let rule = one(tenth().when(over).min(bound("1")));
    let result = assess(&rule, prices(&["5", "200"]));
    assert_eq!(
        column(&result, 0),
        [at("0.00", "0", "0", None), at("20.00", "20", "0", None)]
    );
    assert_eq!(result.totals()[0].base().to_decimal(), "200.00");
}

#[test]
fn a_hit_is_decided_beside_the_conditions_and_the_picks() {
    let rate = LevyRate::greatest(vec![
        LevyRate::percent("10").unwrap(),
        LevyRate::per_unit("2", "kg", None).unwrap(),
    ])
    .unwrap();
    let over = Condition::new(Scope::Line, ["price"], Comparison::Over, "1", eur()).unwrap();
    let rule = one(Levy::new("a", rate).when(over).max(bound("5")));
    let lines = vec![line("1", "10", &["a"]).quantity("kg", "3")];
    let result = assess(&rule, lines);
    let cell = &result.lines()[0].levies()[0];
    assert_eq!(column(&result, 0), [at("5.00", "5", "0", MAX)]);
    assert!(*cell.when()[0].met());
    assert_eq!(cell.picks(), [1]);
    assert_eq!(cell.quantities(), [("kg".into(), "3".into())]);
    let decided = &written(&result)["lines"][0]["levies"][0]["decided"];
    assert_eq!(decided["bound"], "max");
    assert_eq!(decided["picks"], json!([1]));
    assert_eq!(decided["when"][0]["met"], true);
}

#[test]
fn a_later_levy_reads_the_clamped_amount_in_its_base_and_conditions() {
    let reaches = |on| Condition::new(on, ["a"], Comparison::AtLeast, "1", eur()).unwrap();
    let rule = builder()
        .levy(tenth().min(bound("1")))
        .levy(percent("b", "100").base(["a"]))
        .levy(
            percent("c", "100")
                .base(["price"])
                .when(reaches(Scope::Line)),
        )
        .levy(
            percent("d", "100")
                .base(["price"])
                .rounding(LevyRounding::new(Level::Document))
                .when(reaches(Scope::Document)),
        )
        .build()
        .unwrap();
    // 0.50 before the minimum: `b` would be 0.50, and `c` and `d` wouldn't apply
    let result = assess(&rule, vec![line("1", "5", &["a", "b", "c", "d"])]);
    assert_eq!(
        amounts(&result),
        [
            ("a", "1.00".into()),
            ("b", "1.00".into()),
            ("c", "5.00".into()),
            ("d", "5.00".into()),
        ]
    );
}

/// The exact calculation of conditions, with bounds drawn apart so that its cases are unchanged.
#[test]
fn drawn_bounds_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x7768_656e);
    let mut limits = Draw(0x626f_756e);
    // accepted and refused, then the cells without and with their conditions met, at their
    // minimum and at their maximum
    let mut tally = [0; 2];
    let mut decided = [0; 4];
    for at in 0..8000 {
        let mut case = mix(&mut draw);
        for levy in &mut case.levies {
            let [low, high] = [0; 2].map(|_| i64::try_from(limits.below(40)).unwrap());
            let (low, high) = (low.min(high), low.max(high));
            levy.limits = match limits.below(4) {
                0 => [None, None],
                1 => [Some(low), None],
                2 => [None, Some(high)],
                _ => [Some(low), Some(high)],
            };
        }
        let outcome: Result<(), Halt> = check(&case, at).map(|cells| {
            for (sum, own) in decided.iter_mut().zip(cells) {
                *sum += own;
            }
        });
        tally[usize::from(outcome.is_err())] += 1;
        case.mirror();
        assert_eq!(check(&case, at).map(drop), outcome, "case {at}: mirrored");
    }
    assert_eq!(tally, [4556, 3444]);
    assert_eq!(decided, [8546, 4666, 2499, 2070]);
}
