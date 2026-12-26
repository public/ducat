//! Amounts as people write them: ducat's `parse` and `parseMoney`, with the locale's separators,
//! group sizes and currency symbols from CLDR.

use alloc::borrow::Cow;
use alloc::collections::BTreeMap;
use alloc::string::String;
use alloc::vec::Vec;

use ducat::{AnyMoney, CurrencyCode, Rounding};

use crate::intl_currencies::{NAMED_CODES, SYMBOL_CODES};
use crate::locale::Locale;
use crate::pattern;
use crate::tables::{FIELD_SEPARATOR, Numbers};
use crate::unicode::{self, digit_value};
use crate::{Error, MAX_INPUT, SyntaxError};

/// Options of [`parse()`]: ducat's `ParseOptions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub struct ParseOptions {
    /// The scale of the result (default: the currency's exponent).
    pub scale: Option<u16>,
    /// How to round more decimals than the scale (default: they are an error).
    pub rounding: Option<Rounding>,
    /// Accept group separators in any position (`1.5` in de-DE is then 15.00).
    pub lenient: bool,
}

impl ParseOptions {
    /// The default options.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// With group separators accepted anywhere.
    #[must_use]
    pub const fn lenient(mut self) -> Self {
        self.lenient = true;
        self
    }
}

/// Options of [`parse_money`]: ducat's `ParseMoneyOptions`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub struct ParseMoneyOptions<'a> {
    /// The expected currency. It settles a symbol several currencies share (`$`, `kr`, `£`, `¥`),
    /// and text naming another currency is an error. With `lenient`, a bare number is read in it.
    pub hint: Option<CurrencyCode>,
    /// Your own meanings for symbols, which win over the locale's: `[("$", cad)]`.
    pub symbols: &'a [(&'a str, CurrencyCode)],
    /// The currencies to detect (default: every ISO 4217 currency with a minor unit).
    pub currencies: Option<&'a [CurrencyCode]>,
    /// Accept group separators anywhere, and a bare number when a `hint` is given.
    pub lenient: bool,
    /// The scale of the result (default: the currency's exponent).
    pub scale: Option<u16>,
    /// How to round more decimals than the scale (default: they are an error).
    pub rounding: Option<Rounding>,
}

/// Whether `ch` may stand around the number: letters, currency symbols, spaces, bidi marks, `.`,
/// parentheses and signs (ducat's `[\p{L}\p{Sc}\p{Z}\s\p{Cf}.()+\-−]`).
fn is_affix(ch: char) -> bool {
    unicode::is_letter(ch)
        || unicode::is_currency_symbol(ch)
        || unicode::is_space(ch)
        || unicode::is_format(ch)
        || matches!(ch, '.' | '(' | ')' | '+' | '-' | '−')
}

/// The patterns and separators `format` writes this currency with in the locale: its own where
/// CLDR gives the currency one (en-150's EUR), else the locale's.
struct CurrencyFormat {
    patterns: [&'static str; 2],
    /// The decimal pattern, in which `Intl` writes a long name's number (ml, mr group it in lakhs).
    decimal_pattern: &'static str,
    decimal: &'static str,
    group: &'static str,
}

impl CurrencyFormat {
    fn of(locale: &Locale, code: &str) -> Self {
        let numbers: &Numbers = locale.numbers();
        match locale.currency_format(code) {
            Some((pattern, decimal, group)) => Self {
                patterns: [pattern, pattern],
                decimal_pattern: numbers.decimal_pattern,
                decimal,
                group,
            },
            None => Self {
                patterns: [numbers.currency_pattern, numbers.accounting_pattern],
                decimal_pattern: numbers.decimal_pattern,
                decimal: numbers.decimal,
                group: numbers.group,
            },
        }
    }

    /// The decimal and group separators (`,` for a pattern without grouping, as ducat).
    fn separators(&self) -> (&'static str, &'static str) {
        let grouped = pattern::parse(self.patterns[0])
            .map(|pattern| pattern.grouping.is_some())
            .unwrap_or(false);
        (self.decimal, if grouped { self.group } else { "," })
    }

