//! `parse` refuses a code or symbol that names another currency, as ducat's `parse` does (the
//! results below are ducat's on Node 26, ICU 78.3, CLDR 48, and the shared vectors in
//! `spec/vectors/parse/` hold the same rule), and `parse_money` stays unchecked.

// a build without these languages compiles out some or all of the tests, leaving helpers unused
#![cfg_attr(
    not(all(feature = "en", feature = "de", feature = "sv")),
    allow(dead_code, unused_imports)
)]

use ducat::CurrencyCode;
use ducat_format::{
    Error, Locale, ParseMoneyOptions, ParseOptions, SyntaxError, parse, parse_money,
};

fn read(text: &str, code: &str, tag: &str, options: &ParseOptions) -> Result<String, Error> {
    let locale = Locale::new(tag).unwrap();
    parse(text, CurrencyCode::iso(code).unwrap(), &locale, options).map(|money| money.to_decimal())
}

fn assert_refused(cases: &[(&str, &str, &str)]) {
    for lenient in [false, true] {
        let options = ParseOptions::new();
        let options = if lenient { options.lenient() } else { options };
        for &(text, code, tag) in cases {
            assert_eq!(
                read(text, code, tag, &options),
                Err(Error::Syntax(SyntaxError::OtherCurrency)),
                "{text:?} as {code} in {tag} (lenient: {lenient})"
            );
        }
    }
}

fn assert_read(cases: &[(&str, &str, &str, &str)]) {
    for &(text, code, tag, amount) in cases {
        assert_eq!(
            read(text, code, tag, &ParseOptions::new()).as_deref(),
            Ok(amount),
            "{text:?} as {code} in {tag}"
        );
    }
}

/// A code or symbol of another currency, in every place `parse` looks for one.
#[cfg(all(feature = "en", feature = "de"))]
#[test]
fn refuses_another_currencys_code_or_symbol() {
    assert_refused(&[
        ("£12.50", "EUR", "en-GB"),
        ("(£12.50)", "EUR", "en-GB"),
        ("$12,50", "TWD", "de-DE"),
        ("US$12,50", "EUR", "de-DE"),
        ("CA$12,50", "EUR", "de-DE"),
        ("12.50 USD.", "EUR", "en-US"),
        ("$USD 12.50", "EUR", "en-US"),
        ("DEM 12.50", "EUR", "en"),
        ("XAU 12.50", "EUR", "en"),
        ("BGN 12.50", "EUR", "en"),
        ("ALL 12.50", "EUR", "en-US"),
        ("12K", "EUR", "en-US"),
        ("C$12.50", "CAD", "en-US"),
    ]);
}

/// Text that names the currency asked for, or no currency `parse` knows.
#[cfg(all(feature = "en", feature = "de", feature = "sv"))]
#[test]
fn reads_its_own_and_what_it_does_not_check() {
    assert_read(&[
        // a shared symbol passes when the currency is one of its meanings
        ("$12.50", "CAD", "en-US", "12.50"),
        ("¥12.50", "CNY", "en", "12.50"),
        ("kr 12,50", "SEK", "sv", "12.50"),
        ("USD$12.50", "USD", "en-US", "12.50"),
        // not a code Intl names, a code of the past Intl has no name for, lower case, words
        ("ABC 12.50", "EUR", "en", "12.50"),
        ("XAD 12.50", "EUR", "en", "12.50"),
        ("usd 12.50", "EUR", "en-US", "12.50"),
        ("total 12.50", "EUR", "en-US", "12.50"),
        // long names and signs no currency has
        ("12.50 US dollars", "EUR", "en-US", "12.50"),
        ("₿12.50", "EUR", "en-US", "12.50"),
        // DM stands for no currency in de's table, and a symbol only counts as a whole
        ("12,50 DM", "EUR", "de-DE", "12.50"),
    ]);
}

#[cfg(all(feature = "en", feature = "hi"))]
#[test]
fn refuses_what_a_locale_writes_for_another_currency() {
    assert_refused(&[("Rs 12.50", "INR", "en-IN")]);
}

/// ISO has no BGN or HRK, `Intl` does: the symbols of the currencies `Intl` lists are read.
#[cfg(all(feature = "bg", feature = "hr", feature = "de"))]
#[test]
fn refuses_symbols_of_currencies_iso_no_longer_lists() {
    assert_refused(&[("12,50 лв.", "EUR", "bg"), ("12,50 kn", "EUR", "hr")]);
    assert_read(&[("12,50 лв.", "EUR", "de-DE", "12.50")]);
}

