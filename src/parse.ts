import { ISO_EXPONENTS, ISO_NON_MONETARY } from './currency.js';
import { money, type CurrencyInput, type Money, type MoneyOptions } from './money.js';

interface Symbols {
  group: string;
  decimal: string;
  /** The symbol `format()` writes for the currency here, if it has one. */
  symbol: string | undefined;
  /** The locale's group sizes, looked up the first time a group separator is seen. */
  groupSizes?: readonly GroupSizes[];
}
const symCache = /* @__PURE__ */ new Map<string, Symbols>();

/**
 * The group and decimal separators `format()` uses for this locale and currency. They come from a
 * currency-style formatter, not a plain number one, because some locales use different separators
 * for money: fr-CH writes 1 234.56 € but 1 234,56 for a number, and de-AT 1.234,56 € but 1 234,56.
 */
function symbols(locale: string | undefined, currency: string): Symbols {
  const key = `${locale ?? ''}|${currency}`;
  let found = symCache.get(key);
  if (!found) {
    // Checked once per locale and currency, on a cache miss, so the hot path pays nothing.
    if (locale !== undefined) {
      requireLocaleData(locale);
    }
    const parts = separatorParts(locale, currency);
    found = {
      group: parts.find((part) => part.type === 'group')?.value ?? ',',
      decimal: parts.find((part) => part.type === 'decimal')?.value ?? '.',
      symbol: parts.find((part) => part.type === 'currency')?.value.trim(),
    };
    if (symCache.size > 256) {
      symCache.clear();
    }
    symCache.set(key, found);
  }
  return found;
}

function separatorParts(
  locale: string | undefined,
  currency: string,
  currencySign: 'standard' | 'accounting' = 'standard',
  currencyDisplay: 'symbol' | 'name' = 'symbol',
): Intl.NumberFormatPart[] {
  try {
    // Two fraction digits even for JPY and the like, so the decimal separator always appears.
    return new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      currencySign,
      currencyDisplay,
      useGrouping: true,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).formatToParts(1234567.5);
  } catch {
    // Codes Intl rejects as currencies (custom ones that are not three letters): a number format's
    // separators.
    return new Intl.NumberFormat(locale, { useGrouping: true }).formatToParts(1234567.5);
  }
}

// Zero code points of the decimal digit blocks Intl uses (arab, arabext, deva, beng, thai,
// fullwide, ...).
const ZEROS = [
  0x660, 0x6f0, 0x7c0, 0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0xe50, 0xed0,
  0xf20, 0x1040, 0x17e0, 0x1810, 0xff10,
];
const FULLWIDTH_ZERO = 0xff10;
const LAST_BLOCK_BEFORE_FULLWIDTH = 0x1810;
function asciiDigit(cp: number): number {
  if (cp >= 48 && cp <= 57) {
    return cp - 48;
  }
  // Every non-digit character used to scan the whole table. Separators, signs and Latin-1 spaces
  // are below the first block (U+0660); currency signs such as € (U+20AC) and the narrow no-break
  // space (U+202F) fall in the gap before the fullwidth digits.
  if (cp < ZEROS[0]! || (cp > LAST_BLOCK_BEFORE_FULLWIDTH + 9 && cp < FULLWIDTH_ZERO)) {
    return -1;
  }
  // ZEROS is sorted, so the first block above cp ends the search
  for (let i = 0; i < ZEROS.length; i++) {
    const zero = ZEROS[i]!;
    if (cp < zero) {
      return -1;
    }
    if (cp <= zero + 9) {
      return cp - zero;
    }
  }
  return -1;
}