    /// The group sizes (primary, secondary) of the standard and accounting patterns and the
    /// long name's, as ducat reads them from formatting 1,234,567.5: (7, 7) without grouping.
    fn group_sizes(&self) -> Result<Vec<(usize, usize)>, Error> {
        let mut sizes = Vec::with_capacity(3);
        for source in self.patterns.into_iter().chain([self.decimal_pattern]) {
            let pattern = pattern::parse(source).map_err(|_| Error::MalformedData)?;
            let found = match pattern.grouping {
                Some((primary, secondary)) => (primary.min(7), secondary),
                None => (7, 7),
            };
            if !sizes.contains(&found) {
                sizes.push(found);
            }
        }
        Ok(sizes)
    }
}

/// Whether digit runs between group separators fit one of the sizes: a first run of 1 to
/// `secondary` digits, middle runs of `secondary`, a last run of `primary`. `middle` is the
/// length the middle runs share, `None` for none, `Some(None)` if they differ.
fn runs_fit(
    sizes: &[(usize, usize)],
    first: usize,
    middle: Option<Option<usize>>,
    last: usize,
) -> bool {
    sizes.iter().any(|&(primary, secondary)| {
        last == primary
            && (1..=secondary).contains(&first)
            && match middle {
                None => true,
                Some(run) => run == Some(secondary),
            }
    })
}

fn require_data(locale: &Locale, input: &str) -> Result<(), Error> {
    if input.len() > MAX_INPUT {
        return Err(Error::InputTooLong);
    }
    if !locale.has_data() {
        return Err(Error::NoLocaleData);
    }
    Ok(())
}

/// The first and last digit positions, by character.
fn digit_span(chars: &[char]) -> Result<(usize, usize), Error> {
    let first = chars.iter().position(|&ch| digit_value(ch).is_some());
    let last = chars.iter().rposition(|&ch| digit_value(ch).is_some());
    match (first, last) {
        (Some(first), Some(last)) => Ok((first, last)),
        _ => Err(Error::Syntax(SyntaxError::NoDigits)),
    }
}

/// The text the locale writes for `code` besides the number: the code, the symbol, the narrow
/// symbol and the long name in each plural form, longest first.
fn own_texts(locale: &Locale, code: &str) -> Vec<String> {
    let mut texts: Vec<String> = Vec::with_capacity(8);
    let mut add = |text: &str| {
        let text =
            text.trim_matches(|ch: char| ch.is_whitespace() || ch == '\u{a0}' || ch == '\u{202f}');
        if !text.is_empty() && !texts.iter().any(|known| known == text) {
            texts.push(String::from(text));
        }
    };
    add(code);
    add(crate::currency_symbol(code, locale, false));
    add(crate::currency_symbol(code, locale, true));
    // the plural forms ('0' to '5'), and the display name where there is no "other" form
    for tag in ['0', '1', '2', '3', '4', '5'] {
        if let Some(name) = locale.currency_field(code, |entry| entry.field(tag)) {
            add(name);
        }
    }
    if locale
        .currency_field(code, |entry| entry.field('5'))
        .is_none()
    {
        if let Some(name) = locale.currency_field(code, |entry| entry.field('d')) {
            add(name);
        }
    }
    texts.sort_by_key(|text| core::cmp::Reverse(text.len()));
    texts
}

/// What may stand beside a currency's own text: the affix's edge, a space, a bidi mark or a sign.
fn bounds(ch: Option<char>) -> bool {
    ch.is_none_or(|ch| {
        unicode::is_space(ch) || unicode::is_format(ch) || matches!(ch, '(' | ')' | '+' | '-' | '−')
    })
}

/// `side` with each of the currency's own texts that stands there as a whole blanked out, so that
/// it adds no sign and no digits. It keeps its length: every other character stays where it was.
fn without_own_texts(side: &str, texts: &[String]) -> String {
    let mut out = String::from(side);
    for text in texts {
        let mut from = 0;
        while let Some(found) = out[from..].find(text.as_str()) {
            let at = from + found;
            let end = at + text.len();
            if bounds(out[..at].chars().next_back()) && bounds(out[end..].chars().next()) {
                out.replace_range(at..end, &" ".repeat(text.len()));
                from = at + 1;
            } else {
                from = at + out[at..].chars().next().map_or(1, char::len_utf8);
            }
            if from > out.len() {
                break;
            }
        }
    }
    out
}

/// Whether the signs around the number make it negative: a minus that isn't inside a word, or
/// parentheses that enclose the number. A pair on one side is a remark; a parenthesis without its
/// partner is an error. A dot right after the number and the minuses right after it are the mark
/// for no cents (`CHF 12.-`), not a sign. `sides` are the prefix and suffix with the currency's
/// own texts blanked out, `written` the same as they stand in the text, byte for byte.
fn is_negative(sides: [&str; 2], written: [&str; 2]) -> Result<bool, Error> {
    const UNMATCHED: Error = Error::Syntax(SyntaxError::UnmatchedParenthesis);
    let mut negative = false;
    let mut open = 0_usize;
    // how many of the parentheses opened before the number are still open
    let mut around = 0;
    // where the suffix starts after the mark for no cents: ".-", ".--"
    let mark = written[1].strip_prefix('.').map_or(0, |dashes| {
        written[1].len() - dashes.trim_start_matches(['-', '−']).len()
    });
    for (index, (side, written)) in sides.into_iter().zip(written).enumerate() {
        let from = if index == 0 { 0 } else { mark };
        for (at, ch) in side.char_indices().skip_while(|&(at, _)| at < from) {
            match ch {
                '(' => open += 1,
                ')' => {
                    open = open.checked_sub(1).ok_or(UNMATCHED)?;
                    if open < around {
                        around = open;
                        negative = true;
                    }
                }
                '-' | '−' => {
                    let in_word = written[..at]
                        .chars()
                        .next_back()
                        .is_some_and(unicode::is_letter)
                        && written[at + ch.len_utf8()..]
                            .chars()
                            .next()
                            .is_some_and(unicode::is_letter);
                    negative |= !in_word;
                }
                _ => {}
            }
        }
        if index == 0 {
            around = open;
        }
    }
    if open > 0 {
        return Err(UNMATCHED);
    }
    Ok(negative)
}

/// Whether one side of the number is empty, or just the currency's symbol or code with spaces,
/// signs and separators around it: nothing to look up then.
fn is_plain_affix(side: &str, code: &str, symbol: &str) -> bool {
    let text = side.trim_matches(|ch: char| {
        unicode::is_space(ch)
            || unicode::is_format(ch)
            || matches!(ch, '(' | ')' | '+' | '-' | '−' | '.' | ',' | '٫')
    });
    text.is_empty() || ((text == code || text == symbol.trim()) && !text.contains(['-', '−', '(']))
}

/// Whether `Intl` names `code` as a currency in English (`USD`, `XAU`, `DEM`; not `ABC`): the
/// codes `parse` takes for a currency's.
fn named_code(code: &str) -> Option<&'static str> {
    NAMED_CODES
        .split_ascii_whitespace()
        .find(|&known| known == code)
}

