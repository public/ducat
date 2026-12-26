# `@ducatjs/money/parse`

Reading amounts as people write them, in any locale. **Installs:** nothing.

Related: [How to parse user input](../how-to/parse-user-input.md) · [How to validate API input](../how-to/validate-api-input.md) · [Known limitations](limitations.md)

For machine input (JSON, columns, wire formats) use [`money()`](money.md#money) and its strict [decimal-string grammar](money.md#decimal-strings) instead.

## Functions

### parse

`parse<C extends CurrencyInput>(input: string, currency: C, locale?: string, options?: ParseOptions): Money<C>`

Reads a locale-formatted amount in `currency`. The currency comes from the argument and is never guessed from the text: `currency`'s own symbol and code, spaces and bidi marks around the number are skipped, and a symbol or code of another currency throws.

- **Negative amounts:** parentheses that enclose the number (`(12.50)`, `($12.50)`, `EUR (12.50)`, `(12.50 (net))`), or a minus sign (ASCII or U+2212) before or after it (`-12.50`, `US$-12,50`, `12.50-`) that doesn't stand directly between two letters. A pair of parentheses on one side of the number is a remark and adds no sign (`12.50 (incl. VAT)`, `$12.50 (USD)`), though a currency in it is still checked and a minus in it still counts. A hyphen between letters belongs to a word (`pre-tax 12.50`, `12.50 non-refundable`). A dot directly after the number, with the minus signs directly after the dot, is the mark for no cents and adds no sign, in every locale: `CHF 12.-` is 12.00 and `1’200.-` is 1200.00. Every minus in that run belongs to the mark, ASCII or U+2212, because price lists write `Fr. 12.--` too. `12.50.-` is 12.50: the text says 12.50, and a mark that stands for no amount can't make it negative. Any other minus still counts: `-12.-` and `(12.-)` are negative, and so are `12-`, `12 -` and `12. -`. Other forms of the mark (`12.–`, `12,-`, `12:-`) aren't read and throw `SyntaxError`. A parenthesis without its partner (`(12.50`, `12.50)`) is a `SyntaxError`. This is judged once `currency`'s own symbol and names are set aside (below), though the letters beside a minus are those of the text as typed (`12.50 non-USD` is positive as USD), and `parseMoney` judges the same way.
- **Accepts:** the group and decimal separators `format` writes for `currency` in the locale. They are usually the locale's, but CLDR gives some currencies a format of their own in some locales, and `Intl` writes the region's other currencies the same way. The first that applies counts: (1) `currency`'s own pattern or separators in the locale, with the separators CLDR names there, else those of the locale the pattern comes from (en-NL takes the euro's pattern, and so its `.` decimal separator, from en-150; the nearest locale that names the currency decides, so pt-CV, which names the Portuguese escudo, does not take pt-PT's format for it); (2) those of the currency of the locale's region, if it has its own (en-NL writes dollars as `US$1,234.50` because of the euro, and pt-CV writes euros as `1234$50 €` because of the escudo); (3) the locale's. So in en-NL `12.50` is 12.50 in EUR and USD and `12,50` is a `SyntaxError`, in en-SE (whose currency is SEK) only the euro takes the `.`, and in pt-CV `12$50 €` is 12.50 EUR. Also accepted: NBSP and narrow NBSP, Swiss `’`; besides ASCII, the decimal digits of these scripts, in any locale: Arabic-Indic, Persian, N’Ko, Devanagari, Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Thai, Lao, Tibetan, Myanmar, Khmer, Mongolian and fullwidth.
- **Around the number:** letters, currency symbols, spaces, bidi marks, `.`, a plus or minus sign or parentheses, and `currency`'s own symbol, narrow symbol, code or long name (in each plural form) exactly as Intl writes them for the locale, whatever characters they hold: `S/ 1,234.50` reads as PEN in es-PE, and `1.0000 Chilean units of account (UF)` as CLF in en. Such a symbol or name stands only as a whole, beside spaces, bidi marks, parentheses or signs; any other character is a `SyntaxError`.
- **A dot beside the symbol** (`US$.`) keeps it from standing as a whole. It is still read when there is nothing else to read: no character but letters, currency symbols, spaces, bidi marks, `.`, signs and parentheses, and on each side of the number only spaces, bidi marks, `.`, plus or minus signs and parentheses, or those around `currency`'s code or symbol (the one `format` writes, not the narrow symbol or a long name). No currency is looked for then: `US$. ١٢٫٥٠` reads as USD in ar-PS. Otherwise the rules here apply to both sides: the `$` in `US$.` is read by itself, so `US$. ١٢٫٥٠ abc` throws, `$` being other currencies' in ar-PS. Where the decimal separator is `.`, a dot right before the number is that separator: `US$.50` is 0.50 USD in en. A symbol with any other character gets no such allowance: `S/. 12.50` throws.
- **Group separators** must be where the locale puts them (`1.234,50` in de-DE, `1,23,456.78` in en-IN), in its symbol, accounting or long-name format, because a misplaced one is usually another locale's decimal separator. `{ lenient: true }` accepts them anywhere.
- **The currency in the text must be `currency`.** A code (any ISO 4217 code in use, the metals (`XAU`) and test codes, and withdrawn ones (`DEM`) where the runtime's Intl names them, whatever is registered) or a symbol that means another currency throws `SyntaxError`: `£12.50`, `USD 12.50` and `$12.50` as EUR. A symbol several currencies share (`$`, `kr`, `¥`) is accepted when `currency` is one of its meanings in the locale (the locale's own meanings first, English ones such as `US$` only if it has none, the runtime's default locale without one): `$12.50` as CAD in en-US, but `$` as TWD in de-DE or as USDC throws (read those with `parseMoney` and `symbols`). `{ lenient: true }` does not relax this; it is about group separators only. Not caught: words that are no code or symbol, lowercase codes, long names of another currency (`12.50 US dollars`) and signs Intl has for no currency (`₿`). Notations Intl gives to other currencies only are refused too: `Rs 12.50` as INR in en-IN (`Rs. 12.50` and `₹12.50` read) and `C$12.50` as CAD in en-US (`C$` is NIO's there); read them with `parseMoney` and `symbols: { Rs: 'INR' }` or `{ 'C$': 'CAD' }`. The longest symbol wins, sought over two to four words: fr-CA writes USD as `$ US`, so `12,50 $ US` (also with a word beside it) as CAD throws, though `$` alone is CAD's there; it is read as USD. A currency's own longer text wins the other way: XAF's name in Persian begins with XOF's symbol and is read as XAF. Only symbols Intl has are looked for: `12,50 $ CA` as USD in fr-CA is read, since Intl has no such symbol there. Which currencies have their symbols looked for is the runtime's own list, `Intl.supportedValuesOf('currency')`, and runtimes differ, so **the same text can be refused on one runtime and read on another**: Node's list has no `DEM`, so `12,50 DM` as EUR in de-DE reads as 12.50 there, and a runtime that lists `DEM` throws `SyntaxError`. A code in use doesn't depend on the runtime (`XAU 12.50` as EUR throws everywhere; `XAD` is the exception, which Node's Intl doesn't name and `parse` reads past). A withdrawn code does: Node and Bun name `DEM`, so `DEM 12.50` as EUR throws there, while **Deno's Intl names only a few withdrawn currencies (`ANG`, `BGN`, `CUC`, `HRK`, `SLL` and `ZWL` on Deno 2.9.9), and there `DEM 12.50` is read as 12.50 EUR**. Deno also lists no `SLE`, `XCG` or `ZWG`, so their symbols are not looked for on it (their codes are). A word that is a code or symbol does count: `ALL 12.50` (Albanian lek) and `12K` (K is MMK) throw as EUR.
- **Scale and rounding:** as `money()`, with `options.scale` and `options.rounding`.
- **Throws:** `SyntaxError` for no digits, unexpected characters, more than one decimal separator, group separators in the wrong places, or a code or symbol of another currency; `RangeError` for a malformed locale tag (from `Intl`) or a locale the runtime has no Intl number data for (`de-XX`, which Intl would read as `de`), as `parseMoney` does; `RoundingError` for more decimals than the scale without `rounding`.

### parseMoney

`parseMoney<C extends string = string>(input: string, locale: string, options?: ParseMoneyOptions<C>): Money<C>`

Reads a formatted amount and detects its currency from the text, without guessing.

- **Detects:** uppercase ISO codes (among `currencies`), and symbols that mean exactly one currency, in the locale (from `Intl.NumberFormat`) or in English (`US$`, `CA$`, `A$`). The number is then read as `parse` reads it, with the detected currency's separators.
- **Shared symbols** (`$`, `kr`, and also `£` and `¥`, which other currencies use as narrow symbols) need a `hint`, or a `symbols` entry such as `{ $: 'CAD' }`, even where the locale "owns" the symbol: `$` in en-CA is usually CAD, but a Canadian text can mean USD.
- `currencies` limits what is detected (default: every ISO 4217 currency), and can include codes registered with `defineCurrency`.
- `lenient: true` accepts any grouping, and a bare number when a `hint` is given. It never makes the currency a guess.
- **Throws:** `SyntaxError` when the text has no currency at all (unless a `hint` and `lenient: true` are given), when a currency in the text contradicts the `hint`, when the text names two currencies, when text around the number isn't a currency (`"about 100 USD"`), when a shared symbol has no `hint`, or for group separators in the wrong places for the locale (`1,234,567`; `12,34,567` in en-IN); `RangeError` for a locale the runtime has no Intl data for; `RoundingError` as `parse`.

```ts
import { parse, parseMoney } from '@ducatjs/money/parse';

parse('1.234,50 €', 'EUR', 'de-DE'); // → 1234.50 EUR
parse('78.00', 'EUR', 'de-DE'); // throws SyntaxError
parse('(12.50)', 'USD', 'en-US'); // → -12.50 USD
parseMoney('CHF 1’234.50', 'de-CH'); // → 1234.50 CHF
parseMoney('$5.00', 'en-CA'); // throws SyntaxError (CAD, USD, AUD...: pass a hint)
parseMoney('$5.00', 'en-CA', { hint: 'CAD' }); // → 5.00 CAD
parseMoney('12.34', 'en', { hint: 'EUR', lenient: true }); // → 12.34 EUR
```

## Cost

`parse` builds no table for a text with only `currency`'s own code, symbol, narrow symbol or long name around the number (but a long name with a hyphen or parentheses can need them: it is split there, and its words are looked up in pairs, as in `12,50 Nieuw-Zeelandse dollar` in nl), and `parseMoney` none for one with only the ISO codes it detects, or symbols of your `symbols`. Anything else there (another currency's symbol, a word, and for `parseMoney` any symbol of the locale, `currency`'s own too) is looked up in tables built from `Intl`, one for each locale (and for English) used by `parse`, and another for `parseMoney`; building one takes milliseconds. At most 64 are kept, and the oldest is dropped for a new one, so a program that cycles through more than 64 builds each again every time.

## Types

- `ParseOptions`: `MoneyOptions` (`scale`, `rounding`) plus `lenient?: boolean`.
- `ParseMoneyOptions<C>`: `MoneyOptions` plus `hint?: C`, `symbols?: Readonly<Record<string, C>>`, `currencies?: readonly C[]` and `lenient?: boolean`.