const AFFIX = /^[\p{L}\p{Sc}\p{Z}\s\p{Cf}.()+\-−]*$/u;
const SIGN = /[-−(]/;
const SIGN_OR_PAREN = /[-−()]/;
/** A hyphen or minus directly between two letters, which belongs to a word ("pre-tax"). */
const IN_WORD = /(?<=\p{L})[-−](?=\p{L})/uy;
/** What may stand beside a currency's own text in an affix: spaces, bidi marks and signs. */
const BOUNDARY = /[\s\p{Z}\p{Cf}()+\-−]/u;

const ownTextCache = /* @__PURE__ */ new Map<string, readonly string[]>();
/** Amounts whose long names cover every plural form a locale uses (0, 1, 2, few, many, other). */
const NAME_SAMPLES = [0, 1, 2, 3, 5, 7, 11, 12, 21, 22, 100, 101, 1e6, 0.5, 1.5, 2.25];

/**
 * The text the runtime's Intl writes for `currency` in `locale`, besides the number: its symbol,
 * narrow symbol, code and long name in each plural form, longest first. Built once per locale and
 * currency, only for affixes that need it.
 */
function ownTexts(locale: string | undefined, currency: string): readonly string[] {
  const key = `${locale ?? ''}|${currency}`;
  let texts = ownTextCache.get(key);
  if (texts === undefined) {
    const found = new Set<string>([currency]);
    let symbol: string | undefined;
    try {
      for (const currencyDisplay of ['symbol', 'narrowSymbol', 'name'] as const) {
        const samples = currencyDisplay === 'name' ? NAME_SAMPLES : [1];
        for (const fractionDigits of currencyDisplay === 'name' ? [0, 2] : [2]) {
          const numberFormat = new Intl.NumberFormat(locale, {
            style: 'currency',
            currency,
            currencyDisplay,
            minimumFractionDigits: fractionDigits,
            maximumFractionDigits: fractionDigits,
          });
          for (const sample of samples) {
            for (const { type, value } of numberFormat.formatToParts(sample)) {
              const text = value.trim();
              if (type === 'currency' && text !== '') {
                // the first is the symbol; a name may begin with it and a space, as ICU 78.3
                // writes pt-CV's (" escudos cabo-verdianos" after a zero-width space), and is
                // also read without it, as format() writes it there
                symbol ??= text;
                found.add(text);
                if (text.startsWith(`${symbol} `)) {
                  found.add(text.slice(symbol.length).trim());
                }
              }
            }
          }
        }
      }
    } catch {
      // a code Intl can't format: only the code itself
    }
    texts = [...found].sort((left, right) => right.length - left.length);
    if (ownTextCache.size >= 256) {
      ownTextCache.clear();
    }
    ownTextCache.set(key, texts);
  }
  return texts;
}

const AFFIX_PADDING = /^[\s\p{Z}\p{Cf}()+\-−.,٫]+|[\s\p{Z}\p{Cf}()+\-−.,٫]+$/gu;

/**
 * Whether one side of the number is empty, or just the currency's symbol or code with spaces,
 * signs and separators around it: nothing to look up then, which is every plain "€12.50".
 */
function isPlainAffix(side: string, currency: string, symbol: string | undefined): boolean {
  if (side === '') {
    return true;
  }
  const text = side.replace(AFFIX_PADDING, '');
  return text === '' || ((text === currency || text === symbol) && !SIGN.test(text));
}

/**
 * Codes some runtimes' Intl has no name for, though they are in use or ISO 4217's metals, test and
 * fund codes (measured on Deno 2.9.9, against Node 26). Without them "XAU 12.50" or "ZWG 12.50"
 * would read there as the currency asked for. Intl is asked first: this only adds to it.
 * Withdrawn codes (DEM) are not listed, to keep the entry small. A code is three capital letters,
 * so it can only be found here whole.
 */
const UNNAMED_CODES =
  'BOV CHE CHW CLF CNH COU MXV SLE USN UYI UYW VED XAG XAU XBA XBB XBC XBD XCG XPD XPT XTS XUA XXX ZWG';

let currencyNames: Intl.DisplayNames | undefined;
/** Whether `code` is a currency's, current or not (USD, XAU, DEM where Intl names it; not ABC). */
function isCurrencyCode(code: string): boolean {
  try {
    currencyNames ??= new Intl.DisplayNames('en', { type: 'currency', fallback: 'none' });
    return currencyNames.of(code) !== undefined || UNNAMED_CODES.includes(code);
  } catch {
    return false;
  }
}

/** Every currency code Intl has symbols for: where `parse` looks for another currency's symbol. */
function intlCurrencies(): readonly string[] {
  try {
    return Intl.supportedValuesOf('currency');
  } catch {
    return [];
  }
}

/**
 * Throws if `side` of the number names a currency other than `currency`: an ISO code (also one
 * that is no longer in use) or a symbol, as the locale's own table has it, else English (US$, CA$).
 * A symbol several currencies share (`$`) passes when `currency` is one of them. Text that is no
 * currency (words, ₿) is not this function's business. A piece nothing knows whole is searched for
 * the signs and the codes in it ("$USD", "12.50 USD.").
 */
function assertNoOtherCurrency(
  input: string,
  side: string,
  currency: string,
  locale: string | undefined,
): void {
  const named = (piece: string): boolean => {
    let meanings: readonly string[] = [];
    if (piece === '') {
      return false;
    }
    if (/^[A-Z]{3}$/.test(piece)) {
      meanings = isCurrencyCode(piece) ? [piece] : [];
    } else {
      meanings = symbolMeanings(piece, locale ?? defaultLocale(), intlCurrencies, '*', () => true);
    }
    if (meanings.length > 0 && !meanings.includes(currency)) {
      throw new SyntaxError(`Cannot parse "${input}": "${piece}" is not ${currency}`);
    }
    return meanings.length > 0;
  };
  for (const run of side.split(/[()+\-−]+/u)) {
    if (!named(normalizeSymbol(run))) {
      for (const piece of run.split(/[\s\p{Z}\p{Cf}]+/u)) {
        if (!named(piece)) {
          for (const [found] of piece.matchAll(/(?<!\p{L})[A-Z]{3}(?!\p{L})|\p{Sc}/gu)) {
            named(found);
          }
        }
      }
    }
  }
}

const splitWords = (text: string): string[] =>
  text.split(/[\s\p{Z}\p{Cf}]+/u).filter((word) => word !== '');

/**
 * Throws if some run of words on `side` is a symbol whole that the locale's table (then English's)
 * gives to other currencies only, though the currency's own text is part of it: fr-CA writes USD
 * as "$ US", and `$` alone is CAD's. The longest symbol wins, so this looks at the words before
 * the currency's own texts are taken out. Two to four words, spaces ignored as the tables do.
 */
function assertNoLongerSymbol(
  input: string,
  side: string,
  currency: string,
  locale: string | undefined,
  texts: readonly string[],
): void {
  const ownWords = texts.map(splitWords).filter((own) => own.length > 1);
  for (const run of side.split(/[()+\-−]+/u)) {
    const words = splitWords(run);
    // where the currency's own texts of several words stand in the run, whole: [first, last]
    const own: [number, number][] = [];
    for (const text of ownWords) {
      for (let at = 0; at + text.length <= words.length; at++) {
        if (text.every((word, index) => words[at + index] === word)) {
          own.push([at, at + text.length - 1]);
        }
      }
    }
    for (let from = 0; from < words.length - 1; from++) {
      let joined = words[from]!;
      for (let to = from + 1; to < words.length && to < from + 4; to++) {
        joined += words[to]!;
        // a run inside one of the currency's own texts is not foreign, even if part of it is
        // another currency's symbol (XAF's Persian name begins with XOF's "فرانک CFA")
        if (own.some(([start, end]) => start <= from && to <= end)) {
          continue;
        }
        const meanings = symbolMeanings(
          joined,
          locale ?? defaultLocale(),
          intlCurrencies,
          '*',
          () => true,
        );
        if (meanings.length > 0 && !meanings.includes(currency)) {
          throw new SyntaxError(`Cannot parse "${input}": "${joined}" is not ${currency}`);
        }
      }
    }
  }
}

/**
 * `side` with each of the currency's own texts that stands there as a whole (bounded by the
 * side's ends, spaces, bidi marks or signs) blanked out, so that it adds no sign and no digits.
 * It keeps its length: every other character stays at its position.
 */
function withoutOwnTexts(side: string, texts: readonly string[]): string {
  let out = side;
  for (const text of texts) {
    let at = out.indexOf(text);
    while (at >= 0) {
      const before = at === 0 ? '' : out.charAt(at - 1);
      const after = out.charAt(at + text.length);
      if ((before === '' || BOUNDARY.test(before)) && (after === '' || BOUNDARY.test(after))) {
        out = out.slice(0, at) + ' '.repeat(text.length) + out.slice(at + text.length);
        at = out.indexOf(text, at + 1);
      } else {
        at = out.indexOf(text, at + 1);
      }
    }
  }
  return out;
}

/**
 * Whether the signs around the number make it negative: a minus that isn't inside a word, or
 * parentheses that enclose the number. A pair on one side is a remark; throws for a parenthesis
 * without its partner. A dot right after the number and the minuses right after it are the mark for
 * no cents (`CHF 12.-`), not a sign. `prefix` and `suffix` have the currency's own texts blanked
 * out; `before` and `after` are the same as typed, position for position.
 */
function isNegativeAffix(
  input: string,
  prefix: string,
  suffix: string,
  before: string,
  after: string,
): boolean {
  let negative = false;
  let open = 0;
  /** how many of the parentheses opened before the number are still open */
  let around = 0;
  // where the suffix starts after the mark for no cents: ".-", ".--"
  let mark = 0;
  if (after[0] === '.') {
    do {
      mark++;
    } while (after[mark] === '-' || after[mark] === '−');
  }
  // two indexed passes, over the prefix and the suffix: every negative amount takes this path
  for (let at = 0; at < 2 && open >= 0; at++) {
    const side = at === 0 ? prefix : suffix;
    for (let i = at === 0 ? 0 : mark; i < side.length && open >= 0; i++) {
      const ch = side[i];
      if (ch === '(') {
        open++;
      } else if (ch === ')') {
        open--;
        if (open >= 0 && open < around) {
          around = open;
          negative = true;
        }
      } else if (ch === '-' || ch === '−') {
        // at either end of its side it has no letter on one side: no need to look
        IN_WORD.lastIndex = i;
        negative ||= i === 0 || i === side.length - 1 || !IN_WORD.test(at === 0 ? before : after);
      }
    }
    if (at === 0) {
      around = open;
    }
  }
  if (open !== 0) {
    throw new SyntaxError(`Cannot parse "${input}": unmatched parenthesis`);
  }
  return negative;
}

/**
 * Parses a locale-formatted amount: parse('1.234,50 €', 'EUR', 'de-DE'),
 * parse('CHF 1’234.50', 'CHF', 'de-CH'), parse('١٢٣٫٤٥ US$', 'USD', 'ar-EG'). The currency's own
 * symbol and code, spaces and bidi marks around the number are skipped, another currency's throws
 * (the currency is the `currency` argument, never guessed from the text). Parentheses around the
 * number (accounting style) make it negative, and so does a minus sign (ASCII or U+2212) before or
 * after it, unless it stands directly between two letters (`pre-tax`), or after a dot that
 * directly follows the number, where it means no cents (`CHF 12.-`, `12.--`). A pair of parentheses
 * on one side of the number is a remark and adds no sign (`12.50 (incl. VAT)`); one without its
 * partner throws. Inside the number only digits (ASCII, Arabic-Indic, Persian, N'Ko, Devanagari,
 * Bengali, Gurmukhi, Gujarati, Oriya, Tamil, Telugu, Kannada, Malayalam, Thai, Lao, Tibetan,
 * Myanmar, Khmer, Mongolian and fullwidth), the locale's group separator (before the decimal
 * separator) and one decimal separator are allowed.
 *
 * Group separators must be where the locale puts them (`1.234,50` in de-DE, `1,23,456.78` in
 * en-IN), because a misplaced one is usually a decimal separator from another locale: `78.00` in
 * de-DE throws instead of becoming 7800.00. Pass `{ lenient: true }` to accept them anywhere.
 *
 * A code or symbol in the text that means another currency than `currency` throws; `lenient` does
 * not relax that.
 */
export function parse<C extends CurrencyInput>(
  input: string,
  currency: C,
  locale?: string,
  options?: ParseOptions,
): Money<C> {
  return parseText(input, currency, locale, options, true);
}

/** `parse`; parseMoney has settled the currency from the text already and reads it unchecked. */
function parseText<C extends CurrencyInput>(
  input: string,
  currency: C,
  locale: string | undefined,
  options: ParseOptions | undefined,
  checkCurrency: boolean,
): Money<C> {
  const localeSymbols = symbols(locale, currency);
  const { group, decimal } = localeSymbols;
  const chars = Array.from(input);
  let first = -1;
  let last = -1;
  for (let i = 0; i < chars.length; i++) {
    if (asciiDigit(chars[i]!.codePointAt(0)!) >= 0) {
      if (first < 0) {
        first = i;
      }
      last = i;
    }
  }
  if (first < 0) {
    throw new SyntaxError(`Cannot parse "${input}": no digits`);
  }
  const before = chars.slice(0, first).join('');
  const after = chars.slice(last + 1).join('');
  let prefix = before;
  let suffix = after;
  // The currency's own symbol, code or name, as Intl writes it for this locale, stands for itself
  // as a whole and adds no sign: PEN's "S/" in es-PE, "(UF)" in CLF's English name. Looked up only
  // for affixes that are not just that symbol or code, with spaces and signs around it.
  if (
    !isPlainAffix(prefix, currency, localeSymbols.symbol) ||
    !isPlainAffix(suffix, currency, localeSymbols.symbol) ||
    !AFFIX.test(prefix + suffix)
  ) {
    const texts = ownTexts(locale, currency);
    if (checkCurrency) {
      assertNoLongerSymbol(input, prefix, currency, locale, texts);
      assertNoLongerSymbol(input, suffix, currency, locale, texts);
    }
    prefix = withoutOwnTexts(prefix, texts);
    suffix = withoutOwnTexts(suffix, texts);
    if (checkCurrency) {
      assertNoOtherCurrency(input, prefix, currency, locale);
      assertNoOtherCurrency(input, suffix, currency, locale);
    }
  }
  const affix = prefix + suffix;
  if (!AFFIX.test(affix)) {
    throw new SyntaxError(`Cannot parse "${input}": unexpected characters`);
  }
  const neg = SIGN_OR_PAREN.test(affix) && isNegativeAffix(input, prefix, suffix, before, after);
  const isGroup = (ch: string) =>
    ch === group ||
    (/^[\s\p{Z}]$/u.test(group) && /^[\s\p{Z}]$/u.test(ch)) ||
    ((group === '’' || group === "'") && (ch === "'" || ch === '’')) ||
    ch === '٬';
  let out = prefix.endsWith(decimal) ? '0.' : '';
  let seenDecimal = out !== '';
  // The integer part's digit runs between group separators, as counters (most input has none, and
  // then nothing is checked): the first run, the length every middle run shares, and the last run.
  let separators = 0;
  let firstRun = 0;
  let middleRun = -1;
  let middleRunsAgree = true;
  let lastRun = -1;
  let digitsInGroup = 0;
  for (let i = first; i <= last; i++) {
    const ch = chars[i]!;
    const digit = asciiDigit(ch.codePointAt(0)!);
    if (digit >= 0) {
      out += digit;
      digitsInGroup++;
    } else if (ch === decimal || ch === '٫') {
      if (seenDecimal) {
        throw new SyntaxError(`Cannot parse "${input}": more than one decimal separator`);
      }
      seenDecimal = true;
      out += '.';
      lastRun = digitsInGroup;
    } else if (isGroup(ch)) {
      if (seenDecimal) {
        throw new SyntaxError(
          `Cannot parse "${input}": group separator after the decimal separator`,
        );
      }
      if (separators === 0) {
        firstRun = digitsInGroup;
      } else if (middleRun < 0) {
        middleRun = digitsInGroup;
      } else if (middleRun !== digitsInGroup) {
        middleRunsAgree = false;
      }
      separators++;
      digitsInGroup = 0;
    } else {
      throw new SyntaxError(`Cannot parse "${input}": unexpected "${ch}"`);
    }
  }
  if (separators > 0 && options?.lenient !== true) {
    if (lastRun < 0) {
      lastRun = digitsInGroup;
    }
    localeSymbols.groupSizes ??= groupSizes(locale, currency);
    checkRuns(input, localeSymbols.groupSizes, firstRun, middleRunsAgree ? middleRun : -2, lastRun);
  }
  // pass options through as they are unless they carry `lenient`, so the common call allocates nothing
  let moneyOptions: MoneyOptions | undefined = options;
  if (options !== undefined && 'lenient' in options) {
    const { lenient: _lenient, ...rest } = options;
    moneyOptions = rest;
  }
  return money((neg ? '-' : '') + out, currency, moneyOptions);
}

/** Options for `parse`. */
export interface ParseOptions extends MoneyOptions {
  /**
   * Accept group separators in any position, as before 0.2 (`1.5` in de-DE is then 15.00). It does
   * not relax the check of the currency in the text.
   */
  readonly lenient?: boolean;
}

/** Options for `parseMoney`. */
export interface ParseMoneyOptions<C extends string = string> extends MoneyOptions {
  /**
   * The expected currency. It settles a symbol several currencies share (`$`, `kr`, `£`, `¥`), and
   * a text naming another currency is an error. With `lenient`, a bare number is read in it.
   */
  readonly hint?: C;
  /**
   * Your own meanings for symbols, which win over the locale's: `{ $: 'CAD' }` for a shop that only
   * prices in Canadian dollars.
   */
  readonly symbols?: Readonly<Record<string, C>>;
  /** The currencies to detect (default: every ISO 4217 currency). Others are not recognised. */
  readonly currencies?: readonly C[];
  /**
   * Accept group separators in any positions (as `parse` does with `lenient`), and a bare number when a `hint`
   * is given. It never makes the currency a guess.
   */
  readonly lenient?: boolean;
}

const symbolTables = /* @__PURE__ */ new Map<string, Map<string, Set<string>>>();
const groupSizeCache = /* @__PURE__ */ new Map<string, GroupSizes[]>();

/** The size of the last group, and of the groups before it: [3, 3] for 1,234,567, [3, 2] for 12,34,567. */
type GroupSizes = readonly [number, number];
const supportedLocales = /* @__PURE__ */ new Map<string, boolean>();

/** Strips what surrounds a symbol in formatted output: spaces, no-break spaces and bidi marks. */
const normalizeSymbol = (text: string) => text.replace(/[\s\p{Z}\p{Cf}]/gu, '');

function currencySymbol(
  locale: string,
  currency: string,
  display: 'symbol' | 'narrowSymbol',
): string | undefined {
  try {
    const parts = new Intl.NumberFormat(locale, {
      style: 'currency',
      currency,
      currencyDisplay: display,
    }).formatToParts(1);
    const value = parts.find((part) => part.type === 'currency')?.value;
    return value === undefined ? undefined : normalizeSymbol(value);
  } catch {
    return undefined;
  }
}

/** Language and region of a locale tag, the part Intl must have data for. */
function languageAndRegion(tag: string): string {
  const parsed = new Intl.Locale(tag);
  return `${parsed.language}-${parsed.region ?? ''}`;
}

/**
 * Throws unless Intl has data for the locale's language and region. Intl silently falls back to
 * another locale (an unsupported tag, or a runtime with reduced ICU data), and that locale's
 * separators and symbols would then decide the amount and the currency.
 */
function requireLocaleData(locale: string): void {
  let isSupported = supportedLocales.get(locale);
  if (isSupported === undefined) {
    const resolved = new Intl.NumberFormat(locale).resolvedOptions().locale;
    isSupported = languageAndRegion(resolved) === languageAndRegion(locale);
    if (supportedLocales.size >= 64) {
      supportedLocales.clear();
    }
    supportedLocales.set(locale, isSupported);
  }
  if (!isSupported) {
    throw new RangeError(`This runtime has no Intl data for the locale ${locale}`);
  }
}

/**
 * symbol → every currency it can mean in one locale (symbol and narrow symbol), from Intl's own
 * data, so it follows the runtime's CLDR version. Built on first use, and narrowed by a
 * `currencies` option rather than rebuilt. At most 64 are cached (about 18 kB each on Node 26), a
 * locale's two (`parse`'s and `parseMoney`'s) counting as two, and the oldest is dropped for a new
 * one: a program that cycles through more than 64 builds each again every time.
 */
function symbolTable(
  locale: string,
  codes: () => readonly string[],
  tag: string,
): Map<string, Set<string>> {
  const key = tag + locale;
  let table = symbolTables.get(key);
  if (table !== undefined) {
    return table;
  }
  table = new Map();
  for (const currency of codes()) {
    for (const display of ['symbol', 'narrowSymbol'] as const) {
      const symbol = currencySymbol(locale, currency, display);
      // A symbol that is just the code is handled as a code.
      if (symbol !== undefined && symbol !== currency) {
        let meanings = table.get(symbol);
        if (meanings === undefined) {
          meanings = new Set();
          table.set(symbol, meanings);
        }
        meanings.add(currency);
      }
    }
  }
  if (symbolTables.size >= 64) {
    symbolTables.delete(symbolTables.keys().next().value!);
  }
  symbolTables.set(key, table);
  return table;
}

/** Where the English symbols come from: en has CA$, A$ and the like, en-CA has US$. */
const ENGLISH_SYMBOL_LOCALES = ['en', 'en-CA'];

let isoCodes: string[] | undefined;

/** Every ISO 4217 currency that money is counted in (not gold, test or fund codes). */
function defaultCandidates(): string[] {
  isoCodes ??= Object.keys(ISO_EXPONENTS).filter(
    (code) => !(ISO_NON_MONETARY as readonly string[]).includes(code),
  );
  return isoCodes;
}

/** The currencies one piece of affix text can mean; an empty list if it isn't a currency. */
function meaningsOf(
  piece: string,
  locale: string,
  candidates: ReadonlySet<string> | undefined,
  customSymbols: Readonly<Record<string, string>> | undefined,
): string[] {
  const isCandidate = (code: string) =>
    candidates === undefined ? defaultCandidates().includes(code) : candidates.has(code);
  if (/^[A-Z]{3}$/.test(piece) && isCandidate(piece)) {
    return [piece];
  }
  if (customSymbols !== undefined) {
    // matched like the locale's symbols, ignoring spaces: { 'F CFA': 'XOF' } reads "F CFA" and "FCFA"
    for (const [symbol, code] of Object.entries(customSymbols)) {
      if (normalizeSymbol(symbol) === piece) {
        return [code];
      }
    }
  }
  return symbolMeanings(piece, locale, defaultCandidates, '', isCandidate).sort();
}

/**
 * The currencies a symbol means: in the locale's own table first, then in the English ones (US$,
 * CA$, A$...), which many texts use; the first table with a meaning that `accept`s wins.
 */
function symbolMeanings(
  piece: string,
  locale: string,
  codes: () => readonly string[],
  tag: string,
  accept: (code: string) => boolean,
): string[] {
  for (const source of [locale, ...ENGLISH_SYMBOL_LOCALES]) {
    const found = symbolTable(source, codes, tag).get(piece);
    const meanings = found === undefined ? [] : [...found].filter(accept);
    if (meanings.length > 0) {
      return meanings;
    }
  }
  return [];
}

function defaultLocale(): string {
  return new Intl.NumberFormat().resolvedOptions().locale;
}

/**
 * The group sizes the locale formats this currency with, in its standard and accounting format and
 * its long name: they can differ (en-IN writes JP¥1,00,000, but (JP¥100,000) in accounting style;
 * ml groups a name's number in lakhs, its symbol form in thousands).
 */
function groupSizes(locale: string | undefined, currency: string): readonly GroupSizes[] {
  const key = `${locale ?? ''}|${currency}`;
  let sizes = groupSizeCache.get(key);
  if (sizes === undefined) {
    sizes = [];
    // the long name writes the number in the decimal pattern, whose grouping can differ (ml, mr)
    for (const [currencySign, currencyDisplay] of [
      ['standard', 'symbol'],
      ['accounting', 'symbol'],
      ['standard', 'name'],
    ] as const) {
      const found = sizesOf(separatorParts(locale, currency, currencySign, currencyDisplay));
      if (!sizes.some((known) => known[0] === found[0] && known[1] === found[1])) {
        sizes.push(found);
      }
    }
    if (groupSizeCache.size >= 256) {
      groupSizeCache.clear();
    }
    groupSizeCache.set(key, sizes);
  }
  return sizes;
}

function sizesOf(parts: Intl.NumberFormatPart[]): GroupSizes {
  const integers = parts.filter((part) => part.type === 'integer').map((part) => part.value.length);
  // 1234567.5 formats as 1|234|567 (sizes 3, 3) or 12|34|567 (3, 2)
  const primary = integers[integers.length - 1] ?? 3;
  const secondary = integers.length >= 3 ? integers[integers.length - 2]! : primary;
  return [primary, secondary];
}

/** Throws unless the integer part's groups follow one of the locale's sizes (when it has groups). */
function checkGroups(input: string, integerPart: string, allSizes: readonly GroupSizes[]): void {
  // the caller has turned every separator into a comma
  const runs = integerPart.split(',');
  if (runs.length <= 1) {
    return;
  }
  const middle = runs.slice(1, -1).map((run) => run.length);
  let middleRun = -1;
  if (middle.length > 0) {
    middleRun = middle.every((length) => length === middle[0]) ? middle[0]! : -2;
  }
  checkRuns(input, allSizes, runs[0]!.length, middleRun, runs[runs.length - 1]!.length);
}

/**
 * Throws unless digit runs between group separators fit one of the sizes: 1,234,567 or 12,34,567
 * has a leading run of 1 up to `secondary` digits, middle runs of `secondary` and a last run of
 * `primary`. `middleRun` is the length all middle runs share, -1 for none, -2 if they differ.
 */
function checkRuns(
  input: string,
  allSizes: readonly GroupSizes[],
  firstRun: number,
  middleRun: number,
  lastRun: number,
): void {
  for (let option = 0; option < allSizes.length; option++) {
    const [primary, secondary] = allSizes[option]!;
    if (
      lastRun === primary &&
      firstRun >= 1 &&
      firstRun <= secondary &&
      (middleRun === -1 || middleRun === secondary)
    ) {
      return;
    }
  }
  throw new SyntaxError(`Cannot parse "${input}": group separators in the wrong places`);
}

/**
 * Parses a formatted amount and detects its currency from the text: `parseMoney('CHF 1’234.50',
 * 'de-CH')`, `parseMoney('1.234,50 €', 'de-DE')`. Like the rest of ducat it never guesses:
 *
 * - it reads ISO codes (uppercase, among `currencies`) and symbols that mean one currency in the
 *   locale (or in English: US$, CA$, A$);
 * - a symbol several currencies share (`$`, `kr`, `£`, `¥`) needs a `hint` or a `symbols` entry;
 * - a currency other than the `hint`, two different currencies, or text that isn't a currency
 *   throws;
 * - so does a locale this runtime has no Intl data for, and group separators in the wrong places
 *   (`lenient: true` accepts those, and a bare number when a `hint` is given).
 *
 * The number is read as `parse` reads it, with the detected currency's separators.
 */
export function parseMoney<C extends string = string>(
  input: string,
  locale: string,
  options?: ParseMoneyOptions<C>,
): Money<C> {
  const hint = options?.hint;
  const lenient = options?.lenient === true;
  const candidates =
    options?.currencies === undefined ? undefined : new Set<string>(options.currencies);
  requireLocaleData(locale);

  // The text around the number: everything before the first digit and after the last.
  const chars = Array.from(input);
  let first = -1;
  let last = -1;
  for (let i = 0; i < chars.length; i++) {
    if (asciiDigit(chars[i]!.codePointAt(0)!) >= 0) {
      if (first < 0) {
        first = i;
      }
      last = i;
    }
  }
  if (first < 0) {
    throw new SyntaxError(`Cannot parse "${input}": no digits`);
  }
  // Each piece of the affix must be a sign or a currency, and every currency must agree. A lone
  // separator next to the number (".50 USD") belongs to the number, which parse reads. Text between
  // signs is first looked up whole, without its spaces, so a symbol with a space in it ("F CFA" for
  // XOF in fr-SN, as the symbol table stores it, #310) is read as one; only if that isn't a currency
  // is it split on spaces into separate pieces ("EUR €").
  const isSeparator = (piece: string) => piece === '' || /^[.,٫]$/u.test(piece);
  const pieces: string[] = [];
  for (const side of [chars.slice(0, first).join(''), chars.slice(last + 1).join('')]) {
    for (const run of side.split(/[()+\-−]+/u)) {
      const whole = normalizeSymbol(run);
      if (isSeparator(whole)) {
        continue;
      }
      if (meaningsOf(whole, locale, candidates, options?.symbols).length > 0) {
        pieces.push(whole);
      } else {
        pieces.push(...run.split(/[\s\p{Z}\p{Cf}]+/u).filter((piece) => !isSeparator(piece)));
      }
    }
  }
  let detected: string | undefined;
  for (const piece of pieces) {
    const meanings = meaningsOf(piece, locale, candidates, options?.symbols);
    let currency: string;
    if (meanings.length === 1) {
      currency = meanings[0]!;
    } else if (meanings.length === 0) {
      throw new SyntaxError(`Cannot parse "${input}": "${piece}" is not a currency`);
    } else if (hint !== undefined && meanings.includes(hint)) {
      currency = hint;
    } else {
      throw new SyntaxError(
        `Cannot parse "${input}": "${piece}" could be ${meanings.join(', ')}; pass a hint or symbols`,
      );
    }
    if (detected !== undefined && detected !== currency) {
      throw new SyntaxError(`Cannot parse "${input}": both ${detected} and ${currency}`);
    }
    detected = currency;
  }

  if (detected === undefined) {
    if (hint === undefined || !lenient) {
      throw new SyntaxError(
        `Cannot parse "${input}": no currency in the text` +
          (hint === undefined ? '' : '; pass lenient: true to read a bare number in the hint'),
      );
    }
    detected = hint;
  } else if (hint !== undefined && detected !== hint) {
    // a text that names another currency than expected is never a correct parse
    throw new SyntaxError(`Cannot parse "${input}": ${detected}, expected ${hint}`);
  }

  if (!lenient) {
    const { decimal } = symbols(locale, detected);
    const number = chars.slice(first, last + 1).join('');
    const decimalAt = Math.max(number.indexOf(decimal), number.indexOf('٫'));
    const integerPart = decimalAt === -1 ? number : number.slice(0, decimalAt);
    const asciiInteger = Array.from(integerPart, (ch) => {
      const digit = asciiDigit(ch.codePointAt(0)!);
      return digit >= 0 ? String(digit) : ',';
    }).join('');
    checkGroups(input, asciiInteger, groupSizes(locale, detected));
  }

  return parseText(input, detected as C, locale, options, false);
}