/// The symbols one locale's data holds, for [`parse()`]'s check: what `Intl` has as a symbol or
/// narrow symbol of the currencies it lists, without spaces and bidi marks, but a symbol that is
/// just the code (it is read as a code).
///
/// Built in one walk of the locale and its parents, not by asking for each currency's symbol, and
/// without a string for each symbol. Each call builds its own.
struct SymbolTable {
    source: Locale,
    /// (symbol, code), also those a child locale overrides: [`SymbolTable::meanings`] asks.
    symbols: Vec<(Cow<'static, str>, &'static str)>,
}

impl SymbolTable {
    fn of(source: Locale) -> Self {
        let mut symbols = Vec::new();
        for entry in source.currency_entries() {
            let code = core::str::from_utf8(&entry.code).unwrap_or("");
            for field in entry.fields.split(FIELD_SEPARATOR) {
                if let Some(symbol) = field.strip_prefix(['s', 'n']) {
                    let symbol = normalized_symbol(symbol);
                    if symbol != code {
                        symbols.push((symbol, code));
                    }
                }
            }
        }
        Self { source, symbols }
    }

    /// The currencies `Intl` lists whose symbol or narrow symbol `piece` is here, some twice.
    fn meanings(&self, piece: &str) -> Vec<&'static str> {
        self.symbols
            .iter()
            .filter(|(symbol, _)| symbol == piece)
            .map(|&(_, code)| code)
            .filter(|&code| {
                SYMBOL_CODES
                    .split_ascii_whitespace()
                    .any(|known| known == code)
                    && [false, true].into_iter().any(|narrow| {
                        let symbol = crate::currency_symbol(code, &self.source, narrow);
                        normalized_symbol(symbol) == piece
                    })
            })
            .collect()
    }
}

/// The check of [`parse()`]: the text around the number may not name another currency. It holds
/// the symbol tables of the locale, then English's (US$, CA$, A$), each built on first use.
struct OtherCurrencies<'a> {
    locale: &'a Locale,
    /// The locale's table, then English's, as far as the build has them.
    tables: Vec<SymbolTable>,
    english: Option<Vec<Locale>>,
    /// The meanings found so far, by piece: a text can repeat a symbol a thousand times.
    found: BTreeMap<String, Vec<&'static str>>,
}

impl<'a> OtherCurrencies<'a> {
    const fn new(locale: &'a Locale) -> Self {
        Self {
            locale,
            tables: Vec::new(),
            english: None,
            found: BTreeMap::new(),
        }
    }

    /// The currencies a symbol means: in the locale's own table first, then in English's; the
    /// first table that knows it wins. A piece that has a meaning is looked up once.
    fn symbol_meanings(&mut self, piece: &str) -> &[&'static str] {
        if !self.found.contains_key(piece) {
            let meanings = self.look_up(piece);
            if meanings.is_empty() {
                return &[];
            }
            self.found.insert(String::from(piece), meanings);
        }
        &self.found[piece]
    }

