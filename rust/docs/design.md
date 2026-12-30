# ducat-rs: design

A Rust port of [@ducatjs/money](https://github.com/public/ducat). It's idiomatic Rust with ducat's feature set,
verified against ducat's language-neutral conformance suite (`@ducatjs/money-spec`, in ducat's `spec/`).

Status: milestones 1 to 7 are done: milestones 1 to 3 (the core, allocation and cash, tax, `Fixed`, `ExactMoney` and
`Rate`), milestone 4 (`finance`, and `excel` for the functions named after Excel's, as in ducat), and milestones 5 to 7
below. Milestone 8 (fuzzing) hasn't started.

### Milestone 5a: policies, pricing, tiers and math

Milestone 5a added rounding policies (`RoundingPolicy`, accepted wherever a mode is, as `impl Into<RoundingInput>`),
pricing, tiers and math, with their vectors in `spec/`.

### Milestone 5b: currency data

Milestone 5b added the currency data (numeric codes, historic codes, territories, crypto units, CLDR's cash
rules and `cash_policy`), generated from `data/` by `tests/it/currency_data.rs` with a drift check, as for ISO. The
ISO exponent, CLDR's display digits and the cash rules stay separate figures.

### Milestone 5c: payment processors

Milestone 5c added the payment processors, one feature and module each under `ducat::processors`, with their
tables generated from `data/` by `tests/it/processor_tables.rs` with a drift check. Integer amounts are `i64`, refused
beyond 2^53 − 1 on the way to the processor as in ducat, and read back whatever their size (ducat refuses only
unsafe JavaScript numbers there, and reads any `bigint`); the `from_*` constructors take a `CurrencyCode`, so only the `&str` lookups are
case-insensitive (Adyen's excepted).

### Milestone 5d1: rates, providers and bags

Milestone 5d1 extended `ducat::convert` to ducat's rates, providers and bags, still under the `convert` feature
(ducat ships the bag in its convert entry):
- **Times:** `Time` is a UTC day or a `UtcInstant` (UTC, to the millisecond), both `Copy`, on the crate-level `Date`
  that `finance` and `convert` share. A date is the start of its day as an `as_of`, an `available_at` or a lookup
  time, and the whole day as a `valid_until` (through 23:59:59.999Z). Parsing is strict: `YYYY-MM-DD`, or
  `YYYY-MM-DDTHH:MM[:SS[.sss]]` with `Z` or `±HH:MM`. ducat reads the same grammar strictly and also accepts a
  `Date` object ([#349](https://github.com/public/ducat/issues/349)).
- **No clock:** `is_expired(now)`, `is_available(at)` and strict validity (`ConvertOptions::valid_at`, ducat's
  `strictValidity`) take the time as an argument, so the library stays `no_std` and deterministic.
- **Rates:** `Rate<F, T>` wraps an `AnyRate`, which holds the metadata (`RateInfo`: source, timing, `RateType`,
  `RateQuote`) and `derived_from`. Derived rates follow ducat's rules for what they keep. A quote must describe its
  rate exactly (ducat #351), so `inverse()` stays infallible. Equality is by value; metadata isn't compared.
- **Rate text** now matches ducat's, a change from milestone 4: a decimal keeps its published digits only when its
  canonical form would drop trailing zeros (`1.10`), so `01.50` prints as `1.5`, and a rounded rate prints as its
  exact decimal (`1.10` rounded to 2 places is `1.1`).
- **Providers:** `RateProvider::rate(from, to, &RateQuery) -> Option<AnyRate>` takes `CurrencyCode`s, so a provider
  can be a trait object and `chain` can mix kinds as `BoxedProvider`s; `rate_of` and `Rate::lookup` are the
  lookups that must succeed (`Error::RateUnavailable`). `RateTable` (a base with a builder, or a list), `identity`,
  `reversed`, `via` and `from_fn` are the providers; `convert_through` on `Money` and `AnyMoney` converts through
  one.
- **Bags:** `MoneyBag` holds `AnyMoney` totals in first-seen order, with `exact_total`, `total` (rounded once),
  `sum_by_currency`, `comparator` and `sort_by_value`. ducat installs no bag methods on money, and neither does the
  port.
- **JSON:** under `serde`, rates serialize in ducat's `RateJSON` shape and order, and deserialize as `rateFromJSON`.
- **Snapshots are synchronous:** `Snapshots::at` takes `&mut self` and returns `&T`, so loads never overlap and the
  caller drives the async loader; a miss within the lookback is `Err(NoSnapshot { as_of })` (the day) where ducat
  throws `RateUnavailableError('*', '*', day)`.
- **Left out:** the rate-source parsers (milestone 5d2).

### Milestone 5d2: rate sources

Milestone 5d2 ported the rate-source parsers, one feature each (`ecb`, `boc`, `fed`, `boe`, `hmrc`, `history`,
`stripe-fx`, `adyen-fx`), under `ducat::convert`. They take `&str`, never fetch, return `Error::MalformedRates`
(ducat's `SyntaxError`) for a file they can't read, and give `RateTable`s with the metadata ducat attaches. The
fixtures live in `spec/fixtures/`, shared with ducat's tests, and `spec/vectors/convert/sources.json` checks both.
- **Publication times without time-zone data:** the ECB's 16:00 in Frankfurt and the Bank of Canada's 16:30 in Toronto
  use the EU rule (since 1996) and the North American one (since 2007) written out, which agree with tzdata for
  1999 to 2039; ducat reads them from `Intl`. `Publication` is `Unknown`, `Stated` or `Given(&dyn Fn(Date) -> Time)`,
  ducat's `false`, `true` and function.
- **Currency codes** in files are ISO 4217 codes or withdrawn ones (`CurrencyCode::historic`: CYP, VEB…). Any other
  code is skipped and listed in the table's `unknown()`, so a code new to ISO 4217 in a feed doesn't fail every parse
  that day; ducat keeps such a code as a currency of its own (it takes any string).
- **The ECB's XML** follows the Cube elements' nesting, as ducat does since #354: a day ends at its own closing tag,
  inner cubes may be self-closing or explicitly closed, and a self-closing `<Cube time='…'/>` isn't a day.
- **Decimals** a source is said to publish are 0 to 30, as ducat's `withDecimals` allows (`Error::InvalidDecimals`).
- **A small JSON reader** for Valet (no dependency): depth-limited, last repeated key wins in the first one's place,
  as `JSON.parse`.
- **Stripe's `exchange_rate`** is passed as the JSON number's text, not a float, so the library reads no float; it is
  read as ducat reads the number (at most 15 significant digits unless a safe integer).
- **Years 0 to 99** are refused in file dates, as ducat's `Date.UTC` check refuses them.
- **Left out:** Adyen's IANA `timeZone` option (it needs time-zone data; the TimeZone column's abbreviations and
  offsets are read; it came later, behind the `tz` feature: "Adyen's account time zone" below), and `src/fetch.ts`
  (milestone 7b's `ducat-fetch`).

### Milestone 5e: wire formats

Milestone 5e added `ducat::wire` (the default `wire` feature): `GoogleMoney`, `Iso20022Amount`, `MinorUnitAmount`
and `DineroObject`, plain structs with conversions to and from `Money` and `AnyMoney`, and with `serde` each in its
format's JSON shape. Malformed input is an error, never a rounding (`Error::InvalidWire`, `Error::Syntax` for ISO
20022 text). The readers take what the specs allow, as ducat does since #356: ProtoJSON's numbers or strings for
`units` and `nanos`, exponent form included, and `xs:decimal`'s leading sign and `-0`. ducat's rule that a `units`
*number* past 2^53 − 1 is refused is JavaScript's: serde reads JSON integers without loss, so the port has no such
rule. ISO 20022 has no XML in ducat (an amount is its attribute and text), so none here either. Currencies outside ISO 4217
have no registry to look up ([decision 2](#decisions-made-while-building-milestone-1)): a `Money<C>` reader reads `C::CODE` at its exponent, and `AnyMoney`'s
`from_*_with` readers take the currencies ducat's `defineCurrency` would have registered as an argument
(`wire::KnownCurrencies`: a code, a slice, or a resolver closure). ISO codes resolve first, then the caller's, then
the withdrawn table, so a withdrawn code held at another exponent is the caller's.

### Milestone 6a: words

Milestone 6a added amounts and numbers in words, in their own crate, `ducat-words`, so a program that wants only words
never pulls in format and parse data (milestone 6c's `ducat-format`). It is ducat's own RBNF interpreter
over CLDR's rule text (`data/rbnf/*.txt`, CLDR 49, embedded by `tests/it/rules.rs` with a drift check, without its comment
lines as ducat's generator drops them), one feature per language: `en` (4,081 bytes of rules), `de` (8,506), `fr`
(4,312), `es` (5,829), `it` (11,871), `nl` (2,284), `pt` (4,676), about 41 KB in all, so every language is a default. Values are `i128` within ±(2^63 − 1), ICU's range;
recursion is bounded, so adversarial rule text is an error, not a stack overflow. Plural rules (cardinal and ordinal),
the digit grouping of numbers the rules write as digits (separator and minimum grouping digits), and the word for "and"
come from the CLDR 48 snapshot (`data/cldr/`), generated into `src/cldr.rs` by `tests/it/cldr.rs` with a drift check, as the
rule text is; ducat reads them from `Intl`, CLDR 48 on Node 24. The rule text is CLDR 49 and these values
CLDR 48, the release ducat's `Intl` carries. `amount_in_words` takes the currency's names from the caller, as both take the minor unit's,
or, with the feature `cldr-names`, CLDR 48's (below).

#### Currency names in words

ducat's `amountInWords` takes the currency's name, its plural form and its place next to the number from the runtime's
`Intl` (a currency format with `currencyDisplay: 'name'`, its digits replaced by the words), so the text follows that
runtime's CLDR data and build: ICU 78.3 puts U+00A0 before a name in fr-CA, Deno 2.9.8's data a space (spec/README.md,
"Runtime divergences"). `ducat-words` has no `Intl`. The caller can pass the names (`AmountInWordsOptions::new`, with
`UnitNames`: `other`, with `one` and `many` where they differ), or, with the feature `cldr-names` (not a default),
take CLDR 48's (`AmountInWordsOptions::default()`, `currency: None`; `ducat_words::currency_names`). Either way the
name follows the number after a plain space (for the seven languages CLDR 48's `unitPattern` is `{0} {1}`, which the
generator checks), in the plural category CLDR 48's rules give (`src/cldr.rs`), else `other`.

- **Data:** `tests/it/cldr.rs` also generates `src/names.rs` from `data/cldr/main/<language>/currencies.json`, with a
  drift check, as it does `src/cldr.rs`: for each language a table sorted by code of `other`
  (`displayName-count-other`, else `displayName`), and `one` and `many` where CLDR has them and they differ from
  `other` (two, few and zero aren't categories of the seven languages; the generator refuses one that is). CLDR 48 has
  no `many` name in these languages, so a million euros in es, fr, it and pt is `other`'s, as ICU falls back. The
  languages inherit their names from root, which has none (the generator checks). Each table is behind its language's
  feature too, so `cldr-names` with `en` alone carries English names only (about 300 currencies a language, some
  30 KB of text each).
- **Why not reuse `ducat-format`'s tables, or a crate of their own:** `ducat-format`'s names are spread through the
  locale tables of its 430 locales (as differences from each parent, in the same records as symbols and patterns), so
  depending on it, even for names alone, would pull its data and locale features in. A small shared crate
  (`ducat-cldr-names`) would hold the same 2,000 entries `src/names.rs` does: `ducat-format` couldn't use it without
  reshaping its per-locale inheritance (it needs every locale's names, not seven languages'), so it would remove no
  duplication, and it would add a crate to build, publish and license. Generating into `ducat-words` keeps one
  regeneration (`data/cldr/README.md`), one source snapshot for both crates, and nothing new to publish; the cost is
  that the seven languages' names exist in both crates' generated files.
- **Lookup:** the code is read as `Intl` reads it, three ASCII letters in either case (`btc` is `BTC`). A three-letter
  code CLDR doesn't name in the language is written as the code, upper-cased (`two XBT`), as `Intl` writes it; a code
  that isn't three letters (`USDC`) is `Err(NoCurrencyNames)`, ducat's `RangeError`, as is `currency: None` in a build
  without `cldr-names` or without the language's feature.
- **Checked against ducat:** every currency CLDR 48 or Node 24's `Intl.supportedValuesOf('currency')` names, plus
  unknown, lower-case and longer codes (315 codes), at 0, 1, 2, 21, 101, a million, two million, a million and one,
  three billion and four fractional amounts, in the seven languages: 28,189 amounts, compared with the built
  `amountInWords` on Node 24 (ICU 78.3). All agree: where ICU puts a currency's own pattern inside the long name
  (ITL in `it`: `ITL un lire italiane`), ducat drops the symbol or code before the number ([ducat#400](https://github.com/public/ducat/issues/400)) and writes `un lire italiane`, as the crate does. `scripts/words-names-cases.mjs` writes the cases and
  `tests/it/names.rs`' ignored `matches_ducat_on_node` compares them (`data/cldr/README.md`); the test keeps a spread
  of them that runs every time.

The words still differ from ducat where the caller's names aren't CLDR's and where a runtime's data isn't CLDR 48 (or
isn't ICU's build of it); the words vectors (`words.spellOut`) don't cover names. The core runner delegates `words.spellOut` to `ducat-words`' own spec test, which reads the same files
and runs every row; the MSRV is the core's, 1.85.

### Milestone 6c: format and parse

Milestone 6c added locale formatting and parsing, in their own crate, `ducat-format`, from CLDR 48's data and ducat's own
code, with no ICU. ICU4X was the plan; ducat chose otherwise because no ICU4X release carries CLDR 48.0 throughout
(`icu_decimal_data` 2.1.1 has 48.0, but `icu_experimental_data` only 48.1, 48.2.x and 49), and its currency formatter
is pre-1.0 experimental and re-rounds to CLDR's digits. ducat's TypeScript formats through the runtime's `Intl`, whose
ICU 78.3 carries CLDR 48, so the crate follows that release and ICU's shipped differences from it:

- **Data:** `tests/it/data.rs` generates `src/data.rs` (numbers, currency symbols, names and formats, unit patterns,
  plural rules, parents, default content and likely scripts of the 430 modern-coverage locales) and `src/icu.rs`
  (ICU 78.3's overrides: fr-CH's group, my's unit pattern) from `data/cldr/` and `data/icu/`, with a drift check, and
  the Cargo feature per language. `data/cldr/README.md` has the one regeneration that updates the spec, `ducat-words`
  and `ducat-format` together.
- **Engine:** a TR35 pattern parser and formatter over ducat's rounding (`to_scale`, no floats): every display and
  sign, `digits` and `rounding`, `Intl`'s fraction and significant digits and rounding increment, currency spacing,
  names by plural rule, and parts; `parse` and `parse_money` as ducat's. Input is bounded (`MAX_INPUT`, 1,024 bytes;
  patterns 256 characters) and nothing recurses.
- **ICU's data followed, not its code bugs:** a currency's own format (EUR in en-150, PTE in pt-PT) is used for every
  sign with a symbol, narrow symbol or code, with the separators of the locale that defines it, and the format of a
  locale's region's currency for currencies without one (en-NL writes USD as `US$1,234.50`), as ICU's data and symbols
  have it (`data/icu/README.md`). A name follows TR35 everywhere, by ducat's decision: the number, with the separators
  the symbol form uses for that currency in that locale, so `parse` reads it back, the decimal pattern's grouping (lakhs
  in ml, mr and or, as `Intl` writes them), and no symbol, in the
  unit pattern with the plural name (`1,234.50 euros` in en-150, `1,234.567 Kuwaiti dinars` and `1,234.50 euros` in
  en-NL, `1.234,50 euros` in en-AT); never the currency's own pattern or symbol, which ICU's code puts there and
  garbles at other scales (`KWD 1,234.56 Kuwaiti dinars7` on Node 24); ducat's TypeScript is to match (ducat#363).
- **Conformance:** the core runner delegates `format.money`, `parse.money` and `parse.detect` to `ducat-format`'s own
  spec test (8,388, 1,673 and 1,757 rows, all passing, the icu-overrides files included). Its proptests round-trip
  format and parse in every built locale and feed arbitrary tags, options, amounts and text to the public API.

#### Coverage

The crate has the locales CLDR rates modern: 430 (root, `und`, included) in 101 languages, a feature each (`full`
for all); `hi` also needs `en` (hi-Latn inherits en-IN), `ht` needs `fr`, `nb` and `nn` need `no`. The default set is
31 languages, 313 locales: those of ducat's vectors (ar, da, de, en, es, fa, fr, hi, it, ja, nl, pt, ru, sv, sw, th)
and the most spoken others (bn, fil, he, id, ko, mr, ms, pl, ta, te, tr, uk, ur, vi, zh). In a stripped release
binary the data costs about 1.23 MB for the default set and 3.42 MB for `full` (`examples/locales.rs`, which links
every built locale); root alone is nearly nothing. Of that, the `compact` feature's patterns are 31 KB (81 KB in
`full`) and the `numbering-systems` feature's data 21 KB (33 KB); both are default features, and without them the
default set is 1.18 MB. CI builds and tests root only and `en` only.

**The one difference from ducat's TypeScript:** Rust's set of locales is fixed when the crate is built; TypeScript
formats any locale its runtime's `Intl` knows. A tag the build lacks falls back by TR35 (dropping subtags down to
root): it still formats, and `Locale::has_data` is false, so parsing refuses it, as ducat refuses a locale `Intl` has
no data for.

A tag is resolved through CLDR's likely scripts first, so a region that writes another script finds that script's
locale. What Node 24 (ICU 78.3) and `ducat-format` resolve, checked in `tests/it/locale.rs` and `tests/it/runtime.rs`:

| tag | Node 24 | ducat-format data | has data | |
|---|---|---|---|---|
| `zh-TW` | zh-TW, Traditional (`2.00 歐元`) | `zh-Hant` | yes | same text |
| `zh-HK` | zh-HK, Traditional | `zh-Hant-HK` | yes | same text |
| `zh-CN` | zh-CN, Simplified | `zh-Hans` | yes | |
| `sr-Latn-RS` | sr-Latn-RS, Latin (`2,00 evra`) | `sr-Latn` | yes | same text |
| `sr-ME` | sr-ME, Latin | `sr-Latn-ME` | yes | same text |
| `en-Latn-US` | en | `en` | no | ducat's TypeScript refuses it for parsing too |
| `pa-PK` | pa-PK, Arabic script | `pa` (Gurmukhi) | no | pa-Arab isn't modern coverage |
| `uz-Arab`, `uz-AF` | uz-Arab, Arabic script | `uz` (Latin) | no | uz-Arab isn't modern coverage |

`Intl`'s fraction and significant digits and rounding increment round the decimal here, exactly, with ducat's rounding
kernel. Other known differences from ducat's TypeScript on Node, none of them in a vector: letters around a number are
Rust's `Alphabetic`, which takes some
combining vowel signs `\p{L}` doesn't; the four modern locales ICU doesn't ship (be-tarask, ca-ES-valencia, el-polyton,
ht) and nb-SJ have CLDR's data here, where `Intl` falls back; sr-Cyrl-ME's currency names are CLDR's Cyrillic ones,
not ICU's Latin; and pt-CV's names are written as TR35 has them (`1 234 567$88 dólares dos Estados Unidos`), where ICU
puts the region currency's own pattern and a symbol inside them (`1 234 567$88 US$ dólares dos Estados Unidos`), as it
did in the euro-country English locales before ducat#363. As in ducat since ducat#364, `parse` takes the expected currency's own code, symbol, narrow
symbol and long names (from the CLDR tables) as a whole beside the number, whatever their characters, and they add no
sign: PEN's `S/` in es-PE and CLF's `Chilean units of account (UF)` read back exactly, and anything else around the number
is still refused. It also takes a long name's number grouped in the decimal pattern, as `Intl` writes it (lakhs in ml, mr
and or).

#### Notation, numbering systems and locale matching

`FormatOptions::notation`, `compact_display` and `numbering_system`, a tag's `-u-nu-`, and `Locale::with_matcher`
are ECMA-402's `notation`, `compactDisplay`, `numberingSystem` and `localeMatcher` (parity item 15), from data
`trim-cldr.py` keeps: CLDR's short and long decimal and short currency compact patterns by magnitude and plural form,
and the symbols and patterns of every numbering system cldr-json gives a locale, with the digits of every numeric
system. The format vectors have 3,542 rows for them (18 locales, ar-EG, fa-IR, hi-IN, th-TH and bn among them), which
ducat's TypeScript passes on Node 24 and Bun and ducat-format passes here.

- **Rounding:** ECMA-402's `ComputeExponent`: the mantissa is rounded by the digit options, exactly, and scaled again if
  it rounds up to the next power of ten (`$999,999.99` is `$1.00M`). ducat always gives `Intl` its fraction digits (the
  amount's scale), so `Intl`'s compact default (at most two significant digits, `morePrecision`) never applies:
  `$1,234.50` is `$1.23K`, through ducat and here. A TypeScript caller can get the default only by passing
  `minimumFractionDigits: undefined` explicitly, which has no Rust counterpart, as for every other notation.
- **Which compact pattern, as ICU 78.3 chooses it** (ECMA-402 leaves the data to the implementation): a symbol or code
  takes CLDR's short currency patterns whatever `compactDisplay` (CLDR has no long ones), a name the decimal patterns of
  `compactDisplay` (short where a locale has no long ones); by the rounded value's magnitude (above the largest, the
  largest's: `$12,345,679T`), and the plural form of the mantissa as shown, CLDR's explicit `1` form only for a positive
  mantissa (fr's `mille yens japonais`, but `-1 millier yens japonais`: ICU's `i` keeps the sign); a `0` pattern (de's
  thousands, ja's) or a number below every pattern takes the standard pattern, accounting form included. A compact
  pattern's negative subpattern is used where it has one (sw's `elfu -1.23`), else the sign goes before it; it has no
  accounting form. Its text is the `compact` part, without the spaces and bidi marks around it (ICU's default
  ignorables), which are literals. A numbering system without compact patterns takes latn's.
- **Scientific and engineering notation** write the standard (or accounting) pattern with the mantissa and the
  locale's `exponential` symbol (`E`, `×10^`, `أس`), the minus sign and the exponent in the numbering system's digits;
  CLDR's `scientificFormats` aren't used by `Intl` and aren't kept.
- **A name's plural form**, as ICU chooses it: in compact notation the amount's, rounded as standard notation would
  (ICU picks it before it scales the number: fil's `1.23K euros` for 1234.56 but `1.23K euro` for 1234.50); in
  scientific notation the whole value's with CLDR's `e` operand. CLDR's rules exclude each other except with an
  exponent (fr's `one` and `many` both hold for `1E-3`): the first by name holds, as ICU's sorted rule table tests
  them, so `1E-3 euros`. ICU reads the operands of a value past 2^53 through a double (fil writes `1,234,568
  trilyon euro` for 1,234,567,890,123,456,789, whose last digit 9 would make it `euros`); ducat-format reads the exact
  digits, and the vectors have no such row.
- **Grouping:** compact notation groups as `min2` for `UseGrouping::Auto`. ECMA-402 defaults compact notation to
  `min2` and keeps an explicit `'auto'` as the locale's; V8 hands ICU no strategy for `'auto'`, so an explicit `'auto'`
  is `min2` on Node too, where JavaScriptCore (Bun) groups it as the locale does. `FormatOptions` can't tell an
  explicit `Auto` from the default, so it follows Node; the vectors have no explicit `'auto'` in compact notation.
- **Numbering systems:** every numeric CLDR system is supported for every locale, as ICU supports them (78 of them);
  an algorithmic one (`roman`, `jpan`), `native`, `traditio`, `finance`, an unknown or an upper-case name is ignored,
  a malformed one (not subtags of 3 to 8 letters and digits) is `Error::InvalidOptions`, `Intl`'s `RangeError`, read
  before the digit options. The option wins over `-u-nu-`; an unsupported option keeps the tag's keyword, as
  ECMA-402's `ResolveLocale` and JavaScriptCore do (V8 drops it: `th-TH-u-nu-thai` with `roman` is latn on Node; the
  vectors leave that pair out). A system takes the locale's data for it, else latn's symbols and patterns with its
  digits (TR35's fallback). **Known difference:** ICU's root has `arab` and `arabext` symbols and patterns that
  cldr-json doesn't carry (it writes a locale's data only for the systems the locale names), so a locale without its
  own data for them (en, de, th, ar's `arabext`) writes them here in latn's patterns and separators with Arabic-Indic
  digits (`-€١,٢٣٤,٥٦٧.٥٠` in en), where Node writes root's (`؜-١٬٢٣٤٬٥٦٧٫٥٠ €`). Every other numeric system on Node is
  latn's data with its digits, as here; the vectors use `arab` and `arabext` only where the locale has them (ar-EG,
  fa-IR).
- **Locale matching:** `LocaleMatcher::Lookup` and `BestFit` resolve alike, the resolution `Locale::new` has always
  done. ECMA-402 lets `"best fit"` be `"lookup"`, and V8 does exactly that: `node scripts/check-locale-matcher.mjs`
  formats every locale of CLDR's snapshot, alone, with an unknown region, with `-u-nu-latn` and with private use, and
  the aliases ICU maps to a script (`zh-TW`, `sr-ME`, `pa-PK`, `uz-AF`), with both values: 2,697 tags, all alike on
  Node 24 and on Bun. Node's `"lookup"` is ECMA-402's `LookupMatcher` over ICU's locales, whose aliases (`zh-TW`) load
  a script's data (`zh-Hant-TW`): the likely-script step, then dropping subtags, that `Locale::new` does, so a plain RFC
  4647 truncation over CLDR's names (`zh-TW` to `zh`, Simplified) would not match Node. The vectors' `localeMatcher`
  rows (both values, 11 tags with dropped subtags, default contents and extensions) pin it, and `tests/it/notation.rs`
  checks `zh-TW`. A `localeMatcher` name other than the two is `Intl`'s `RangeError` (`LocaleMatcher`'s `FromStr`).
- **Errors in `Intl`'s order:** ducat's own `TypeError`s first, then `localeMatcher`, `numberingSystem`, the currency
  options, `notation`, the digit options (their `TypeError` for an increment beside significant digits included),
  `compactDisplay` (checked whatever the notation), `useGrouping`, `signDisplay`. The enum options are typed here, so
  only `numbering_system` is checked by `format`; the conformance runner orders the names it can't express as `Intl`
  reads them.
- **Features:** `compact` (`Notation::Compact` exists only with it) and `numbering-systems` (without it, only a
  locale's default system is supported and others are ignored, as `Intl` ignores an unsupported one) are default
  features; see Coverage for their cost.
- **Runtimes:** Deno 2.9.8's `Intl` has older compact patterns for es, it, ar-EG, fa-IR, sw-KE and en-IN; notation
  canaries (`test/spec/intl-data.ts`) skip those locales' notation rows there, and only those.

### Milestone 7b: fetching rates

Milestone 7b added ducat's `./convert/fetch` entry (`src/fetch.ts`: `fetchEcb`, `fetchEcbRange`, `fetchBankOfCanada`,
`ECB_URLS`, `ECB_DATA_API`, `BANK_OF_CANADA_URL`, `FetchRatesError`) as its own crate, `ducat-fetch`, the only code
of the port that touches the network. It reuses `ducat::convert`'s `ecb` and `boc` parsers.

- **Layout:** `crates/ducat-fetch/src/` has `transport.rs` (`Request`, `Response`, the `Transport` trait,
  `TransportError`), `ecb.rs` and `boc.rs` (the sans-IO core and the blocking fetchers), `error.rs` (`FetchError`,
  `Feed`) and `ureq.rs` (`UreqTransport`, behind the `ureq` feature). The README is the crate's front page
  (`#![doc = include_str!]`), with the blocking, own-transport and async examples compiled as doctests.
- **Sans-IO core:** `ecb_request`, `ecb_range_requests` and `bank_of_canada_request` build the GETs (URL and query,
  `accept` header) exactly as `fetch.ts` does, checking the options first; `ecb_tables`, `ecb_range_tables` and
  `bank_of_canada_tables` turn a status and body into `RateTable`s with `fetch.ts`'s rules: the eurofxref file for
  `history`, `available_at` passed to the ECB parsers (Valet's parser keeps its default, `Stated`, as ducat passes
  none), the range's two requests (`detail=nodata` for DECIMALS, `detail=dataonly` for the observations, merged by
  `parse_ecb_sdmx_csv`'s `decimals`), a 404 for the range's data as no tables, and Valet's `recent=1`,
  `start_date` and `end_date`. `fetch_ecb`, `fetch_ecb_range` and `fetch_bank_of_canada` drive the core through a
  `&mut impl Transport`; any `FnMut(&str, &[(&str, &str)]) -> Result<Response, TransportError>` is one. There is no
  async API and no runtime: an async user calls the core around their own client (the README's example).
- **Errors:** `FetchError` is `#[non_exhaustive]`, `Display` (ducat's messages) and `std::error::Error` (with
  `source`): `Status { url, status }` is `FetchRatesError`; `Parse { url, source: ducat::Error }` is the
  `SyntaxError` with ` (from url)`; `Transport { url, source }` is the platform fetch's rejection;
  `InvalidCurrency`, `StartTooEarly`, `EndBeforeStart` and `EndWithoutStart` are the `RangeError`s ducat throws
  before any request. `TransportError` has a kind (`Timeout`, `Cancelled`, `Other`) and a boxed source.
- **Dependencies:** `ducat` (`default-features = false`, features `std`, `ecb`, `boc`); `ureq` 3, optional, the
  default `ureq` feature, with `default-features = false, features = ["rustls"]`. ureq's `rustls` feature is
  `rustls-no-provider` (rustls, rustls-pki-types), `_ring` (`rustls/ring`) and `rustls-webpki-roots` (the Mozilla
  roots compiled in), so rustls's provider is ring, not aws-lc-rs: no cmake, NASM or Go, only `cc` for ring's C and
  assembly. Not enabled: `gzip` (ureq's default), `brotli`, `charset`, `json`, `cookies`, `native-tls`,
  `platform-verifier`, `socks-proxy`. No tokio, reqwest or hyper. `cargo tree -p ducat-fetch -e normal` lists 25
  crates besides the two ducat crates (num-bigint, num-integer and num-traits through ducat; the rest through ureq:
  base64, http, bytes, itoa, httparse, log, percent-encoding, rustls, rustls-pki-types, rustls-webpki, ring,
  untrusted, getrandom, libc, cfg-if, once_cell, subtle, zeroize, ureq-proto, utf8-zero, webpki-roots); without
  `ureq`, only ducat's. ureq 3.5, ureq-proto and zeroize declare Rust 1.85 and the rest less, so the crate keeps the
  workspace's MSRV, 1.85.
- **Divergences from ducat:**
  - `signal`, `timeout` and `fetch` aren't options: cancellation and timeouts are the transport's, and the transport
    replaces `fetch`. `UreqTransport::new()` has ducat's 30-second default, as ureq's `timeout_global` (connection
    to last byte); `with_timeout(None)` is `timeout: 0`; `from_agent` takes the caller's `ureq::Agent`. ducat's
    `RangeError` for a negative or non-finite timeout can't arise (`Duration`).
  - `fetchEcbRange` starts both requests at once and aborts the other when one fails; `fetch_ecb_range` makes them
    one after the other, the series first, and doesn't make the second when the first fails. When both fail, ducat
    reports whichever failed first in time; the port reports the series' error.
  - Days are `ducat::convert::Date`, so ducat's `start must be a date` and `end must be a date` are the caller's
    `Date` parse error, and a JavaScript `Date`'s UTC day has no counterpart. `history` is the `EcbHistory` enum
    (`Daily`, `NinetyDays`, `All`) and `ECB_URLS` a struct (`daily`, `ninety_days`, `all`; `'90d'` isn't a Rust
    name). `availableAt`'s type check (`checkAvailableAt`) is the type system's.
  - Currencies are `&[&str]` checked as ducat checks them (three ASCII capitals), so a code ducat accepts the port
    accepts, whether or not ISO 4217 lists it.
  - The body is read as UTF-8 with replacement characters, as `Response.text()` does. `UreqTransport` limits it to
    64 MiB by default (`body_limit`; the full SDMX history is about 15 MB): ureq's own default is 10 MB.
  - No global fetch, so ducat's `No fetch available` error has no counterpart.
- **Tests:** `tests/it/fetch.rs` reads the fixtures ducat's fetch tests read (`spec/fixtures/ecb/eurofxref-daily.xml`,
  `ecb/eurofxref-hist-2d.xml`, `ecb-sdmx/exr-d-nodata.csv`, `ecb-sdmx/exr-d-dataonly.csv`,
  `boc/fx-rates-daily.json`) in place, through a fake transport that records each request; the URLs and headers are
  asserted as literals, byte for byte, and were checked against `fetch.ts` run under vitest with a recording fetch.
  `spec/vectors/` has no fetch area, so there is no spec test; a test fails if one appears. `tests/it/live.rs` calls the
  real endpoints through `UreqTransport` and is `#[ignore]`d: CI makes no requests.

### Milestone 7c, part 1: sqlx

Milestone 7c, part 1, added `ducat-sqlx`, money columns for sqlx 0.8: the counterpart of ducat's `./pg` and of the
column shapes `./drizzle/mysql` and `./drizzle/sqlite` (through `src/sql.ts`) store.

- **Layout:** `crates/ducat-sqlx`, with a feature per database, `postgres` (the default, as ducat's `./pg` is its own
  entry), `mysql` and `sqlite`, each enabling only the matching sqlx feature. The crate picks no runtime, TLS backend
  or macros; the application's sqlx does. Without a database feature it still has the database-neutral types and
  checks. Modules: `pg` (`postgres`), `mysql`, `sqlite`; the types are at the root.
- **Types** (no impls on `Money`/`AnyMoney` themselves: the orphan rule forbids them, and a column's shape is a choice):
  - `Decimal`: an exact NUMERIC/DECIMAL value, ducat's `Int` and a scale (at most `MAX_SCALE`, 1000), with no
    currency. Postgres NUMERIC, MySQL DECIMAL and SQLite TEXT decode to it; `to_money` keeps the scale (never below the
    exponent, as `parseMoneyComposite`), `to_money_at_exponent` reads as `decimalFromDriver` (trailing zeros only).
    Text is `-?[0-9]+(\.[0-9]+)?`, as `parseNumeric`.
  - `DecimalColumn<C>` and `MinorColumn<C>`: ducat's `moneyDecimal` and `moneyMinor`, a fixed currency in the type.
    Writes refuse money at another scale than the exponent (`checkIsoScale`) and minor units beyond ±(2^63 − 1).
  - `minor_units` (`minorToDriver`) and `DecimalColumnSize::fit` (`toNumeric`, with `checkDecimalSize` and
    `checkIntegerDigits`) for money whose currency is in another column, or a sized NUMERIC(p, s).
  - `pg::PgMoney<M>` (`M` is `AnyMoney` or `Money<C>`, through the sealed `MoneyValue`) and `pg::MoneyRecord` (the
    fields, currency unresolved, for custom currencies): the composite type `ducat_money (amount numeric, currency
    text)`, in Postgres's binary record format and its text (`toMoneyComposite` and `parseMoneyComposite`, ported
    with their quoting). `pg::money_type_sql` is `moneyTypeSql`. Array types (NUMERIC[], BIGINT[], `ducat_money[]`)
    come with each.
  - `Error`, `#[non_exhaustive]`: `NotANumber`, `Infinite`, `Malformed`, `UnexpectedType`, `OutOfRange`,
    `ScaleMismatch`, `CurrencyMismatch`, `UnknownCurrency`, `NullField`, the column-size errors and `Ducat`.
- **NUMERIC's binary format** is read and written in `pg::decode_numeric` and `pg::encode_numeric`, from the
  base-10000 digits, weight, sign and display scale straight to the decimal digits of `Int` and back: no float, no
  `rust_decimal` or `bigdecimal`, and not sqlx's own `PgNumeric` (crate-private, and its decoder panics on a
  truncated buffer). `NaN` and `±Infinity` (Postgres 14's signs) are refused; so are digits beyond 9999, a
  length that doesn't match the digit count, and non-zero digits the display scale would hide, which Postgres's
  `numeric_recv` truncates silently. Encoding writes Postgres's canonical form (no leading or trailing zero digits,
  zero as no digits). The text format is read too: the simple protocol (`sqlx::raw_sql`) returns text.
- **Strict readers, per database:** MySQL sends DECIMAL as text in both protocols; a FLOAT/DOUBLE or BIGINT
  UNSIGNED value is refused even through `try_get_unchecked`, because sqlx's integer decoding reads any eight bytes.
  SQLite types values, not columns, so each value's storage class is checked: sqlx would otherwise convert a REAL to
  text or truncate it to an integer.
- **Differences from ducat's TypeScript:** `AnyMoney` reads only ISO 4217 codes from the composite (custom codes
  aren't registered anywhere in the port; read a `MoneyRecord` and give its `CurrencyCode`, or use a
  `define_currency!` type); parameters are sent as the type named `ducat_money` (a composite of another name or
  schema still decodes, by its `(numeric, text)` fields); record text with a backslash before its closing
  parenthesis is refused, where `parseRecord` reads the `)` into the field (Postgres refuses it too); a NUMERIC
  display scale beyond 1000 is refused (ducat's limit; Postgres allows 16383).
- **Not in part 1:** the JSON column shapes (`moneyJson`, `jsonToDriver`), which need sqlx's `json` feature and
  serde; `exactTypes`, `parseArray` and `moneyTypeOids`, which configure node-postgres's text parsers and have no
  counterpart in sqlx (it decodes by type, and resolves type names itself).
- **sqlx quirk handled:** in the simple protocol sqlx leaves custom types unresolved and `PgTypeInfo::kind()` panics
  on them; `PgMoney`'s compatibility check never calls it on an unresolved type.
- **Tests** (`tests/it/`, one binary): the NUMERIC codec against hand-built wire bytes (0, −0, 2^63 ± 1, i128's limits,
  10^±1000, every scale 0 to 1000, trailing zeros, negative weights, malformed and special values), proptests with
  `ducat::testing` (round trips, an independent model of the digits, arbitrary bytes and text never panicking, the
  `toNumeric` property), the composite's text against `test/pg.test.ts`'s cases, SQLite in memory, and Postgres and
  MySQL against `DUCAT_PG_URL` and `DUCAT_MYSQL_URL` (skipped without them, failing without them when
  `DUCAT_REQUIRE_DB=1`), run in CI against the same digest-pinned postgres:18 and mysql:8.4 services as ducat's
  TypeScript database tests.
- **Dependencies (normal):** `ducat` (without default features, with `std`), and `sqlx` 0.8 with
  `default-features = false` and only `postgres`, `mysql` or `sqlite` as chosen. sqlx's `sqlite` feature builds
  SQLite from source (`libsqlite3-sys/bundled`, with a C compiler); sqlx's `sqlite-unbundled` isn't offered yet.
  Dev-dependencies: `ducat` with `iso` and `proptest`, `proptest`, `sqlx` with `runtime-tokio`, and `tokio` (`rt`,
  `macros`). sqlx 0.8.6 and every dependency it resolves to need Rust 1.85 at most, so the crate keeps the
  workspace's MSRV (CI checks it); sqlx 0.9 needs 1.94 and isn't used.

### Milestone 7c, part 2: the shared SQL core

Milestone 7c, part 2, first moved the database-library independent half of `ducat-sqlx` into an internal crate,
`crates/ducat-sql-core` (`publish = false`, depending on `ducat` alone, no sqlx or diesel), so that `ducat-diesel` shares
it instead of copying it:

- **What moved:** the exact decimal (units and scale) with its text grammar and `Display`, `to_money` and
  `to_money_at_exponent`; NUMERIC(p, s) sizes with `check_currency` and `fit` (`toNumeric`); `check_exponent_scale`
  (`checkIsoScale`); Postgres NUMERIC's base-10000 digits (`numeric::Numeric`, with `to_decimal` and `from_decimal`) and
  its binary format; the composite's binary record and text forms and `money_type_sql`. Those are the parts that have
  to be exactly right, and now have one implementation, tested through both crates' suites.
- **What can't move:** the public types. sqlx's `Type`/`Encode`/`Decode` and diesel's `ToSql`/`FromSql`/`AsExpression`
  can only be implemented for a crate's own types (the orphan rule), so `Decimal`, `DecimalColumnSize`,
  `DecimalColumn<C>`, `MinorColumn<C>`, `MoneyValue`, `MoneyRecord`, `PgMoney<M>` and `Error` stay in each crate.
  `Decimal` and `DecimalColumnSize` are newtypes over the core's (private fields, `Debug` unchanged), each crate's
  `Error` converts from the core's `Error`, and their docs and examples stay where users read them. `ducat-sqlx`'s
  public API is unchanged.
- **Why not duplicate:** the shells left in each crate are mostly documentation; the copied logic would have been the
  NUMERIC conversion, the decimal grammar, the size checks and the record parser, where a fix in one crate and not the
  other would make the two disagree on what a column holds.

### Milestone 7c, part 2: diesel

Milestone 7c, part 2, then added `ducat-diesel`, money columns for diesel 2: the diesel counterpart of `ducat-sqlx`,
with the same types, errors, checks, docs and test cases, on `ducat-sql-core`.

- **Layout:** `crates/ducat-diesel`, with `postgres` (the default), `mysql` and `sqlite`, each enabling the matching
  diesel backend. Modules `pg` (with `pg::sql_types::DucatMoney`), `mysql`, `sqlite`; the types are at the root and
  carry diesel's `AsExpression` and `FromSqlRow` derives: `Decimal` and `DecimalColumn<C>` as `Numeric` (and `Text`
  with `sqlite`), `MinorColumn<C>` as `BigInt`, `PgMoney<M>` and `MoneyRecord` as `DucatMoney`.
- **Backends without client libraries:** `postgres` is diesel's `postgres_backend` and `mysql` its `mysql_backend`,
  both pure Rust: the types and their `ToSql`/`FromSql`, no connection. diesel's `postgres` and `mysql` features would
  add `PgConnection` and `MysqlConnection`, which link libpq and libmysqlclient (or build them from source through
  pq-sys's and mysqlclient-sys's `bundled` options, not tried here); the application chooses those, or diesel-async's pure-Rust
  connections, and the crate works with either. `sqlite` is diesel's `sqlite` with `libsqlite3-sys/bundled`: SQLite
  built from source with a C compiler and no system library, as ducat-sqlx's `sqlite` (sqlx bundles too). The box
  this was built in has no libpq, no libmysqlclient and no SQLite development files, and every feature builds and
  tests there, so CI enables them all.
- **Postgres NUMERIC** goes through diesel's own `PgNumeric` (`diesel::pg::data_types`, public), converted exactly
  by `TryFrom` both ways through the core's base-10000 digits: never diesel's `numeric` feature (bigdecimal) nor
  `rust_decimal`. diesel 2.2's `PgNumeric` has no infinities (its reader refuses their signs with an error of its own)
  and ignores bytes after the digits, so `FromSql` checks the header first: `NaN`, `±Infinity`, a wrong length and a
  negative digit count are the crate's errors. `PgNumeric`'s digits are `i16`; a negative one is malformed. diesel
  reads Postgres in the binary format only, so there is no text path.
- **The composite:** `pg::sql_types::DucatMoney` is `#[diesel(postgres_type(name = "ducat_money"))]`, looked up by
  name on the `search_path`; `diesel print-schema` is pointed at it with `import_types` and
  `generate_missing_sql_type_definitions = false`. Writes use diesel's record support (`WriteTuple<(Numeric, Text)>`)
  cleanly. Reads don't: diesel 2.2's `FromSql` for `Record<...>` slices by the length a field claims and panics on a
  truncated record (a test shows it), and reports a NULL field as its generic unexpected-null error, so reads use the
  core's binary record reader, the one ducat-sqlx uses. Composites of another name read as `Record<(Numeric, Text)>`
  (where sqlx decodes them by their fields); arrays are diesel's.
- **Strict readers:** MySQL values are checked by their own type, whatever the schema claims: DECIMAL or a string for
  decimals; TINYINT to BIGINT, signed, for minor units, read in native order as diesel does, refusing FLOAT, DOUBLE,
  DECIMAL and the unsigned types (diesel's own integer reading truncates floats and indexes short buffers out of
  bounds). SQLite checks each value's storage class, as ducat-sqlx.
- **Errors:** `Error` has ducat-sqlx's variants. A read error reaches the caller as diesel's `DeserializationError`,
  whose box holds a `DeserializeFieldError` naming the field, whose `error` downcasts to `Error`; a write error as
  `SerializationError`, whose box downcasts to it.
- **Tests** (`tests/it/`, one binary): ducat-sqlx's cases, ported. NUMERIC against hand-built wire bytes through
  diesel's `FromSql` (`PgValue::new`) and its `RawBytesBindCollector`, so the bytes are the ones a connection sends,
  plus `PgNumeric` both ways; the composite's text, binary record, `ToSql` through `WriteTuple` with a stub metadata
  lookup, arrays, and diesel's own reader panicking; MySQL values built by hand (`MysqlValue::new`); proptests;
  SQLite in memory through diesel's `SqliteConnection`; Postgres and MySQL through diesel-async's
  `AsyncPgConnection` and `AsyncMysqlConnection` behind `DUCAT_PG_URL` and `DUCAT_MYSQL_URL`, run in CI's
  `sql-databases` job (formerly `sqlx-databases`) against the same services.
- **Dependencies (normal):** `ducat` (without default features, with `std`), `ducat-sql-core`, `diesel` 2.2
  (`default-features = false`; `postgres_backend`, `mysql_backend` or `sqlite` as chosen) and, with `sqlite`,
  `libsqlite3-sys` with `bundled` (`>=0.30, <0.41`: a `links` crate exists once in a build, so the range spans what
  diesel 2.2 to 2.4 accept and unifies with theirs). Dev-dependencies: `ducat` with `iso` and `proptest`, `proptest`,
  `diesel` with `i-implement-a-third-party-backend-and-opt-into-breaking-changes` (only for `PgValue::new`,
  `MysqlValue::new` and the bind collector's fields in the tests; diesel-async enables it anyway), `diesel-async`
  0.5 with `postgres` and `mysql` (tokio-postgres and mysql_async, pure Rust), and `tokio` (`rt`, `macros`).
- **MSRV:** diesel 2.2.12 and its dependencies need Rust 1.78 at most, so the crate keeps the workspace's 1.85 and the
  lockfile stays on diesel 2.2 (2.3 needs 1.86, 2.4 1.88). The requirement `2.2` admits them; the library was checked
  against diesel 2.4.0 outside the workspace and compiles unchanged.

### Adyen's account time zone (`tz`)

ducat's `adyenRate(row, { timeZone })` reads Creation Date in the account's IANA zone, summer time included, through
`Intl.DateTimeFormat`. The port has it behind `tz`, an optional feature of `ducat`, off by default:
`AdyenRateOptions { time_zone }` and `adyen_rate_with(row, options)` (`adyen_rate` is unchanged).
- **Data:** jiff 1.0.0 (`default-features = false`, `std` and `tzdb-bundle-always`), which embeds the IANA time zone
  database through jiff-tzdb (tzdb **2026f** in jiff-tzdb 1.0.0; public domain, listed in NOTICE). Zones are looked up
  only in `TimeZoneDatabase::bundled()`, never `jiff::tz::db()` or the host's zoneinfo, so a result depends neither
  on the machine nor on another crate in the build turning on jiff's `tzdb-zoneinfo`. The normal dependencies added
  are jiff, jiff-core and jiff-tzdb (the lockfile also lists jiff-static, portable-atomic and portable-atomic-util,
  which jiff declares for other targets and `cfg(any())`; none is built). A release binary reading one zone grows by
  about 333 KiB with `tz` on (492,712 to 833,680 bytes, stripped, x86_64 Linux), nearly all of it the tzdb.
- **Results follow the bundled tzdb's version,** not ducat's runtime's: a jiff-tzdb release with new rules changes
  them. `tests/it/adyen_tz.rs` pins the version (`jiff_tzdb::VERSION == "2026f"`), so a bump that changes it fails
  until someone re-checks the zones it changes and the docs. Node 24.22.2 (ducat's reference runtime) has tzdb 2026e;
  of the 4,634 cases `scripts/adyen-tz-cases.mjs --all` writes (every zone `Intl` lists, at midday in four years
  and around each 2026 clock change) one differs, America/Havana at 01:00 on 1 November 2026, which 2026f keeps on
  −04:00. The test lists it.
- **Only `std`:** `tz` implies `std` (jiff's cache of parsed zones). An alloc-only `tz` is a possible additive
  follow-up: jiff builds with `alloc` and the bundled tzdb, parsing a zone on each lookup.
- **Clock changes:** a wall time is resolved with `to_ambiguous_timestamp(dt).compatible()`, Temporal's
  `'compatible'`, which ducat's own algorithm matches since #402: a fold is the earlier instant, a gap the wall time
  pushed forward by the gap. jiff's instants end late on 9999-12-30, so the last hours of 9999 are resolved 400 years
  earlier (the calendar and a zone's rule repeat); an instant outside years 0 to 9999 is `Error::InvalidTime`, as for
  the TimeZone column, and 24:00 on 9999-12-31 in a zone ahead of UTC still resolves into 9999.
- **Names** are looked up case-insensitively, as `Intl`. `Intl` refuses the tzdb's `Factory` and jiff's
  `Etc/Unknown`, so the port does too.
- **Offsets** are what Node 24's `Intl.DateTimeFormat` takes as a `timeZone` (ES2024's offset time zones): a sign (`+`,
  `-` or U+2212) and `HH`, `HHMM` or `HH:MM`, to 23:59, used as a fixed offset. A one-digit hour, seconds, `Z`, a `UTC`
  or `GMT` prefix and spaces are refused, as `Intl` refuses them (the TimeZone column's own reading, which takes
  `UTC+1` and `GMT-0530`, is unchanged).
- **Errors:** a zone that is neither is `Error::UnknownTimeZone` (kind `Range`, ducat's `RangeError`), only when
  Creation Date has a valid time to read in it: ducat builds its formatter there, so a day-only, invalid or missing
  Creation Date never reaches the zone.

### Known gaps

Known gaps, to close later:
- Asynchronous loaders for `snapshots` and `snapshotsFrom` (their port is synchronous).
- Fuzzing (milestone 8).

The decisions in "Choices that are expensive to reverse" are the coordinator's, flagged to Alex for review.

## Parity decisions

Shapes [`parity.md`](parity.md) marks `divergent` or `not ported` in this section, and decisions it records:

- **Single rounding into another scale.** TS's public kernel `multiplyByRatioAtScale(minor, ratio, scaleShift, mode)`
  isn't public in Rust; the same single rounding is `Money::multiply` (or `AnyMoney::multiply`) with a
  `RoundingPolicy` that carries the target scale (`RoundingPolicy::new(mode).with_scale(s)?`), which rounds the product
  once, at `s`. `multiply` then `to_scale` would round twice. The failures differ: the TS kernel checks none of its
  arguments (any integer `scaleShift` works, including one to a negative or a past-1000 scale; a fractional or
  infinite shift is a native `RangeError` from `BigInt`, and `NaN` acts as 0), where the Rust target scale is a `u16`
  that `with_scale` refuses past `MAX_SCALE` with `Error::InvalidScale`. No path panics.
- **Two functions, not a `usage` field.** `currencyDigits(code, { usage })` is two functions: `cash_digits` for
  `'cash'` and `CurrencyCode::exponent` for `'standard'`.
- **Money is always formatted as its own currency.** `ducat-format` takes no `style`, `currency`, `unit` or
  `unitDisplay`: a `Money` formats as a currency amount in its own currency; formatting another code or style would
  drop or misstate the currency.
- **Floats only go out.** "No floats in arithmetic" still holds: no float is read back or computed with. `to_f64`
  and `to_minor_f64` (TS `toNumber`, `toMinorNumber` with `ToMinorF64Options::lossy`, `Fixed#toNumber`,
  `ExactMoney#toNumber`) are explicitly lossy, output-only conversions, documented "for display or interop only;
  never round-trip", and never called inside ducat: `rust/clippy.toml` disallows them across the workspace
  (`clippy::disallowed_methods`), and only their own tests opt out. Each is rounded once, bit for bit as ducat: a
  decimal amount is its exact decimal parsed with `str::parse::<f64>` (in `core`, correctly rounded, ties to even, as
  JavaScript's `Number` of the decimal string), with no float arithmetic on the way; an `ExactMoney` follows ducat's
  own algorithm (a 65- or 66-bit quotient with a sticky bit, converted once, then scaled by two exact powers of two),
  which also keeps ducat's second rounding below 2^−1022. Overflow is ±infinity, as `Number('1e400')`, not an error;
  `to_minor_f64` without `lossy` is `Err(Overflow)` past 2^53 − 1 minor units (ducat's `RangeError`), after
  `Err(Rounding)` for digits below the minor unit. A zero amount has no sign, so it is +0.0 at any scale; −0.0 comes
  only from a negative amount below the smallest subnormal (−1 at scale 400), as in ducat.
- **Exact amounts have no JSON form.** ducat's `ExactMoney#toJSON` always throws (`TypeError`: `ExactMoney has no
  JSON form; round() it to Money first`), and nothing reads one back, so there is no shape to port. `ExactMoney<C>`
  and `AnyExactMoney` implement neither `Serialize` nor `Deserialize` under `serde`: where ducat fails when
  `JSON.stringify` runs, here a value or struct holding one fails to compile. A total to be stored is rounded to
  `Money` first (`round`, or `to_money` where it is exact), as in ducat. Earlier notes proposed serde for exact
  amounts; it would be a JSON form ducat refuses.

- **Adyen's Creation Date.** `adyen_rate` takes ISO and historic codes only (`UnknownCurrency`), where ducat takes
  any string. Reading Creation Date matches ducat: a date with a time that isn't a real wall-clock time, a day
  alone that isn't real, or a UTC instant outside years 0 to 9999 is `Error::InvalidTime` (ducat's `RangeError`).
- **Adyen's account time zone.** `AdyenRateOptions::time_zone` refuses ICU's legacy three-letter IDs (`ACT`, `AET`,
  `AGT`, `ART`, `AST`, `BET`, `BST`, `CAT`, `CNT`, `CST`, `CTT`, `EAT`, `ECT`, `IET`, `IST`, `JST`, `MIT`, `NET`, `NST`,
  `PLT`, `PNT`, `PRT`, `PST`, `SST`, `VST`) and the removed `SystemV/` zones, `US/Pacific-New` and
  `Canada/East-Saskatchewan`, which ducat's `Intl` (ICU 78) accepts: they aren't in the tz database, and some would
  read differently from the TimeZone column. ICU's `IST` is Asia/Kolkata, where ducat's column reading leaves `IST`
  out as ambiguous (India, Ireland or Israel), and ICU's `PST` is America/Los_Angeles with summer time, where the
  column's `PST` is −08:00 all year. They are `Error::UnknownTimeZone`, ducat's error for an unknown zone; the IANA
  name (`Asia/Kolkata`) works in both. The tzdb's own `EST`, `MST`, `HST`, `CET`, `EET`, `MET`, `WET` and `EST5EDT`-style
  names are in the bundle and accepted. Offsets that include seconds (local mean time, Liberia before 1972) and
  years before 100 are exact in both (ducat's since #404).
- **Column and test-strategy shapes.** `DecimalColumn<C>` carries no size and checks only the scale: a sized
  NUMERIC/DECIMAL is checked with `DecimalColumnSize::check_currency` and `fit` (ducat's `moneyDecimal` checks the
  integer digits itself). Decimal text read from a column (SQLite TEXT, a MySQL string column) is held to
  `-?[0-9]+(\.[0-9]+)?`, where ducat reads it with `money()`, which also takes a `+` sign and an exponent.
  `parseBigInt` has no reader of its own: sqlx and diesel decode BIGINT as `i64`, and `Int`'s `FromStr`, which also
  takes a leading `+`, stands in for hand-read text. `Decimal`'s `FromStr` is `parseNumeric` returning a value, so text
  with more than 1000 decimals, which `parseNumeric` returns unchanged, is an error. The proptest strategies
  (`arb_currency`, `arb_money`) panic, with ducat's message, where ducat's arbitraries throw a `RangeError`: a strategy
  is built in test code, where a panic is the failure.

- **Rounding modes have one name each.** `Rounding` is an enum of ECMA-402's ten modes plus `Unnecessary`, with
  ECMA-402's names (`HalfExpand`, `HalfEven`, `Trunc`, `Expand`). ducat's `Rounding` object also spells them
  `HalfUp`, `HalfDown`, `Bankers`, `Up` and `Down`; Rust has no variant aliases, and a second name for a mode is a
  second thing to read in a match.
- **Sums start at the currency's exponent.** `Sum` for `Money<C>` and `AnyMoney::try_sum` fold from zero at the
  currency's exponent, so the result's scale is the largest of the items' and the exponent; ducat starts from the first
  item, so items all below the exponent (EUR at scale 0) keep their scale. The values are equal; `identical` tells
  them apart. The currency is always known, so ducat's `RangeError` for an empty list without one has no counterpart.
- **A fixed set of languages for words.** `ducat_words::SpelloutRules` names its language with the `Locale` enum (the
  seven shipped ones), because the plural rules, digit grouping and word for "and" the interpreter needs come from the
  crate's CLDR 48 snapshot, not from `Intl`. ducat's `SpelloutRules` takes any locale tag with any rule text, and
  `Intl` supplies the rest, so it can spell out a language the port doesn't ship. Adding a language is adding its
  CLDR data (and a feature), as for `ducat-format`'s locales.
- **No float weights.** `IntoWeight` takes integers, `Int` and decimal strings. ducat's `allocate` and `schedule`
  also take a float weight (`0.7`) at its shortest form under the 15-digit rule; here, as for factors, a float comes
  in only through an explicit conversion, and a weight is written as a string (`"0.7"`).
- **A ratio string has one slash.** `Ratio`'s `FromStr` reads `"a/b"` with a decimal on each side; ducat's `ratio()`
  splits at the first slash and reads the rest as a ratio again, so `"1/2/3"` is 3/2 there and `Error::Syntax` here.
- **Withdrawn codes need no registration.** Rust has no registry, so withdrawn codes come from the static historic
  table without a `defineHistoricCurrencies` step. `from_iso20022_amount` reads a withdrawn code (HRK) with no setup,
  where ducat reads one only once `defineHistoricCurrencies` registers it and refuses a `defineCurrency`'d HRK: Rust
  accepts what ducat rejects.
- **`max`, `min` and `clamp` on a reference are std's.** On a `&Money` (a reference receiver), `max`/`min`/`clamp` are
  std's `Ord` methods: the second of equal values wins, and `clamp` panics when lo > hi. Call `(*r).clone().max(..)`
  or the free `max_of` instead. The inherent methods (on `Money<C>` and `ExactMoney<C>`) keep ducat's: the first of
  equal values, and `Err(LowAboveHigh)` for `clamp`.

## Goals
- **The same answers as ducat,** checked by running ducat's conformance vectors, pinned to a ducat commit. The suite's
  implemented/skipped counts per operation are the measurable definition of "the feature set".
- **Idiomatic Rust,** not transliterated TypeScript:
  - `Result` for anything that can fail;
  - types that make mixing currencies a compile error where the currency is known;
  - `Copy` values, `Display`/`FromStr`, `serde` behind a feature, iterators, and no global state.
- **Exactness:** no floats in arithmetic, ever. Every rounding is explicit, as in ducat.

## Non-goals and rules
- **No inherited claims.** ducat's speed, size and Lean-proof claims are about ducat. ducat-rs claims only what it
  measures or proves itself. Its README says "verified against ducat's conformance suite", nothing more.
- **Spec fixes go to the spec.** A problem found while porting is fixed in `spec/` (or in ducat's TypeScript), with a
  reproduction, never by special-casing the Rust runner. A vector that looks wrong is raised with the coordinator first.
- **Data is generated from ducat's `data/`** (ISO 4217, CLDR cash data, processor tables), not from ducat's generated
  TypeScript.

## Choices that are expensive to reverse
1. **Amounts are integers of any size at an explicit scale, as in ducat** (Alex, 2026-11-14, replacing the first
   draft's `i128`-only rule).
   - `ducat::Int` holds a value inline as an `i128` while it fits, with machine arithmetic, and moves it to the heap
     (num-bigint, private behind `Int`) only when it doesn't, moving it back as soon as it fits again. The
     representation is canonical, so derived equality and hashing stay structural. This is ducat's
     number-then-bigint switch.
   - Amounts, `Ratio` numerators and denominators, and allocation weights are all unbounded. Only the scale and a
     decimal string's exponent are capped, at 1000, as in ducat.
   - There is no digit cap on input, matching ducat. The cost of parsing, formatting and arithmetic grows with the
     number of digits, so callers taking untrusted input bound its length; `FromStr` and `parse_at` say so, and a
     test parses, prints and round-trips 100,000 digits.
   - Money can't be `Copy` with a heap case, so `Money<C>` and `AnyMoney` are `Clone`, methods take `&self`, and the
     operators work on references as well as values.
2. **Currencies are typed where they're known, and dynamic where they aren't.** This mirrors ducat's
   `Money<'EUR'>` against `Money<string>`.
   - `Money<C: Currency>` uses a zero-sized marker type per ISO code (`ducat::iso::Eur`, generated from ISO 4217).
     Its arithmetic implements `Add`, `Sub` and `Neg`, which can't fail on currency.
   - `AnyMoney` has a runtime `CurrencyCode`, for values from databases, JSON and user input. Its arithmetic returns
     `Result<_, Error::CurrencyMismatch>`.
   - `AnyMoney::try_into::<Money<Eur>>()` narrows, like `assertCurrency`.
   - Custom currencies (`define_currency`) work at run time through `AnyMoney`, or as user-defined marker types.
3. **Fallible operations return `Result`.** Operator traits are implemented only where nothing can fail: typed
   add, sub and neg (and `Sum`), which can't overflow now that amounts are unbounded. `AnyMoney`'s `checked_add` and
   `checked_sub` return `Result` for a currency mismatch. Multiply, divide, allocate, convert and parse return
   `Result`.
4. **Rounding is an argument, never ambient:** `Rounding` is an enum of ducat's nine modes, with Intl's names
   (`HalfExpand`, `HalfEven`, …), plus `Unnecessary`, which errors instead of rounding. ducat's rounding policies
   (scale, increment, mode) are a `RoundingPolicy` value.
5. **Factors are exact rationals** (`Ratio`: a reduced numerator and denominator of any size), built
   from integers, decimal strings and ducat's binary64 rule for floats (`Ratio::try_from(f64)` uses the shortest
   round-trip form, and refuses more than 15 significant digits).
6. **MSRV and edition:** Rust 1.85, edition 2024 (`ducat`'s `proptest` feature needs 1.88).
   - The core is `no_std + alloc` (formatting and I/O behind `std`).
   - The default features are all of `ducat`'s but `proptest`.
7. **Layout:** a cargo workspace.
   - `ducat` holds core, allocate, tax, math, convert (rates and providers, without fetchers), cash, policy, pricing,
     exact, fixed, finance, excel, the currency data, the processors, wire and testing, each behind a feature.
   - Separate crates hold heavy or optional data and dependencies: `ducat-words` (amounts in words), `ducat-format`
     (format and parse, on CLDR's data), `ducat-sqlx`, `ducat-diesel` (on the internal `ducat-sql-core`) and
     `ducat-fetch` (rate fetchers: sans-IO, with a blocking ureq transport; reqwest was the plan, M7b chose otherwise
     to need no async runtime).
8. **The licence is MIT,** as ducat's is. The crates that embed Unicode data (`ducat`: CLDR's territories and cash
   rounding; `ducat-words`, `ducat-format`) are `MIT AND Unicode-3.0` and ship the Unicode licence as LICENSE-UNICODE.

## Decisions made while building milestone 1
Agreed with the coordinator on 2026-11-14. The port moved into ducat's repository the same day (see "Where it
lives").

1. **Equality is by value; `identical` also checks the scale** (Alex, 2026-11-14, reversing a first rule that made
   `==` structural).
   - `PartialEq`, `Eq`, `Hash` and (for `Money<C>`) `Ord` compare by value, as ducat's `equals` and `compare`: 1.0
     EUR at scale 1 is `==` to 1.00 EUR, and they are one `HashMap` or `BTreeMap` key, with the representation
     inserted first kept. `Hash` uses the value at its smallest exact scale, so it agrees with `==` across scales
     and across the inline and heap representations; a proptest checks it, and a test checks 1 against 10^1000 at
     scale 1000.
   - `identical` compares amount, currency and scale, as ducat's `identical`, for round-trip tests. The conformance
     runner judges by the spec's written `{amount, currency, scale}`, so it is unaffected.
   - `AnyMoney` in different currencies is never `==`, and has no `Ord`; its `compare` returns a currency-mismatch
     error, as ducat's does.
2. **Currencies carry their exponent; there is no registry.**
   - `CurrencyCode` holds the code and its exponent. `FromStr` and `CurrencyCode::iso` accept only ISO 4217 List One
     codes with a minor unit (a typo is an error; XAU and the other "N.A." codes have no exponent).
   - `CurrencyCode::custom("BTC", 8)` replaces ducat's `defineCurrency`: 1 to 12 ASCII letters and digits, exponent
     at most 30, never an ISO code. `define_currency!` makes a marker type for one, checked at compile time.
   - Currency equality is code plus exponent, never display data.
   - Exponents come from ISO 4217 List One only. CLDR display digits and cash rules are separate figures, added
     with milestone 5, and never change an amount's scale.
3. **serde writes the value's own scale and reads at the currency's exponent.**
   - The one format is ducat's: `{"amount":"12.34","currency":"EUR"}`, the amount a string. Alternatives will only
     ever be `#[serde(with = …)]` modules, never cargo features.
   - Serialize writes the exact amount at the value's scale. Deserialize reads it as `FromStr` does, at the
     currency's exponent with no rounding, as ducat's `fromJSON`. So 12.340 EUR (scale 3) reads back as 12.34 EUR,
     and 1.005 EUR (scale 3) fails on the way back in rather than losing a digit. That asymmetry is deliberate and
     documented on the impls. Where the spec gets JSON vectors, they decide.
   - Only ISO codes deserialize, since a custom currency's exponent isn't in the JSON.
4. **No default rounding.** ducat defaults arithmetic to `halfExpand`; ducat-rs requires a `Rounding` on every
   operation that may round, and parsing never rounds unless asked to (`parse_at` with a mode).
5. **Display is exact.** `"12.34 EUR"`, never an exponent, never `-0` (an integer has no negative zero). Format flags
   such as `{:.1}` are ignored rather than rounding or truncating: round explicitly with `to_scale` first. Tested.
6. **Typed `+`, `-` and unary `-` never overflow** (they panicked on `i128` overflow before amounts became
   unbounded). `Error::Overflow` is left only for narrowing: an `Int` into a machine integer, or a count of parts
   beyond what can be held.
7. **Boundaries are strict and never panic.** Parsing, serde and the database decoders return errors for
   excess precision, NaN and the infinities, and out-of-range values. No `f64` is used in arithmetic, and a float is
   never a `Factor`. Floats come in only through explicit conversions, under ducat's binary64 rule (the shortest
   round-trip form; more than 15 significant digits is refused unless the value is a safe integer or a rounding is
   given): `Ratio::try_from(f64)`, and `from_f64`/`from_f64_at` on the money types and on `Fixed`. The money
   constructors exist because the spec's `money.fromBinary64` vectors check the order of the two errors: the rounding
   check comes first, so `0.1 + 0.2` in EUR is a rounding error, as in ducat, which a `Ratio` can't express.
8. **One rounding kernel, two paths.** Every multiply, divide, convert and rescale rounds once, through one private
   kernel. When the operands fit `i128` it forms `units × numerator × 10^k` in 256 bits; when they don't, or the
   result doesn't fit, it computes the same quotient in arbitrary precision. Differential proptests check the two
   paths against each other and against num-bigint around the boundaries (±`i128::MAX`, `i128::MIN`, and products
   just past them).
9. **The ISO table is committed generated code.** `tests/it/iso_table.rs` is the generator (it reads the repository's
   `data/iso4217-list-one.xml`) and fails when `src/iso_table.rs` is stale; `DUCAT_REGENERATE=1` rewrites it.
10. **Features:** `std`, `iso` (the marker types; the ISO table itself is always present, since `CurrencyCode`
    parsing needs it) and `serde`, all default.
11. **Dependencies:** num-bigint, num-integer and num-traits (without default features, so the core stays
    `no_std + alloc`), for amounts beyond `i128`; serde, optional; proptest (without default features, with `std`),
    optional, for the `proptest` feature (`ducat::testing`, which re-exports it). For tests, `serde_json` (reading the
    vectors) and `proptest`. The runner checks the vector files' structure by hand rather than with a JSON Schema
    crate. proptest needs Rust 1.88, so the 1.85 MSRV applies to the library without the `proptest` feature, not to
    the feature or the tests. The feature implies `std`; `no_std` builds without it are unaffected.

## Mapping ducat's entries
| ducat entry | ducat-rs | notes |
|---|---|---|
| `.` (core), `/fn` | `ducat` core: `Money`, `AnyMoney`, methods plus free functions where natural | Rust doesn't need ducat's /fn split: unused methods cost nothing |
| `/iso`, `/iso/*`, `/currencies`, `/territories`, `/historic`, `/crypto` | `ducat::iso` (markers plus the table), `currencies`, `territories`, `historic`, `crypto` features | static tables, no registration step |
| `/allocate` | `allocate` (allocate, split, instalments, schedule, chunk) | the Lean vectors apply |
| `/tax`, `/math`, `/exact`, `/policy`, `/pricing`, `/cash` | features of the same names | `cash::cldr_cash` is Rust-only (no ducat equivalent; the spec checks it against `data/` only) |
| `/fixed`, `/fixed/money` | `ducat::fixed::Fixed` | |
| `/finance`, `/excel` | `finance`, `excel` | the Excel rule applies to `excel` |
| `/convert`, `/convert/{ecb,boc,fed,boe,hmrc,history}`, `/stripe-fx`, `/adyen-fx` | `convert` plus parsers | rates with metadata, providers and `MoneyBag` in `convert` (5d1); the parsers, a feature each, take text and never fetch (5d2) |
| `/convert/fetch` | `ducat-fetch` (M7b): `fetch_ecb`, `fetch_ecb_range`, `fetch_bank_of_canada` over a `Transport`, the sans-IO request and table functions, `ECB_URLS`, `ECB_DATA_API`, `BANK_OF_CANADA_URL`, `FetchError`; `UreqTransport` behind the default `ureq` feature | network code only here; timeouts and cancellation are the transport's |
| `/stripe`, `/adyen`, `/checkout`, `/paypal`, `/braintree`, `/klarna` | `processors::{stripe,…}`, a feature each | conversions are methods on `Money` and `AnyMoney`; the FX files are `stripe-fx` and `adyen-fx` (5d2) |
| `/wire` | `wire` (google.type.Money, ISO 20022, minor units, dinero objects) | ported in 5e |
| `/words`, `/words/*` | `ducat-words` (6a) | its own interpreter, no ICU |
| `/format`, `/parse` | `ducat-format` (6c) | CLDR 48's data with ICU 78.3's overrides, no ICU; a feature per language |
| `currencyName`, `currencySymbol` | `ducat-format` (6c) | from CLDR, as `currency_name` and `currency_symbol` |
| `/context` | not ported | `Money<Eur>` already binds a currency; a locale goes to the formatter |
| `/zod`, `/valibot` | not ported | TypeScript schema libraries; `serde` covers validation |
| `/pg` | `ducat-sqlx` (`pg`, M7c part 1) and `ducat-diesel` (`pg`, M7c part 2) | exact NUMERIC and BIGINT, the composite type and its DDL (diesel: NUMERIC through `PgNumeric`, the composite as `pg::sql_types::DucatMoney`); `exactTypes`, `parseArray` and `moneyTypeOids` configure node-postgres's parsers and have no sqlx or diesel counterpart |
| `/drizzle/pg`, `/drizzle/mysql`, `/drizzle/sqlite` (and `src/sql.ts` under them) | `ducat-sqlx` and `ducat-diesel` (M7c): `DecimalColumn<C>`, `MinorColumn<C>`, `Decimal`, `minor_units`, `DecimalColumnSize::fit`, in each | the column shapes, not Drizzle (a TypeScript ORM); the JSON shapes (`moneyJson`) aren't ported yet |
| `/prisma`, `/kysely`, `/typeorm` | not ported | adapters for TypeScript ORMs and query builders (Prisma's `Decimal`, Kysely's dialects, TypeORM's transformers) with no Rust counterpart; the storage layouts they support (minor units or a decimal beside a currency column) are `minor_units` and `Decimal` with plain sqlx or diesel (`ducat-diesel`) |
| `/testing`, `/testing/arbitraries` | `ducat::testing`, behind the `proptest` feature (M7a): strategies and `Arbitrary` impls for `Int`, `Money<C>`, `AnyMoney`, `CurrencyCode`, `Rounding`, `RoundingPolicy` and `Ratio`, with `CurrencyOptions` and `MoneyOptions` for ducat's arbitrary options; `assert_money_eq!` and `assert_identical!` | `==` is already by value, so `moneyEquality` needs no counterpart; `Display` and `Debug` already print `12.34 EUR` |
| `/testing/vitest`, `/testing/jest` | not ported | they install matchers, an equality tester and a snapshot serializer on a JavaScript runner's `expect`; Rust's test harness has no `expect` to extend, and the macros, `==`, `Debug` and `Display` cover what they add |
| `/all`, plugins, `extendMoney` | not ported | Rust uses extension traits; there's no prototype to install on |

## Where it lives, and the conformance runner
- **In ducat's repository,** as `rust/` (a cargo workspace), beside `proofs/` and `compare/`. The runner reads `spec/`
  and `data/` from the same checkout, so the Rust port always runs the spec at its own commit: a spec change and the
  Rust change it needs land in one pull request, and there is no vendored copy to drift. `rust/` is not part of the
  npm package.
- **The runner:** `rust/crates/ducat/tests/it/spec.rs` maps each neutral operation to the Rust API. It runs every vector
  it knows, and fails on an unknown operation unless that operation is listed as "not yet". It prints implemented,
  skipped (with the reason) and failed counts per operation and area, checks each file's structure, checks the
  number of cases per area (so a lost file fails), and changes one expectation per implemented operation to show
  the judgement can fail. Nothing is skipped for size.
- **The judgement rules come from `spec/README.md`:** Money compares amount, currency and scale; the tables carry their
  own rules (15 significant digits, bounds, exact).

## Milestones, in order of vector coverage
1. **Scaffold:** this design doc, the runner, and the core battery (core, rounding, convert, battery.json).
2. **Arithmetic:** allocate, schedule, instalments and chunk (the Lean vectors), and cash increments.
3. **Tax and convert** (the pydecimal vectors), exact and fixed (the fixed battery).
4. **Excel and finance:** the fractions, Calc, Microsoft and Lean xnpv/xirr vectors.
5. **Currency data:** ISO, historic, territories, cash rules and processors, with vectors added to ducat's spec first,
   from an independent source.
6. **Words, format and parse:** `ducat-words` (6a, RBNF) and `ducat-format` (6c, format and parse), both ducat-rs's own
   code over CLDR's data, with no ICU. ICU4X was the plan, but no release carries CLDR 48.0 throughout and its currency
   formatter is experimental and re-rounds to CLDR digits (wrong for HUF, IDR, IQD and MGA at ISO scale); the format
   and parse vectors came with ducat#337. Both keep the core's MSRV, 1.85.
7. **Integrations:** `ducat-sqlx`, `ducat-diesel`, `ducat-fetch` and `proptest`.
8. **Fuzzing** of every boundary (parsing, serde, database decoding, `Ratio`) with `cargo fuzz`.

Allocation (milestone 2) takes its remainder strategy as an argument, as ducat does, with conservation property tests
on both sides of the `i128` boundary; sub-minor fractions follow the spec's vectors, never silently floored.

The research in `docs/research/rust-money-libs.md` (section 6.1) lists 24 bug classes from other Rust libraries. Each
becomes a regression test with the milestone it belongs to (T5, T7, T8, T10–T14, T16, T18–T21 and T23 with
milestone 1).

## Versioning and releases
- **One version for every crate.** `ducat`, `ducat-words`, `ducat-format`, `ducat-sql-core`, `ducat-sqlx`,
  `ducat-diesel` and `ducat-fetch` share `workspace.package.version` and release together, even a crate that did not
  change; the first release is 0.1.0. The version is independent of the TypeScript package's semver: a TS release
  does not imply a Rust one, and the numbers are not kept in step.
- **Each release records its spec.** A release's notes (the GitHub release for its tag) name the commit of `spec/`
  (the repository at that commit) that the crates were verified against, the commit the tag points at.
- **ducat-sql-core is internal.** It is published only because `ducat-sqlx` and `ducat-diesel` depend on it; its items
  are `#[doc(hidden)]` and it makes no stability promise, whatever its version says.
- **Publish order:** `ducat`, `ducat-words`, `ducat-format`, `ducat-sql-core`, `ducat-sqlx`, `ducat-diesel`,
  `ducat-fetch`; each crate after those it depends on. That list lives once, in `scripts/rust-release.sh`, which the
  release's tag check and its publish loop both read; the check also fails if the workspace's publishable crates
  (`ducat-benches` is `publish = false`) aren't exactly that list, and rust.yml dry-runs it on every PR. Path dependencies between the crates carry
  `version = "<the version>"`, so a release bumps them with `workspace.package.version`.
- **Publishing:** the first release (0.1.0) is published by hand, in that order. From the second on, pushing a tag
  `rust-v<version>` runs `.github/workflows/rust-release.yml`: it checks that the tag is the crates' version, waits for
  approval in the `crates-io` environment, gets a short-lived token through crates.io's trusted publishing, and runs
  `cargo publish` for each crate in order, waiting for the index to show each version before the next.
- **What a .crate holds:** each crate's `include` keeps the package to its sources, README, LICENSE and NOTICE
  (ducat, ducat-words and ducat-format: and LICENSE-UNICODE; ducat-format: and its example). Tests, generators, `spec/` and `data/` stay in the repository; the generated
  tables are committed under each crate's `src/`, so nothing a build reads is outside the crate.
- **NOTICE:** each crate has its own, with a `[Section]` per third-party source it embeds (its version, URL and
  retrieval date). `scripts/check-rust-notices.py` (CI, `rust.yml`) maps each generated file's `GENERATED ... from
  <inputs>` header, and each hand-copied table's `// DATA from <source>` line, to the sections they need, and fails
  on a missing or extra section, an unknown input, or a licence that doesn't follow. A new data input means a new
  entry in its `INPUTS` and a section in the NOTICE of each crate that embeds it.

## Levy rules

`ducat::levies` (feature `levies`, on by default; only `alloc` and the core are needed) checks the
rules of ducat's [`levyRule`](../../docs/reference/levies.md). It doesn't assess them: `assess` and
everything it returns are still to be ported.

- **Built, not read.** A rule is made with typed values and a builder, so most wrong types can't be
  written. It is opaque: nothing can be changed or read back, and there is no JSON or serde form.
  Getters can be added when assessment or a caller needs them. The conformance runner has its own
  reader of the vectors' JSON, which is not an API.
- **`==` is not by value.** A rate keeps its decimals' text, so `"5"` differs from `"5.00"`; a
  threshold or bound keeps the places written, so it does too; and a default that is given (a
  scale, a mode, a base) differs from one left out.
- **Levy modes are `ducat::Rounding`**, and `build` refuses `Ceil`, `Floor`, `HalfCeil` and
  `HalfFloor`, which don't mirror a credit note.
- **Errors** are `Error::LevyRule`, with a `RuleFault` and the position of the levy at fault. They
  never quote the rule, so it has no names or figures in them.
- **One exponent per code.** A `CurrencyCode` carries its exponent and `custom` accepts any, so a
  rule that uses one code with two exponents is refused. TypeScript's registry can't express it.
- **Untrusted rules** need a size bound first: rates nest at most 10 deep, but neither the digits of
  a decimal nor the number of levies is limited.

## Working rules
- Conventional Commits, and no AI attribution in commits or PRs (ducat's rule).
- Pull requests to ducat's repository, titled as Conventional Commits with the `rust` scope.
- `CARGO_BUILD_JOBS=1` locally, with one shared `CARGO_TARGET_DIR`. CI runs the full matrix
  (stable, MSRV, `no_std`, every feature).
