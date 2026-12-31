//! Amounts per unit and compound rates: cases of their own, and an exact calculation written
//! apart from the assessment.

use super::*;

fn pc(percent: &str) -> LevyRate {
    LevyRate::percent(percent).unwrap()
}

fn per(amount: &str, unit: &str) -> LevyRate {
    LevyRate::per_unit(amount, unit, None).unwrap()
}

fn sum(rates: Vec<LevyRate>) -> LevyRate {
    LevyRate::sum(rates).unwrap()
}

fn greatest(rates: Vec<LevyRate>) -> LevyRate {
    LevyRate::greatest(rates).unwrap()
}

fn least(rates: Vec<LevyRate>) -> LevyRate {
    LevyRate::least(rates).unwrap()
}

fn one(rate: LevyRate) -> LevyRule {
    builder().levy(Levy::new("a", rate)).build().unwrap()
}

fn weighed(price: &str, quantities: &[(&str, &str)]) -> LevyLine {
    quantities
        .iter()
        .fold(line("1", price, &["a"]), |line, &(unit, quantity)| {
            line.quantity(unit, quantity)
        })
}

fn cell(assessment: &Assessment) -> (String, Ratio, Vec<usize>, Vec<(String, String)>) {
    let cell = &assessment.lines()[0].levies()[0];
    (
        cell.amount().to_decimal(),
        cell.exact().value().clone(),
        cell.picks().to_vec(),
        cell.quantities().to_vec(),
    )
}

fn pairs(of: &[(&str, &str)]) -> Vec<(String, String)> {
    of.iter()
        .map(|&(unit, quantity)| (unit.into(), quantity.into()))
        .collect()
}