    fn look_up(&mut self, piece: &str) -> Vec<&'static str> {
        if self.tables.is_empty() {
            self.tables.push(SymbolTable::of(*self.locale));
        }
        let mut index = 0;
        loop {
            let found = self.tables[index].meanings(piece);
            if !found.is_empty() {
                return found;
            }
            index += 1;
            if index == self.tables.len() {
                let english = self.english.get_or_insert_with(|| {
                    ["en", "en-CA"]
                        .into_iter()
                        .filter_map(|tag| Locale::new(tag).ok())
                        .filter(Locale::has_data)
                        .collect()
                });
                match english.get(index - 1) {
                    Some(&source) => self.tables.push(SymbolTable::of(source)),
                    None => return Vec::new(),
                }
            }
        }
    }

    /// Whether `piece` is a currency's code or symbol; an error if it isn't `currency`'s.
    fn is_named(&mut self, piece: &str, currency: &str) -> Result<bool, Error> {
        if piece.is_empty() {
            return Ok(false);
        }
        let is_capitals = piece.len() == 3 && piece.bytes().all(|byte| byte.is_ascii_uppercase());
        let (named, ours) = if is_capitals {
            let code = named_code(piece);
            (code.is_some(), code == Some(currency))
        } else {
            let meanings = self.symbol_meanings(piece);
            (!meanings.is_empty(), meanings.contains(&currency))
        };
        if named && !ours {
            return Err(Error::Syntax(SyntaxError::OtherCurrency));
        }
        Ok(named)
    }

    /// Fails if some two to four words of `side` are, with the spaces left out, a symbol that the
    /// tables give to other currencies only, though the currency's own text may be part of it
    /// (fr-CA writes USD `$ US`, and `$` alone is CAD's): the longest symbol wins.
    fn assert_no_longer(
        &mut self,
        side: &str,
        currency: &str,
        texts: &[String],
    ) -> Result<(), Error> {
        let is_sign = |ch: char| matches!(ch, '(' | ')' | '+' | '-' | '−');
        let split = |text: &str| -> Vec<String> {
            text.split(|ch: char| unicode::is_space(ch) || unicode::is_format(ch))
                .filter(|word| !word.is_empty())
                .map(String::from)
                .collect()
        };
        let own_words: Vec<Vec<String>> = texts
            .iter()
            .map(|text| split(text))
            .filter(|own| own.len() > 1)
            .collect();
        for run in side.split(is_sign) {
            let words = split(run);
            // where the currency's own texts of several words stand in the run, whole
            let mut own: Vec<(usize, usize)> = Vec::new();
            for text in &own_words {
                for at in 0..(words.len() + 1).saturating_sub(text.len()) {
                    if words[at..at + text.len()] == text[..] {
                        own.push((at, at + text.len() - 1));
                    }
                }
            }
            for from in 0..words.len().saturating_sub(1) {
                let mut joined = words[from].clone();
                for (to, word) in words.iter().enumerate().take(from + 4).skip(from + 1) {
                    joined.push_str(word);
                    // a run inside one of the currency's own texts is not foreign, even if part
                    // of it is another currency's symbol (XAF's Persian name begins with XOF's)
                    if own.iter().any(|&(start, end)| start <= from && to <= end) {
                        continue;
                    }
                    let found = self.symbol_meanings(&joined);
                    if !found.is_empty() && !found.contains(&currency) {
                        return Err(Error::Syntax(SyntaxError::OtherCurrency));
                    }
                }
            }
        }
        Ok(())
    }

    /// Fails if `side` of the number names a currency other than `currency`: a code or a symbol
    /// (`$` passes for any currency that uses it). A run between signs is tried whole, then each
    /// word of it, then the capital codes and the currency signs inside a word (`$USD`, `USD.`).
    fn assert_none(&mut self, side: &str, currency: &str) -> Result<(), Error> {
        let is_sign = |ch: char| matches!(ch, '(' | ')' | '+' | '-' | '−');
        for run in side.split(is_sign) {
            if self.is_named(&normalized(run), currency)? {
                continue;
            }
            for word in run.split(|ch: char| unicode::is_space(ch) || unicode::is_format(ch)) {
                if self.is_named(word, currency)? {
                    continue;
                }
                let chars: Vec<(usize, char)> = word.char_indices().collect();
                let mut at = 0;
                while at < chars.len() {
                    let (start, ch) = chars[at];
                    let is_code = ch.is_ascii_uppercase()
                        && (at == 0 || !unicode::is_letter(chars[at - 1].1))
                        && chars.get(at + 1..at + 3).is_some_and(|rest| {
                            rest.iter().all(|&(_, next)| next.is_ascii_uppercase())
                        })
                        && chars
                            .get(at + 3)
                            .is_none_or(|&(_, next)| !unicode::is_letter(next));
                    if is_code {
                        let end = chars.get(at + 3).map_or(word.len(), |&(end, _)| end);
                        self.is_named(&word[start..end], currency)?;
                        at += 3;
                    } else if unicode::is_currency_symbol(ch) {
                        self.is_named(&word[start..start + ch.len_utf8()], currency)?;
                        at += 1;
                    } else {
                        at += 1;
                    }
                }
            }
        }
        Ok(())
    }
}