#[cfg(all(feature = "nb", feature = "en"))]
#[test]
fn reads_nb_kroner() {
    assert_read(&[("kr 12,50", "SEK", "nb", "12.50")]);
}

/// `parse_money` has settled the currency: the caller's symbols and currencies stand, whatever
/// `Intl`'s table says.
#[cfg(feature = "de")]
#[test]
fn parse_money_is_not_held_to_the_check() {
    let de = Locale::new("de-DE").unwrap();
    let twd = [CurrencyCode::iso("TWD").unwrap()];
    let mut options = ParseMoneyOptions::default();
    options.currencies = Some(&twd);
    assert_eq!(
        parse_money("$12,50", &de, &options).unwrap().to_decimal(),
        "12.50"
    );
    let fkp = [CurrencyCode::iso("FKP").unwrap()];
    options.currencies = Some(&fkp);
    let money = parse_money("£12,50", &de, &options).unwrap();
    assert_eq!(
        (money.currency().as_str(), money.to_decimal().as_str()),
        ("FKP", "12.50")
    );
    let eur = CurrencyCode::iso("EUR").unwrap();
    let symbols = [("$", eur)];
    let mut options = ParseMoneyOptions::default();
    options.symbols = &symbols;
    let money = parse_money("$12.50", &Locale::new("en-US").unwrap(), &options);
    assert_eq!(money.unwrap().currency().as_str(), "EUR");
}

/// The longest symbol wins: fr-CA writes USD `$ US`, and `$` alone is CAD's, so the own text may
/// not be taken out of a longer symbol that is another currency's.
#[cfg(feature = "fr")]
#[test]
fn the_longest_symbol_wins() {
    assert_refused(&[
        ("12,50 $\u{a0}US", "CAD", "fr-CA"),
        ("12,50 $\u{a0}AU", "CAD", "fr-CA"),
        ("12,50 $\u{a0}AU", "USD", "fr-CA"),
        ("12,50 $\u{a0}US environ", "CAD", "fr-CA"),
        ("environ 12,50 $\u{a0}HK", "CAD", "fr-CA"),
    ]);
    assert_read(&[
        ("12,50 $\u{a0}US", "USD", "fr-CA", "12.50"),
        ("12,50 $\u{a0}US environ", "USD", "fr-CA", "12.50"),
        ("12,50 $", "CAD", "fr-CA", "12.50"),
        ("12,50 $", "USD", "fr-CA", "12.50"),
        // Intl has no such symbol in fr-CA
        ("12,50 $\u{a0}CA", "USD", "fr-CA", "12.50"),
    ]);
}

/// XAF's long name in Persian begins with XOF's symbol, `فرانک CFA`: a currency's own longer text
/// is not foreign, whatever part of it another currency's symbol is.
#[cfg(feature = "fa")]
#[test]
fn reads_its_own_name_that_begins_with_another_symbol() {
    assert_read(&[
        ("۱٫۰۰ فرانک CFA مرکز افریقا", "XAF", "fa", "1"),
        ("-۱٬۲۳۴٫۰۰ فرانک CFA مرکز افریقا", "XAF", "fa-AF", "-1234"),
    ]);
}

/// A code beside a combining mark is next to a non-letter, as in ducat (`\p{L}`): Rust's
/// `is_alphabetic` takes Thai, Devanagari and Sinhala vowel signs for letters.
#[cfg(all(feature = "th", feature = "hi", feature = "en"))]
#[test]
fn sees_a_code_beside_a_combining_mark() {
    assert_refused(&[
        ("มีUSD 12.50", "EUR", "th"),
        ("12.50 USDิ", "EUR", "th"),
        ("रूUSD 12.50", "EUR", "hi"),
        ("12.50 DEMी", "INR", "hi"),
    ]);
    // a currency's own name that holds another's symbol (lei is RON's), and a symbol in words
    assert_read(&[
        ("1.00 Moldovan lei", "MDL", "en", "1.00"),
        ("US D x 12.50", "EUR", "en-US", "12.50"),
    ]);
}

/// A combining mark is no letter in the affix either: ducat refuses it as unexpected characters.
#[cfg(feature = "ne")]
#[test]
fn refuses_a_mark_where_ducat_has_no_letter() {
    let result = read(".नेरू+१२.५०MVRXCD", "USD", "ne-IN", &ParseOptions::new());
    assert!(matches!(result, Err(Error::Syntax(_))), "{result:?}");
}