#[track_caller]
fn refused(rule: &LevyRule, lines: Vec<LevyLine>, fault: DocumentFault, at: usize, levy: usize) {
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
fn an_amount_per_unit_is_exact_until_the_levy_is_rounded() {
    // an explicit currency that is the rule's is no conversion
    let own = LevyRate::per_unit("0.00333", "l", Some(eur())).unwrap();
    let rule = one(sum(vec![own.clone(), per("0.0050e0", "kg")]));
    let line = weighed("10", &[("kg", "+1.2500"), ("l", "150e-2"), ("m", "7")]);
    let result = assess(&rule, vec![line]);
    // 0.00333 × 1.5 + 0.005 × 1.25 = 0.011245: a cent, where each part alone rounds to none or
    // one
    assert_eq!(
        cell(&result),
        (
            "0.01".into(),
            ratio("2249/200000"),
            vec![],
            pairs(&[("l", "1.5"), ("kg", "1.25")]),
        )
    );
    // the rate is the one written
    assert_eq!(
        *result.lines()[0].levies()[0].rate(),
        sum(vec![own, per("0.0050e0", "kg")])
    );
    assert_eq!(
        *result.totals()[0].rate(),
        *result.lines()[0].levies()[0].rate()
    );
    assert_eq!(
        written(&result)["lines"][0]["levies"][0]["rate"],
        json!({ "sum": [
            { "perUnit": { "amount": "0.00333", "unit": "l", "currency": "EUR" } },
            { "perUnit": { "amount": "0.0050e0", "unit": "kg" } },
        ] })
    );
}

#[test]
fn a_quantity_is_written_as_a_plain_decimal_whatever_its_size_or_sign() {
    let rule = one(per("1", "kg"));
    for (given, plain) in [
        ("0", "0"),
        ("-0", "0"),
        ("0.000e-5", "0"),
        ("10e-1", "1"),
        ("1.20e1", "12"),
        ("-0.050", "-0.05"),
        ("2.5E3", "2500"),
        (
            "123456789012345678901234567890.000000000000000000000001",
            "123456789012345678901234567890.000000000000000000000001",
        ),
    ] {
        let price = if given.starts_with('-') && plain != "0" {
            "-1"
        } else {
            "1"
        };
        let result = assess(&rule, vec![weighed(price, &[("kg", given)])]);
        assert_eq!(cell(&result).3, pairs(&[("kg", plain)]), "{given}");
        assert_eq!(cell(&result).1, ratio(plain), "{given}");
    }
}

#[test]
fn a_selected_levy_needs_every_unit_it_names_and_an_unselected_one_none() {
    let rule = builder()
        .levy(percent("first", "1"))
        .levy(Levy::new(
            "a",
            greatest(vec![pc("100"), per("0", "kg"), per("1", "l")]),
        ))
        .build()
        .unwrap();
    // neither unit is in the branch that wins
    for quantities in [
        &[("kg", "1")][..],
        &[("l", "1")],
        &[("kg", "1"), ("L", "1")],
    ] {
        let line = quantities.iter().fold(
            line("1", "5", &["first", "a"]),
            |line, &(unit, quantity)| line.quantity(unit, quantity),
        );
        refused(&rule, vec![line], DocumentFault::MissingQuantity, 0, 1);
    }
    let unselected = assess(&rule, vec![line("1", "5", &["first"])]);
    assert_eq!(cell(&unselected).3, []);
    // what isn't asked for is still read
    let bad = line("1", "5", &["first"]).quantity("m", "1/2");
    assert_eq!(
        rule.assess(&LevyDocument::new(vec![bad])).unwrap_err(),
        AssessError::Document {
            fault: DocumentFault::Quantity,
            line: 0,
            levy: None,
        }
    );
    // and a levy named before one that is unknown is judged first
    let early = line("1", "5", &["a", "z"]);
    refused(&rule, vec![early], DocumentFault::MissingQuantity, 0, 0);
}

#[test]
fn a_quantity_asked_for_has_the_sign_of_the_line_s_amounts_together() {
    let rule = builder()
        .amounts(["price", "discount"])
        .levy(percent("first", "1"))
        .levy(Levy::new("a", least(vec![pc("100"), per("1", "kg")])).base(["discount"]))
        .build()
        .unwrap();
    let with = |price, discount, quantity| {
        LevyLine::new("1")
            .amount("price", money(price))
            .amount("discount", money(discount))
            .levy("first")
            .levy("a")
            .quantity("kg", quantity)
    };
    // the total decides, not the levy's base or the first amount
    for (price, discount, quantity) in [
        ("10", "-12", "-1"),
        ("-10", "12", "1"),
        ("10", "-10", "-1"),
        ("10", "-10", "1"),
        ("10", "-1", "0"),
    ] {
        let line = with(price, discount, quantity);
        let outcome = rule.assess(&LevyDocument::new(vec![line]));
        // the base and the quantity may still differ in sign inside the least
        assert!(!matches!(
            outcome,
            Err(AssessError::Document {
                fault: DocumentFault::OppositeSigns,
                ..
            })
        ));
    }
    for (price, discount, quantity) in [("10", "-12", "1"), ("-10", "12", "-1"), ("10", "-1", "-1")]
    {
        let line = with(price, discount, quantity);
        refused(&rule, vec![line], DocumentFault::OppositeSigns, 0, 1);
    }
    // every line's signs are judged before any levy is worked out
    let mixed = with("10", "-1", "1");
    let opposite = LevyLine::new("2")
        .amount("price", money("1"))
        .amount("discount", money("0"))
        .levy("a")
        .quantity("kg", "-1");
    refused(
        &rule,
        vec![mixed, opposite],
        DocumentFault::OppositeSigns,
        1,
        0,
    );
}

#[test]
fn the_greatest_and_least_compare_magnitudes_and_list_every_choice() {
    let tree = greatest(vec![
        least(vec![per("3", "kg"), per("3", "l"), per("2", "kg")]),
        least(vec![
            per("9", "kg"),
            greatest(vec![per("9", "kg"), per("10", "kg")]),
        ]),
        sum(vec![
            greatest(vec![per("1", "kg"), per("2", "l")]),
            per("7", "kg"),
        ]),
    ]);
    let rule = one(tree);
    for sign in ["", "-"] {
        let q = format!("{sign}1");
        let price = format!("{sign}100");
        let result = assess(&rule, vec![weighed(&price, &[("kg", &q), ("l", &q)])]);
        // outer first, and those inside a part that loses
        assert_eq!(cell(&result).2, [1, 2, 0, 1, 1]);
        assert_eq!(cell(&result).1, ratio(&format!("{sign}9")));
    }
    // a tie takes the first, at any magnitude
    let tied = one(sum(vec![
        greatest(vec![per("1", "kg"), per("1", "l")]),
        least(vec![per("2", "l"), per("1", "kg"), per("1", "l")]),
    ]));
    let result = assess(&tied, vec![weighed("-1", &[("kg", "-1"), ("l", "-1")])]);
    assert_eq!(cell(&result).2, [0, 1]);
}

#[test]
fn a_greatest_or_least_of_both_signs_is_refused_and_zero_has_neither() {
    let line = || weighed("1", &[("kg", "1")]);
    for list in [greatest as fn(Vec<LevyRate>) -> LevyRate, least] {
        for parts in [
            vec![per("1", "kg"), per("-1", "kg")],
            vec![pc("5"), per("0", "kg"), pc("-5")],
        ] {
            // alone, and in a part that would lose
            for rate in [
                list(parts.clone()),
                greatest(vec![pc("500"), list(parts.clone())]),
            ] {
                refused(&one(rate), vec![line()], DocumentFault::MixedSigns, 0, 0);
            }
        }
        // a sum of both signs isn't a choice between them
        let summed = list(vec![
            sum(vec![per("2", "kg"), per("-1", "kg")]),
            per("0", "kg"),
        ]);
        assess(&one(summed), vec![line()]);
    }
    let zero = one(least(vec![per("-1", "kg"), per("0", "kg"), pc("-50")]));
    let result = assess(&zero, vec![line()]);
    assert_eq!(cell(&result).2, [1]);
    assert_eq!(cell(&result).0, "0.00");
    let negative = one(greatest(vec![
        per("-1", "kg"),
        per("-3", "kg"),
        per("0", "kg"),
    ]));
    assert_eq!(cell(&assess(&negative, vec![line()])).2, [1]);
}

#[test]
fn inclusive_amounts_per_unit_are_taken_from_the_price_before_the_net() {
    let rule = inclusive(
        Level::Line,
        Rounding::HalfExpand,
        vec![
            Levy::new("duty", per("0.50", "kg")),
            Levy::new("fee", sum(vec![pc("10"), per("0.001", "l")])).base(["price", "duty"]),
            percent("vat", "20").base(["price", "duty", "fee"]),
        ],
    );
    let full = line("1", "100", &["vat", "duty", "fee"])
        .quantity("kg", "2.5")
        .quantity("l", "1000.5");
    // the duty is skipped: nothing of it in the later levies
    let skipped = line("2", "100", &["fee", "vat"]).quantity("l", "4");
    let result = assess(&rule, vec![full, skipped]);
    let exact = |at: usize| -> Vec<Ratio> {
        let cells = result.lines()[at].levies();
        cells
            .iter()
            .map(|cell| cell.exact().value().clone())
            .collect()
    };
    // net 100, less duty 1.25, fee fixed 0.125 + 1.0005, vat fixed 20% of both
    let net = ratio("100")
        .sub(&ratio("1.25"))
        .sub(&ratio("1.1255"))
        .sub(&ratio("0.4751"))
        .div(&ratio("1.32"))
        .unwrap();
    let fee = net.mul(&ratio("1/10")).add(&ratio("1.1255"));
    let vat = net.add(&ratio("1.25")).add(&fee).mul(&ratio("1/5"));
    assert_eq!(exact(0), [ratio("1.25"), fee.clone(), vat.clone()]);
    assert_eq!(ratio("1.25").add(&fee).add(&vat).add(&net), ratio("100"));
    let net = ratio("100")
        .sub(&ratio("0.004"))
        .sub(&ratio("0.0008"))
        .div(&ratio("1.32"))
        .unwrap();
    assert_eq!(exact(1)[0], net.mul(&ratio("1/10")).add(&ratio("0.004")));
    assert_eq!(
        *result.lines()[1].net_residual().value(),
        net.sub(&ratio(&result.lines()[1].net().to_decimal()))
    );
}

#[test]
fn an_inclusive_group_shares_one_net_over_quantities_of_different_scales() {
    let rule = inclusive(
        Level::Rate,
        Rounding::HalfExpand,
        vec![Levy::new("duty", per("0.01", "kg"))],
    );
    let of = |id, quantity| line(id, "1", &["duty"]).quantity("kg", quantity);
    let result = assess(
        &rule,
        vec![of("1", "0.4"), of("2", "0.44"), of("3", "0.004")],
    );
    // the nets together are 3 - 0.00844, which rounds to 2.99: one cent of tax
    assert_eq!(result.net().to_decimal(), "2.99");
    assert_eq!(cents(&result), [[0], [1], [0]]);
    // the price alone decides no sign: a net below zero of a price above it is assessed
    let under = inclusive(
        Level::Line,
        Rounding::HalfExpand,
        vec![Levy::new("duty", per("5", "kg"))],
    );
    let result = assess(&under, vec![line("1", "1", &["duty"]).quantity("kg", "1")]);
    assert_eq!(result.lines()[0].net().to_decimal(), "-4.00");
}

#[test]
fn levies_rounded_over_the_document_are_worked_out_levy_by_levy() {
    let mixed = |unit| greatest(vec![per("1", unit), per("-1", unit)]);
    let document = || LevyRounding::new(Level::Document);
    let rule = builder()
        .levy(Levy::new("a", mixed("kg")).rounding(document()))
        .levy(Levy::new("b", mixed("l")).rounding(document()))
        .build()
        .unwrap();
    // the first line's fault is in the later levy, so the second line's is met first
    let first = line("1", "1", &["b"]).quantity("l", "1");
    let second = line("2", "1", &["a"]).quantity("kg", "1");
    refused(&rule, vec![first, second], DocumentFault::MixedSigns, 1, 0);
}

// --- an exact calculation of compound rates ------------------------------------------------------

/// A percentage or an amount per unit as written, and its value.
const PERCENT_LEAVES: &[(&str, i64, i64)] = &[
    ("0", 0, 1),
    ("5", 5, 100),
    ("7.7", 77, 1000),
    ("-15", -15, 100),
    ("1/3", 1, 300),
    ("-2.5/0.75", -10, 300),
    ("100", 1, 1),
    ("-60", -3, 5),
    ("-100", -1, 1),
];

const AMOUNTS: &[(&str, i64, i64)] = &[
    ("0", 0, 1),
    ("0.005", 5, 1000),
    ("-0.5", -1, 2),
    ("1.2345", 12345, 10000),
    ("2", 2, 1),
    ("1e1", 10, 1),
    ("-3.75e-1", -3, 8),
    ("0.0001", 1, 10000),
];

const UNITS: [&str; 3] = ["kg", "l", "m"];

#[derive(Debug)]
enum Node {
    Percent(usize),
    Unit(usize, usize),
    Sum(Vec<Node>),
    Pick(bool, Vec<Node>),
}

impl Node {
    fn draw(draw: &mut Draw, deep: u32, picks: bool) -> Self {
        let kinds = if deep == 0 {
            2
        } else if picks {
            5
        } else {
            3
        };
        let parts = |draw: &mut Draw| {
            (0..1 + draw.below(3))
                .map(|_| Self::draw(draw, deep - 1, picks))
                .collect()
        };
        match draw.below(kinds) {
            0 => Self::Percent(draw.below(PERCENT_LEAVES.len() as u64) as usize),
            1 => Self::Unit(
                draw.below(AMOUNTS.len() as u64) as usize,
                draw.below(3) as usize,
            ),
            2 => Self::Sum(parts(draw)),
            kind => Self::Pick(kind == 3, parts(draw)),
        }
    }

    fn rate(&self) -> LevyRate {
        let all = |parts: &[Self]| parts.iter().map(Self::rate).collect();
        match self {
            Self::Percent(at) => pc(PERCENT_LEAVES[*at].0),
            Self::Unit(at, unit) => per(AMOUNTS[*at].0, UNITS[*unit]),
            Self::Sum(parts) => sum(all(parts)),
            Self::Pick(true, parts) => greatest(all(parts)),
            Self::Pick(false, parts) => least(all(parts)),
        }
    }

    fn units(&self, into: &mut Vec<usize>) {
        match self {
            Self::Percent(_) => {}
            Self::Unit(_, unit) => {
                if !into.contains(unit) {
                    into.push(*unit);
                }
            }
            Self::Sum(parts) | Self::Pick(_, parts) => {
                parts.iter().for_each(|part| part.units(into));
            }
        }
    }

    /// The percentages added, of an inclusive rate.
    fn share(&self) -> Frac {
        match self {
            Self::Percent(at) => Frac(PERCENT_LEAVES[*at].1.into(), PERCENT_LEAVES[*at].2.into()),
            Self::Unit(..) => Frac(0.into(), 1.into()),
            Self::Sum(parts) => parts.iter().fold(Frac(0.into(), 1.into()), |sum, part| {
                sum.add(&part.share()).reduced()
            }),
            Self::Pick(..) => panic!("not inclusive"),
        }
    }

    /// The value in units of the rule's scale, of `base` units; `None` for both signs.
    fn value(
        &self,
        base: &Frac,
        quantities: &[Frac; 3],
        scale: u16,
        picks: &mut Vec<usize>,
    ) -> Option<Frac> {
        let zero = Frac(0.into(), 1.into());
        Some(match self {
            Self::Percent(_) => base.mul(&self.share()),
            Self::Unit(at, unit) => {
                let (_, top, bottom) = AMOUNTS[*at];
                quantities[*unit].mul(&Frac(ten(scale) * top, bottom.into()))
            }
            Self::Sum(parts) => {
                let mut sum = zero;
                for part in parts {
                    sum = sum
                        .add(&part.value(base, quantities, scale, picks)?)
                        .reduced();
                }
                sum
            }
            Self::Pick(most, parts) => {
                let place = picks.len();
                picks.push(usize::MAX);
                let mut values = Vec::new();
                for part in parts {
                    values.push(part.value(base, quantities, scale, picks)?);
                }
                let above = values.iter().any(|value| value.0 > 0.into());
                let below = values.iter().any(|value| value.0 < 0.into());
                if above && below {
                    return None;
                }
                // the first that no other beats
                let size =
                    |value: &Frac| Frac(BigInt::from(value.0.magnitude().clone()), value.1.clone());
                let beats = |first: &Frac, second: &Frac| {
                    let (first, second) = (size(first), size(second));
                    let (first, second) = (first.0 * second.1, second.0 * first.1);
                    if *most {
                        first > second
                    } else {
                        first < second
                    }
                };
                let chosen = (0..values.len())
                    .find(|&at| values.iter().all(|other| !beats(other, &values[at])))
                    .expect("one that no other beats");
                picks[place] = chosen;
                values.swap_remove(chosen)
            }
        })
    }
}

impl Frac {
    pub(super) fn mul(&self, other: &Self) -> Self {
        Self(&self.0 * &other.0, &self.1 * &other.1).reduced()
    }

    /// With a positive denominator and no common divisor.
    pub(super) fn reduced(&self) -> Self {
        let (mut a, mut b) = (BigInt::from(self.0.magnitude().clone()), self.1.clone());
        let negative = b < 0.into();
        if negative {
            b = -b;
        }
        let bottom = b.clone();
        while a != 0.into() {
            (a, b) = (&b % &a, a);
        }
        let top = &self.0 / &b;
        Self(if negative { -top } else { top }, bottom / b)
    }

    fn less(&self, other: &Self) -> bool {
        &self.0 * &other.1 < &other.0 * &self.1
    }
}

struct Mix {
    inclusive: bool,
    scale: u16,
    step: u64,
    mode: Rounding,
    /// The rate, the level, and the earlier levies the base names beyond the price.
    levies: Vec<(Node, Level, Vec<usize>)>,
    lines: Vec<MixLine>,
}

struct MixLine {
    /// In units; two amounts with exclusive prices.
    amounts: Vec<BigInt>,
    /// Digits and decimals of each unit's quantity.
    quantities: [Option<(BigInt, u16)>; 3],
    named: Vec<usize>,
}

fn mix(draw: &mut Draw) -> Mix {
    let inclusive = draw.below(3) == 0;
    let level = draw.of(LEVELS);
    let scale = draw.of(&[0, 2, 2, 4]);
    let count = draw.below(4) as usize;
    let mut levies: Vec<(Node, Level, Vec<usize>)> = Vec::new();
    for at in 0..count {
        let own = if inclusive { level } else { draw.of(LEVELS) };
        let base = (0..at)
            .filter(|&part| {
                // no base names a levy rounded over the document
                draw.flip()
                    && (inclusive && level != Level::Document || levies[part].1 != Level::Document)
            })
            .collect();
        levies.push((Node::draw(draw, 3, !inclusive), own, base));
    }
    let lines = (0..draw.below(6))
        .map(|_| {
            let size = if draw.below(10) == 0 { ten(30) } else { ten(0) };
            let amounts: Vec<BigInt> = (0..if inclusive { 1 } else { 2 })
                .map(|_| (BigInt::from(draw.below(2001)) - 800) * 5 * &size)
                .collect();
            let total: BigInt = amounts.iter().sum();
            let quantities = [(); 3].map(|()| {
                (draw.below(40) > 0).then(|| {
                    let mut digits = BigInt::from(draw.below(3001)) * &size;
                    if (total < 0.into()) != (draw.below(40) == 0) {
                        digits = -digits;
                    }
                    (digits, draw.of(&[0, 1, 3, 6]))
                })
            });
            let mut named: Vec<usize> = (0..count).filter(|_| draw.below(4) > 0).collect();
            if draw.flip() {
                named.reverse();
            }
            MixLine {
                amounts,
                quantities,
                named,
            }
        })
        .collect();
    Mix {
        inclusive,
        scale,
        step: draw.of(&[1, 1, 5]),
        mode: draw.of(MODES),
        levies,
        lines,
    }
}

impl Mix {
    fn rule(&self) -> LevyRule {
        let rounding = |level| {
            LevyRounding::new(level)
                .scale(self.scale)
                .increment(self.step)
                .mode(self.mode)
        };
        let (prices, level) = if self.inclusive {
            let level = self.levies.first().map_or(Level::Line, |levy| levy.1);
            (Prices::Inclusive, level)
        } else {
            (Prices::Exclusive, Level::Line)
        };
        let mut rule = LevyRule::builder(eur(), prices, rounding(level));
        if !self.inclusive {
            rule = rule.amounts(["price", "other"]);
        }
        for (at, (node, own, base)) in self.levies.iter().enumerate() {
            let names = ["price"]
                .into_iter()
                .map(String::from)
                .chain(base.iter().map(|part| format!("l{part}")));
            let mut levy = Levy::new(format!("l{at}"), node.rate()).base(names);
            if !self.inclusive {
                levy = levy.rounding(rounding(*own));
            }
            rule = rule.levy(levy);
        }
        rule.build().expect("a valid rule")
    }

    fn document(&self) -> LevyDocument {
        let lines = self
            .lines
            .iter()
            .enumerate()
            .map(|(at, given)| {
                let mut line = LevyLine::new(at.to_string());
                for (name, units) in ["price", "other"].into_iter().zip(&given.amounts) {
                    let units = Int::from_big(units * BigInt::from(self.step));
                    let amount = AnyMoney::from_units(units, self.scale, eur()).unwrap();
                    line = line.amount(name, amount);
                }
                for (unit, quantity) in UNITS.iter().zip(&given.quantities) {
                    if let Some((digits, places)) = quantity {
                        // written with an exponent, so that zeros may be left to drop
                        line = line.quantity(*unit, format!("{digits}e-{places}"));
                    }
                }
                given
                    .named
                    .iter()
                    .fold(line, |line, levy| line.levy(format!("l{levy}")))
            })
            .collect();
        LevyDocument::new(lines)
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Halt {
    Missing(usize),
    Signs(usize),
    NoNet(usize),
    Mixed(usize),
    Rounding,
}

/// One cell as the model has it: values in units, and the picks and quantities shown.
#[derive(Clone)]
struct Modelled {
    base: Frac,
    exact: Frac,
    amount: BigInt,
    picks: Vec<usize>,
    quantities: Vec<(String, String)>,
}

fn plain(digits: &BigInt, places: u16) -> String {
    let mut text = BigInt::from(digits.magnitude().clone()).to_string();
    let places = usize::from(places);
    if text.len() <= places {
        text = "0".repeat(places + 1 - text.len()) + &text;
    }
    if places > 0 {
        text.insert(text.len() - places, '.');
        text = text.trim_end_matches('0').trim_end_matches('.').into();
    }
    if *digits < 0.into() {
        text.insert(0, '-');
    }
    text
}

/// The spread of the cells `group` to `goal` steps.
fn settle(
    cells: &mut [Vec<Option<Modelled>>],
    group: &[(usize, usize)],
    step: &BigInt,
    goal: BigInt,
) {
    let value = |cells: &[Vec<Option<Modelled>>], (line, levy): (usize, usize)| {
        cells[line][levy].as_ref().unwrap().exact.clone()
    };
    let mut steps: Vec<BigInt> = group
        .iter()
        .map(|&at| {
            let exact = value(cells, at);
            round(&Frac(exact.0, exact.1 * step), Rounding::HalfExpand).unwrap()
        })
        .collect();
    let mut missing = goal - steps.iter().sum::<BigInt>();
    let sign = if missing < 0.into() { -1 } else { 1 };
    let errors: Vec<Frac> = group
        .iter()
        .zip(&steps)
        .map(|(&at, steps)| {
            let error = value(cells, at).add(&Frac(-(steps * step), 1.into()));
            Frac(error.0 * sign, error.1)
        })
        .collect();
    let mut taken = vec![false; group.len()];
    while missing != 0.into() {
        let mut best: Option<usize> = None;
        for at in 0..group.len() {
            if !taken[at] && best.is_none_or(|best| errors[best].less(&errors[at])) {
                best = Some(at);
            }
        }
        let best = best.expect("a figure for every step");
        taken[best] = true;
        steps[best] += sign;
        missing -= sign;
    }
    for (&(line, levy), steps) in group.iter().zip(steps) {
        cells[line][levy].as_mut().unwrap().amount = steps * step;
    }
}

type Model = (Vec<Vec<Option<Modelled>>>, Vec<(BigInt, Frac)>);

fn model(case: &Mix) -> Result<Model, Halt> {
    let zero = || Frac(0.into(), 1.into());
    let whole = |value: BigInt| Frac(value, 1.into());
    let step = BigInt::from(case.step);
    let count = case.levies.len();
    let needed: Vec<Vec<usize>> = case
        .levies
        .iter()
        .map(|(node, ..)| {
            let mut units = Vec::new();
            node.units(&mut units);
            units
        })
        .collect();
    for (at, line) in case.lines.iter().enumerate() {
        for &levy in &line.named {
            if needed[levy]
                .iter()
                .any(|&unit| line.quantities[unit].is_none())
            {
                return Err(Halt::Missing(at));
            }
        }
    }
    let prices: Vec<BigInt> = case
        .lines
        .iter()
        .map(|line| line.amounts.iter().sum::<BigInt>() * &step)
        .collect();
    let quantities: Vec<[Frac; 3]> = case
        .lines
        .iter()
        .map(|line| {
            core::array::from_fn(|unit| match &line.quantities[unit] {
                Some((digits, places)) => Frac(digits.clone(), ten(*places)).reduced(),
                None => zero(),
            })
        })
        .collect();
    for (at, line) in case.lines.iter().enumerate() {
        for &levy in &line.named {
            let opposite = needed[levy]
                .iter()
                .any(|&unit| &quantities[at][unit].0 * &prices[at] < 0.into());
            if opposite {
                return Err(Halt::Signs(at));
            }
        }
    }
    let mut cells: Vec<Vec<Option<Modelled>>> = vec![vec![None; count]; case.lines.len()];
    for (at, line) in case.lines.iter().enumerate() {
        for &levy in &line.named {
            let shown = needed[levy]
                .iter()
                .map(|&unit| {
                    let (digits, places) = line.quantities[unit].as_ref().unwrap();
                    (UNITS[unit].into(), plain(digits, *places))
                })
                .collect();
            cells[at][levy] = Some(Modelled {
                base: zero(),
                exact: zero(),
                amount: 0.into(),
                picks: Vec::new(),
                quantities: shown,
            });
        }
    }
    let named = |levy: usize| {
        (0..case.lines.len())
            .filter(move |&line| case.lines[line].named.contains(&levy))
            .map(move |line| (line, levy))
    };

    let mut nets: Vec<(BigInt, Frac)> = prices.iter().map(|net| (net.clone(), zero())).collect();
    if case.inclusive {
        // each levy is `a × net + b`
        let mut forms = Vec::new();
        for at in 0..case.lines.len() {
            let mut form: Vec<(Frac, Frac)> = vec![(zero(), zero()); count];
            let (mut a_all, mut b_all) = (whole(1.into()), zero());
            for levy in (0..count).filter(|levy| case.lines[at].named.contains(levy)) {
                let (node, _, base) = &case.levies[levy];
                let (mut a, mut b) = (whole(1.into()), zero());
                for &part in base {
                    a = a.add(&form[part].0).reduced();
                    b = b.add(&form[part].1).reduced();
                }
                let own = node
                    .value(&zero(), &quantities[at], case.scale, &mut Vec::new())
                    .unwrap();
                form[levy] = (
                    a.mul(&node.share()),
                    own.add(&b.mul(&node.share())).reduced(),
                );
                a_all = a_all.add(&form[levy].0).reduced();
                b_all = b_all.add(&form[levy].1).reduced();
            }
            if a_all.0 <= 0.into() {
                return Err(Halt::NoNet(at));
            }
            let left = whole(prices[at].clone()).add(&b_all.neg());
            let net = left.mul(&Frac(a_all.1, a_all.0));
            forms.push((form, net));
        }
        let level = case.levies.first().map_or(Level::Line, |levy| levy.1);
        let key = |line: usize| {
            let mut named = case.lines[line].named.clone();
            named.sort_unstable();
            named
        };
        let mut groups: Vec<Vec<usize>> = Vec::new();
        for at in 0..case.lines.len() {
            match groups.iter_mut().find(|group| key(group[0]) == key(at)) {
                Some(group) if level != Level::Line => group.push(at),
                _ => groups.push(vec![at]),
            }
        }
        for group in groups {
            let mut members = Vec::new();
            let (mut net, mut price) = (zero(), BigInt::from(0));
            for &at in &group {
                net = net.add(&forms[at].1).reduced();
                price += &prices[at];
                for levy in (0..count).filter(|levy| case.lines[at].named.contains(levy)) {
                    let (a, b) = &forms[at].0[levy];
                    cells[at][levy].as_mut().unwrap().exact = a.mul(&forms[at].1).add(b).reduced();
                    members.push((at, levy));
                }
            }
            let net = round(&Frac(net.0, net.1 * &step), case.mode).ok_or(Halt::Rounding)?;
            settle(&mut cells, &members, &step, &price / &step - net);
        }
        for at in 0..case.lines.len() {
            let tax: BigInt = cells[at].iter().flatten().map(|cell| &cell.amount).sum();
            let units = &prices[at] - tax;
            let residual = forms[at].1.add(&whole(-&units));
            nets[at] = (units.clone(), residual);
            for levy in 0..count {
                let base = case.levies[levy]
                    .2
                    .iter()
                    .fold(units.clone(), |base, &part| {
                        base + cells[at][part]
                            .as_ref()
                            .map_or_else(|| 0.into(), |cell| cell.amount.clone())
                    });
                if let Some(cell) = &mut cells[at][levy] {
                    cell.base = whole(base);
                }
            }
        }
        return Ok((cells, nets));
    }

    let together: Vec<usize> = (0..count)
        .filter(|&levy| case.levies[levy].1 == Level::Document)
        .collect();
    let apart = (0..count).filter(|levy| !together.contains(levy));
    let figure = |cells: &mut Vec<Vec<Option<Modelled>>>, (at, levy): (usize, usize)| {
        let (node, _, base) = &case.levies[levy];
        let base = base
            .iter()
            .fold(&case.lines[at].amounts[0] * &step, |base: BigInt, &part| {
                base + cells[at][part]
                    .as_ref()
                    .map_or_else(|| 0.into(), |cell| cell.amount.clone())
            });
        let cell = cells[at][levy].as_mut().unwrap();
        cell.base = whole(base);
        cell.exact = node
            .value(&cell.base, &quantities[at], case.scale, &mut cell.picks)
            .ok_or(Halt::Mixed(at))?;
        Ok(())
    };
    let round_all = |cells: &mut Vec<Vec<Option<Modelled>>>, group: &[(usize, usize)]| {
        let exact = group.iter().fold(zero(), |sum, &(line, levy)| {
            sum.add(&cells[line][levy].as_ref().unwrap().exact)
                .reduced()
        });
        let goal = round(&Frac(exact.0, exact.1 * &step), case.mode).ok_or(Halt::Rounding)?;
        settle(cells, group, &step, goal);
        Ok(())
    };
    for levy in apart {
        for at in named(levy) {
            figure(&mut cells, at)?;
        }
        if case.levies[levy].1 == Level::Line {
            for at in named(levy) {
                round_all(&mut cells, &[at])?;
            }
        } else if named(levy).next().is_some() {
            round_all(&mut cells, &named(levy).collect::<Vec<_>>())?;
        }
    }
    let mut all: Vec<(usize, usize)> = together.iter().flat_map(|&levy| named(levy)).collect();
    for &at in &all {
        figure(&mut cells, at)?;
    }
    all.sort_unstable();
    if !all.is_empty() {
        round_all(&mut cells, &all)?;
    }
    Ok((cells, nets))
}

/// The assessment of `case` held against the model, figure for figure.
fn check(case: &Mix, at: usize) -> Result<(), Halt> {
    let wanted = model(case);
    let found = case.rule().assess(&case.document());
    let found = match found {
        Ok(found) => Ok(found),
        Err(AssessError::Document { fault, line, .. }) => Err(match fault {
            DocumentFault::MissingQuantity => Halt::Missing(line),
            DocumentFault::OppositeSigns => Halt::Signs(line),
            DocumentFault::NoNet => Halt::NoNet(line),
            DocumentFault::MixedSigns => Halt::Mixed(line),
            other => panic!("case {at}: {other:?}"),
        }),
        Err(AssessError::Calculation { error, .. }) => {
            assert_eq!(error, crate::Error::Rounding, "case {at}");
            Err(Halt::Rounding)
        }
        Err(other) => panic!("case {at}: {other:?}"),
    };
    let ((cells, nets), found) = match (wanted, found) {
        (Ok(wanted), Ok(found)) => (wanted, found),
        (wanted, found) => {
            let (wanted, found) = (wanted.err(), found.err());
            assert_eq!(found, wanted, "case {at}");
            return Err(found.expect("refused"));
        }
    };

    let major = |value: &Frac| Frac(value.0.clone(), &value.1 * ten(case.scale));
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
    let whole = |value: &BigInt| Frac(value.clone(), 1.into());
    let zero = || Frac(0.into(), 1.into());
    let mut totals = vec![None; case.levies.len()];
    let mut gross_all = zero();
    for (line, assessed) in found.lines().iter().enumerate() {
        is(money(assessed.net()), major(&whole(&nets[line].0)), "net");
        is(
            exact(assessed.net_residual()),
            major(&nets[line].1),
            "net residual",
        );
        let mut gross = whole(&nets[line].0);
        // net and levies before rounding
        let mut unrounded = whole(&nets[line].0).add(&nets[line].1);
        let mut rest = assessed.levies().iter();
        for (levy, wanted) in cells[line].iter().enumerate() {
            let Some(wanted) = wanted else { continue };
            let cell = rest.next().expect("a cell");
            assert_eq!(cell.id(), format!("l{levy}"), "case {at}");
            assert_eq!(cell.picks(), wanted.picks, "case {at}");
            assert_eq!(cell.quantities(), wanted.quantities, "case {at}");
            assert_eq!(*cell.rate(), case.levies[levy].0.rate(), "case {at}");
            is(money(cell.base()), major(&wanted.base), "base");
            is(exact(cell.exact()), major(&wanted.exact), "exact");
            is(
                money(cell.amount()),
                major(&whole(&wanted.amount)),
                "amount",
            );
            let residual = wanted.exact.add(&whole(&-&wanted.amount));
            is(exact(cell.residual()), major(&residual), "residual");
            gross = gross.add(&whole(&wanted.amount)).reduced();
            unrounded = unrounded.add(&wanted.exact).reduced();
            let total = totals[levy].get_or_insert_with(|| (zero(), zero(), zero()));
            total.0 = total.0.add(&wanted.base).reduced();
            total.1 = total.1.add(&wanted.exact).reduced();
            total.2 = total.2.add(&whole(&wanted.amount)).reduced();
        }
        assert!(rest.next().is_none(), "case {at}");
        is(money(assessed.gross()), major(&gross), "gross");
        if case.inclusive {
            is(
                major(&unrounded),
                major(&gross),
                "conserved before rounding",
            );
        }
        gross_all = gross_all.add(&gross).reduced();
    }
    let mut rest = found.totals().iter();
    for (levy, total) in totals.iter().enumerate() {
        let Some((base, value, amount)) = total else {
            continue;
        };
        let total = rest.next().expect("a total");
        assert_eq!(total.id(), format!("l{levy}"), "case {at}");
        is(money(total.base()), major(base), "total base");
        is(exact(total.exact()), major(value), "total exact");
        is(money(total.amount()), major(amount), "total amount");
        is(
            exact(total.residual()),
            major(&value.add(&amount.neg())),
            "total residual",
        );
    }
    assert!(rest.next().is_none(), "case {at}");
    is(money(found.gross()), major(&gross_all), "gross");
    is(money(found.payable()), major(&gross_all), "payable");
    Ok(())
}

#[test]
fn drawn_compound_rates_agree_with_the_exact_calculation_and_mirror() {
    let mut draw = Draw(0x7261_7465);
    // accepted of each kind of prices, then what was refused and why
    let mut tally = [0; 7];
    for at in 0..8000 {
        let mut case = mix(&mut draw);
        let outcome = check(&case, at);
        tally[match outcome {
            Ok(()) => usize::from(case.inclusive),
            Err(Halt::Missing(_)) => 2,
            Err(Halt::Signs(_)) => 3,
            Err(Halt::NoNet(_)) => 4,
            Err(Halt::Mixed(_)) => 5,
            Err(Halt::Rounding) => 6,
        }] += 1;
        for line in &mut case.lines {
            for amount in &mut line.amounts {
                *amount = -core::mem::take(amount);
            }
            for (digits, _) in line.quantities.iter_mut().flatten() {
                *digits = -core::mem::take(digits);
            }
        }
        assert_eq!(check(&case, at), outcome, "case {at}: mirrored");
    }
    assert_eq!(tally, [3286, 2141, 413, 318, 217, 1207, 418]);
}