/// Reads a locale-formatted amount in `currency`: ducat's `parse`. Currency symbols and codes,
/// spaces and bidi marks around the number are ignored (the currency is the argument, never guessed
/// from the text). Parentheses around the number (accounting style) make it negative, and so does a
/// minus sign (ASCII or U+2212) before or after it, unless it stands directly between two letters
/// (`pre-tax`), or after a dot that directly follows the number, where it means no cents
/// (`CHF 12.-`, `12.--`). A pair of parentheses on one side of the number is a remark and adds no
/// sign (`12.50 (incl. VAT)`); one without its partner is an error. The currency's own code,
/// symbol, narrow symbol or long name, as the locale writes it, counts as a whole and adds no sign,
/// whatever its characters (`S/` in es-PE, CLF's `Chilean units of account (UF)` in en). Inside the
/// number only digits (ASCII, Arabic-Indic, Persian, N'Ko, Devanagari, Bengali, Gurmukhi, Gujarati,
/// Oriya, Tamil, Telugu, Kannada, Malayalam, Thai, Lao, Tibetan, Myanmar, Khmer, Mongolian and
/// fullwidth), the group separator before the decimal separator, and one decimal separator are
/// allowed. Group separators must be where the locale puts them, unless `lenient`.
///
/// A currency code or symbol in the text that means another currency than `currency` is an error
/// (`£12.50` as EUR, `12.50 USD`, `$12,50` as TWD in de-DE); `lenient` doesn't relax that. A code
/// is three capital letters that `Intl` has an English name for (`USD`, `DEM`, `XAU`, not `ABC`), a
/// symbol one the locale's own table has for a currency `Intl` lists (else English's, in a build
/// with the `en` feature: `US$`, `CA$`), and one several currencies share (`$`, `kr`) passes when
/// `currency` is one of them. Words, lower-case codes, long currency names and signs no currency
/// has (`₿`) aren't checked. The longest symbol wins: two to four words, spaces left out, that are
/// a symbol of other currencies only (`$ US` in fr-CA is USD's, `$` alone CAD's) are refused,
/// unless they lie inside one of the currency's own texts (XAF's Persian name begins with XOF's
/// symbol), and a symbol Intl doesn't have (`$ CA` in fr-CA) is not looked for. The lists of codes
/// are built in, from `Intl` on Node 26 (ICU 78.3), so a build without `en` differs from ducat only
/// in English's symbols: `US$` and `CA$` are then known only where the locale's own table has them
/// (de-DE's `$` is the dollar, so `US$12,50` as EUR is refused through it all the same), and a text
/// with only such a symbol is read.
///
/// # Errors
///
/// [`Error::Syntax`] for text that isn't an amount, or that names another currency
/// ([`SyntaxError::OtherCurrency`]) or has a parenthesis without its partner
/// ([`SyntaxError::UnmatchedParenthesis`]); [`Error::NoLocaleData`] for a locale the
/// build has no data for; [`Error::InputTooLong`]; [`Error::Money`] with
/// [`ducat::Error::Rounding`] for more decimals than the scale without `rounding`.
pub fn parse(
    input: &str,
    currency: CurrencyCode,
    locale: &Locale,
    options: &ParseOptions,
) -> Result<AnyMoney, Error> {
    parse_text(input, currency, locale, options, true)
}

