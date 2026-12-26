//! What makes `parse`'s amount negative: a minus sign that isn't part of a word, and parentheses
//! that enclose the number. A remark beside the number adds no sign (docs/reference/parse.md).

use ducat::{AnyMoney, CurrencyCode};
use ducat_format::{
    CurrencyDisplay, CurrencySign, Error, FormatOptions, Locale, ParseMoneyOptions, ParseOptions,
    SyntaxError, format, parse, parse_money,
};
use proptest::prelude::*;

fn read(text: &str, code: &str, tag: &str) -> Result<String, Error> {
    let locale = Locale::new(tag).unwrap();
    let currency = CurrencyCode::iso(code).unwrap();
    parse(text, currency, &locale, &ParseOptions::default())
        .map(|money| money.to_decimal().to_string())
}

#[test]
fn parentheses_around_the_number_and_minus_signs_are_negative() {
    for text in [
        "(12.50)",
        "($12.50)",
        "(12.50 USD)",
        "USD (12.50)",
        "(12.50 (net))",
        "((net) 12.50)",
        "(12.50) (net)",
        "(a) (12.50)",
        "((12.50))",
        "-12.50",
        "−12.50",
        "12.50-",
        "USD-12.50",
        "US$-12.50",
        "Total - 12.50",
        "net -12.50",
        "12.50 (-)",
        "12.50 non-refundable -",
    ] {
        assert_eq!(read(text, "USD", "en").unwrap(), "-12.50", "{text}");
    }
}

#[test]
fn remarks_and_hyphenated_words_add_no_sign() {
    for text in [
        "12.50 (incl. VAT)",
        "$12.50 (USD)",
        "Total (net) 12.50",
        "(a) 12.50",
        "12.50 ()",
        "() 12.50",
        "12.50 (a) (b)",
        "pre-tax 12.50",
        "12.50 non-refundable",
        "12.50 non−refundable",
        "12.50 (pre-tax)",
        // letters outside the BMP are letters too
        "𝒜-𝒜 12.50",
        "12.50 𝒜-𝒜",
        // judged on the text as typed, though USD itself is set aside
        "12.50 non-USD",
    ] {
        assert_eq!(read(text, "USD", "en").unwrap(), "12.50", "{text}");
    }
    assert_eq!(read("12,50 € (netto)", "EUR", "de-DE").unwrap(), "12.50");
    assert_eq!(read("1.0000 (UF)", "CLF", "en").unwrap(), "1.0000");
}

#[test]
fn a_parenthesis_without_its_partner_is_an_error() {
    for text in [
        "(12.50",
        "12.50)",
        ")12.50(",
        "((12.50)",
        "(12.50))",
        "(a 12.50",
        "12.50 (USD",
        "a) 12.50",
        "12.50 )(",
    ] {
        assert_eq!(
            read(text, "USD", "en"),
            Err(Error::Syntax(SyntaxError::UnmatchedParenthesis)),
            "{text}"
        );
    }
    assert_eq!(
        read("12.50 (EUR)", "USD", "en"),
        Err(Error::Syntax(SyntaxError::OtherCurrency))
    );
}

#[test]
fn parse_money_judges_signs_as_parse_does() {
    let locale = Locale::new("en").unwrap();
    let detect = |text: &str| {
        parse_money(text, &locale, &ParseMoneyOptions::default())
            .map(|money: AnyMoney| money.to_decimal().to_string())
    };
    for (text, amount) in [
        ("12.50 (EUR)", "12.50"),
        ("(12.50 EUR)", "-12.50"),
        ("(12.50) EUR", "-12.50"),
        ("EUR-12.50", "-12.50"),
        ("12.50 () EUR", "12.50"),
    ] {
        assert_eq!(detect(text).unwrap(), amount, "{text}");
    }
    for text in ["(12.50 EUR", "12.50 EUR)", ")12.50( EUR"] {
        assert_eq!(
            detect(text),
            Err(Error::Syntax(SyntaxError::UnmatchedParenthesis)),
            "{text}"
        );
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// A remark in parentheses or with a hyphen, added to a formatted amount, never changes it.
    #[test]
    fn a_remark_never_changes_the_sign(
        minor in -100_000_000_000_000_i64..100_000_000_000_000,
        code in prop::sample::select(vec!["USD", "EUR", "CHF", "PEN"]),
        tag in prop::sample::select(vec!["en", "en-US", "de-DE", "de-CH"]),
        display in prop::sample::select(vec![
            CurrencyDisplay::Symbol,
            CurrencyDisplay::NarrowSymbol,
            CurrencyDisplay::Code,
            CurrencyDisplay::Name,
        ]),
        sign in prop::sample::select(vec![CurrencySign::Standard, CurrencySign::Accounting]),
        before in prop::sample::select(vec!["", "Total (net) ", "pre-tax ", "(incl. tax) "]),
        after in prop::sample::select(vec![
            "", " (incl. VAT)", " non-refundable", " (netto)", " (pre-tax)",
        ]),
    ) {
        let locale = Locale::new(tag).unwrap();
        let currency = CurrencyCode::iso(code).unwrap();
        let amount = AnyMoney::from_units(ducat::Int::from(minor), 2, currency).unwrap();
        let options = FormatOptions::new().display(display).sign(sign);
        let written = format(&amount, &locale, &options).unwrap();
        let text = format!("{before}{written}{after}");
        let back = parse(&text, currency, &locale, &ParseOptions::default());
        prop_assert_eq!(back.map(|money| money.to_decimal().to_string()),
            Ok(amount.to_decimal().to_string()), "{}", text);
    }
}