/// [`parse()`]; `parse_money` has settled the currency from the text already and reads it
/// unchecked (`check_currency` false: the caller's `symbols` and `currencies` may give a code or
/// symbol a meaning the check doesn't know).
fn parse_text(
    input: &str,
    currency: CurrencyCode,
    locale: &Locale,
    options: &ParseOptions,
    check_currency: bool,
) -> Result<AnyMoney, Error> {
    require_data(locale, input)?;
    let currency_format = CurrencyFormat::of(locale, currency.as_str());
    let (decimal, group) = currency_format.separators();
    let chars: Vec<char> = input.chars().collect();
    let (first, last) = digit_span(&chars)?;
    let written_prefix: String = chars[..first].iter().collect();
    let written_suffix: String = chars[last + 1..].iter().collect();
    let mut prefix = written_prefix.clone();
    let mut suffix = written_suffix.clone();
    // The currency's own code, symbol or name, as the locale writes it, stands for itself as a
    // whole and adds no sign: PEN's "S/" in es-PE, "(UF)" in CLF's English name. Looked up only
    // for affixes that are not just that symbol or code with spaces and signs around it (every
    // plain "€12.50" skips it), and then the text left is checked for another currency's code or
    // symbol.
    let own_symbol = crate::currency_symbol(currency.as_str(), locale, false);
    if !is_plain_affix(&prefix, currency.as_str(), own_symbol)
        || !is_plain_affix(&suffix, currency.as_str(), own_symbol)
        || !prefix.chars().chain(suffix.chars()).all(is_affix)
    {
        let texts = own_texts(locale, currency.as_str());
        let mut others = OtherCurrencies::new(locale);
        if check_currency {
            others.assert_no_longer(&prefix, currency.as_str(), &texts)?;
            others.assert_no_longer(&suffix, currency.as_str(), &texts)?;
        }
        prefix = without_own_texts(&prefix, &texts);
        suffix = without_own_texts(&suffix, &texts);
        if check_currency {
            others.assert_none(&prefix, currency.as_str())?;
            others.assert_none(&suffix, currency.as_str())?;
        }
    }
    if !prefix.chars().chain(suffix.chars()).all(is_affix) {
        return Err(Error::Syntax(SyntaxError::UnexpectedCharacters));
    }
    let negative = is_negative([&prefix, &suffix], [&written_prefix, &written_suffix])?;
    let group_char = {
        let mut group_chars = group.chars();
        match (group_chars.next(), group_chars.next()) {
            (Some(ch), None) => Some(ch),
            _ => None,
        }
    };
    let group_is_space = group_char.is_some_and(unicode::is_space);
    let group_is_apostrophe = matches!(group_char, Some('\'' | '’'));
    let decimal_char = {
        let mut decimal_chars = decimal.chars();
        match (decimal_chars.next(), decimal_chars.next()) {
            (Some(ch), None) => Some(ch),
            _ => None,
        }
    };
    let is_group = |ch: char| {
        Some(ch) == group_char
            || (group_is_space && unicode::is_space(ch))
            || (group_is_apostrophe && matches!(ch, '\'' | '’'))
            || ch == '٬'
    };
    let mut out = String::with_capacity(chars.len() + 3);
    if negative {
        out.push('-');
    }
    let mut seen_decimal = prefix.ends_with(decimal);
    if seen_decimal {
        out.push_str("0.");
    }
    let mut separators = 0_usize;
    let mut first_run = 0;
    let mut middle: Option<Option<usize>> = None;
    let mut last_run: Option<usize> = None;
    let mut run = 0;
    for &ch in &chars[first..=last] {
        if let Some(digit) = digit_value(ch) {
            out.push(char::from_digit(digit, 10).unwrap_or('0'));
            run += 1;
        } else if Some(ch) == decimal_char || ch == '٫' {
            if seen_decimal {
                return Err(Error::Syntax(SyntaxError::MultipleDecimalSeparators));
            }
            seen_decimal = true;
            out.push('.');
            last_run = Some(run);
        } else if is_group(ch) {
            if seen_decimal {
                return Err(Error::Syntax(SyntaxError::GroupAfterDecimal));
            }
            if separators == 0 {
                first_run = run;
            } else {
                middle = match middle {
                    None => Some(Some(run)),
                    Some(Some(length)) if length == run => Some(Some(length)),
                    Some(_) => Some(None),
                };
            }
            separators += 1;
            run = 0;
        } else {
            return Err(Error::Syntax(SyntaxError::UnexpectedCharacter));
        }
    }
    if separators > 0 && !options.lenient {
        let last_run = last_run.unwrap_or(run);
        // a single separator has no middle runs; with two, the run between them is the middle
        let middle = if separators == 1 { None } else { middle };
        if !runs_fit(&currency_format.group_sizes()?, first_run, middle, last_run) {
            return Err(Error::Syntax(SyntaxError::MisplacedGroups));
        }
    }
    let scale = options
        .scale
        .unwrap_or_else(|| u16::from(currency.exponent()));
    AnyMoney::parse_at(
        &out,
        currency,
        scale,
        options.rounding.unwrap_or(Rounding::Unnecessary),
    )
    .map_err(Error::Money)
}

/// `text` without spaces, separators and bidi marks, as ducat compares symbols.
fn normalized(text: &str) -> String {
    text.chars()
        .filter(|&ch| !(unicode::is_space(ch) || unicode::is_format(ch)))
        .collect()
}

/// [`normalized`] for a symbol of the data, borrowed where only its ends have anything to drop.
fn normalized_symbol(symbol: &'static str) -> Cow<'static, str> {
    let dropped = |ch: char| unicode::is_space(ch) || unicode::is_format(ch);
    let trimmed = symbol.trim_matches(dropped);
    if trimmed.contains(dropped) {
        Cow::Owned(normalized(trimmed))
    } else {
        Cow::Borrowed(trimmed)
    }
}

fn is_separator_piece(piece: &str) -> bool {
    matches!(piece, "" | "." | "," | "٫")
}

/// What `parse_money` detects from: the candidates, the caller's symbols, and the locales whose
/// symbols are read (the locale's own, then English's, which many texts use: US$, CA$, A$).
struct Detector<'a> {
    options: &'a ParseMoneyOptions<'a>,
    sources: Vec<Locale>,
}

impl Detector<'_> {
    fn is_candidate(&self, code: &str) -> bool {
        match self.options.currencies {
            None => CurrencyCode::iso(code).is_ok(),
            Some(list) => list.iter().any(|candidate| candidate.as_str() == code),
        }
    }

    fn code(&self, code: &str) -> Option<CurrencyCode> {
        if let Some(list) = self.options.currencies {
            if let Some(found) = list.iter().find(|candidate| candidate.as_str() == code) {
                return Some(*found);
            }
        }
        CurrencyCode::iso(code).ok()
    }

    /// The currencies one piece of affix text can mean, sorted; empty if it isn't a currency.
    fn meanings(&self, piece: &str) -> Vec<CurrencyCode> {
        let is_code = piece.len() == 3 && piece.bytes().all(|byte| byte.is_ascii_uppercase());
        if is_code && self.is_candidate(piece) {
            return self.code(piece).into_iter().collect();
        }
        for &(symbol, code) in self.options.symbols {
            if normalized(symbol) == piece {
                return alloc::vec![code];
            }
        }
        for source in &self.sources {
            let mut found: Vec<CurrencyCode> = CurrencyCode::iso_codes()
                .filter(|code| {
                    let code = code.as_str();
                    [false, true].into_iter().any(|narrow| {
                        let symbol = normalized(crate::currency_symbol(code, source, narrow));
                        !symbol.is_empty() && symbol != code && symbol == piece
                    })
                })
                .filter(|code| self.is_candidate(code.as_str()))
                .filter_map(|code| self.code(code.as_str()))
                .collect();
            if !found.is_empty() {
                found.sort_by(|left, right| left.as_str().cmp(right.as_str()));
                found.dedup();
                return found;
            }
        }
        Vec::new()
    }
}

/// Reads a formatted amount and detects its currency from the text: ducat's `parseMoney`. It
/// never guesses: it reads ISO codes (uppercase, among `currencies`) and symbols that mean one
/// currency in the locale (or in English: US$, CA$, A$); a symbol several currencies share needs
/// a `hint` or a `symbols` entry. The number is then read as [`parse()`] reads it.
///
/// English's symbols are read only in a build with the `en` feature.
///
/// # Errors
///
/// [`Error::Syntax`] for no currency in the text (unless a `hint` and `lenient` are given),
/// another currency than the `hint`, two currencies, text around the number that isn't a
/// currency, a shared symbol without a `hint`, or what [`parse()`] refuses; [`Error::NoLocaleData`];
/// [`Error::InputTooLong`]; [`Error::Money`] as [`parse()`].
pub fn parse_money(
    input: &str,
    locale: &Locale,
    options: &ParseMoneyOptions<'_>,
) -> Result<AnyMoney, Error> {
    require_data(locale, input)?;
    let chars: Vec<char> = input.chars().collect();
    let (first, last) = digit_span(&chars)?;
    let mut sources = alloc::vec![*locale];
    for tag in ["en", "en-CA"] {
        if let Ok(english) = Locale::new(tag) {
            if english.has_data() {
                sources.push(english);
            }
        }
    }
    let detector = Detector { options, sources };
    let is_sign = |ch: char| matches!(ch, '(' | ')' | '+' | '-' | '−');
    let mut pieces: Vec<String> = Vec::new();
    for side in [&chars[..first], &chars[last + 1..]] {
        let side: String = side.iter().collect();
        for run in side.split(is_sign) {
            let whole = normalized(run);
            if is_separator_piece(&whole) {
                continue;
            }
            if detector.meanings(&whole).is_empty() {
                pieces.extend(
                    run.split(|ch: char| unicode::is_space(ch) || unicode::is_format(ch))
                        .filter(|piece| !is_separator_piece(piece))
                        .map(String::from),
                );
            } else {
                pieces.push(whole);
            }
        }
    }
    let mut detected: Option<CurrencyCode> = None;
    for piece in &pieces {
        let meanings = detector.meanings(piece);
        let currency = match meanings.as_slice() {
            [] => return Err(Error::Syntax(SyntaxError::NotACurrency)),
            [only] => *only,
            several => match options.hint {
                Some(hint) if several.iter().any(|code| code.as_str() == hint.as_str()) => hint,
                _ => return Err(Error::Syntax(SyntaxError::AmbiguousSymbol)),
            },
        };
        if detected.is_some_and(|found| found.as_str() != currency.as_str()) {
            return Err(Error::Syntax(SyntaxError::TwoCurrencies));
        }
        detected = Some(currency);
    }
    let currency = match (detected, options.hint) {
        (None, Some(hint)) if options.lenient => hint,
        (None, _) => return Err(Error::Syntax(SyntaxError::NoCurrency)),
        (Some(found), Some(hint)) if found.as_str() != hint.as_str() => {
            return Err(Error::Syntax(SyntaxError::NotTheHint));
        }
        (Some(found), _) => found,
    };
    let number_options = ParseOptions {
        scale: options.scale,
        rounding: options.rounding,
        lenient: options.lenient,
    };
    parse_text(input, currency, locale, &number_options, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::collections::{BTreeMap, BTreeSet};

    /// A table finds what asking for each listed currency's symbol finds, in every built locale.
    #[test]
    fn the_symbol_table_finds_every_listed_currencys_symbol() {
        for name in crate::locales() {
            let Ok(locale) = Locale::new(name) else {
                continue;
            };
            let mut expected: BTreeMap<String, BTreeSet<&str>> = BTreeMap::new();
            for code in SYMBOL_CODES.split_ascii_whitespace() {
                for narrow in [false, true] {
                    let symbol = normalized(crate::currency_symbol(code, &locale, narrow));
                    if !symbol.is_empty() && symbol != code {
                        expected.entry(symbol).or_default().insert(code);
                    }
                }
            }
            let table = SymbolTable::of(locale);
            // every symbol the data holds, also the overridden and the unlisted currencies'
            let pieces: BTreeSet<&str> = table
                .symbols
                .iter()
                .map(|(symbol, _)| &**symbol)
                .chain(expected.keys().map(String::as_str))
                .filter(|piece| !piece.is_empty())
                .collect();
            for piece in pieces {
                let found: BTreeSet<&str> = table.meanings(piece).into_iter().collect();
                let expected = expected.get(piece).cloned().unwrap_or_default();
                assert_eq!(found, expected, "{name} {piece:?}");
            }
        }
    }

    /// The lists are what `scripts/gen-rust-intl-currencies.mjs` wrote: sorted, no repeats.
    #[test]
    fn the_lists_are_sorted_codes() {
        for list in [SYMBOL_CODES, NAMED_CODES] {
            let codes: Vec<&str> = list.split_ascii_whitespace().collect();
            assert!(codes.windows(2).all(|pair| pair[0] < pair[1]));
            assert!(
                codes
                    .iter()
                    .all(|code| code.len() == 3
                        && code.bytes().all(|byte| byte.is_ascii_uppercase()))
            );
        }
        assert_eq!(SYMBOL_CODES.split_ascii_whitespace().count(), 162);
        assert_eq!(NAMED_CODES.split_ascii_whitespace().count(), 307);
    }

    /// `Intl`'s currencies are not ISO 4217's: where they differ, the symbols `parse` looks for are
    /// `Intl`'s, so `лв.` is BGN's in bg and `kn` HRK's in hr, where ISO has dropped both.
    #[test]
    fn the_symbol_list_is_intls_not_isos() {
        let iso: Vec<String> = CurrencyCode::iso_codes()
            .map(|code| String::from(code.as_str()))
            .collect();
        let intl: Vec<&str> = SYMBOL_CODES.split_ascii_whitespace().collect();
        let only_intl: Vec<&str> = intl
            .iter()
            .copied()
            .filter(|code| !iso.iter().any(|known| known == code))
            .collect();
        let only_iso: Vec<&str> = iso
            .iter()
            .map(String::as_str)
            .filter(|code| !intl.contains(code))
            .collect();
        assert_eq!(
            only_intl,
            ["ANG", "BGN", "CUC", "HRK", "SLL", "XDR", "XSU", "ZWL"]
        );
        assert_eq!(
            only_iso,
            [
                "BOV", "CHE", "CHW", "CLF", "COU", "MXV", "USN", "UYI", "UYW", "VED", "XAD"
            ]
        );
    }

    /// A code is one `Intl` has an English name for: those of CLDR 48's English, which is what
    /// the build's `en` data holds (`Intl` and CLDR 48 agree on every code).
    #[cfg(feature = "en")]
    #[test]
    fn named_codes_are_the_codes_english_names() {
        let english = Locale::new("en").unwrap();
        for a in b'A'..=b'Z' {
            for b in b'A'..=b'Z' {
                for c in b'A'..=b'Z' {
                    let code = String::from_utf8(alloc::vec![a, b, c]).unwrap();
                    assert_eq!(
                        crate::currency_name(&code, &english).is_some(),
                        named_code(&code).is_some(),
                        "{code}"
                    );
                }
            }
        }
    }
}
