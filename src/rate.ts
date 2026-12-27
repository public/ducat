// Exchange rates as exact rationals with metadata. A Rate never loses digits: inverses,
// compositions and margins are exact products of ratios, and rounding happens once, when an amount
// is converted.
import { currencyExponent } from './currency.js';
import {
  formatScaled,
  POW10,
  pow10n,
  ratio,
  ratioToDecimal,
  normalizeMinor,
  type Factor,
  type Ratio,
} from './decimal.js';
import {
  CurrencyMismatchError,
  make,
  resolveScale,
  roundWithPolicy,
  type CurrencyInput,
  type Money,
  type RoundingInput,
  type RoundingPolicy,
} from './money.js';
import {
  DEFAULT_ROUNDING,
  divideAndRound,
  divideAndRoundBigint,
  type RoundingMode,
} from './rounding.js';

const MAX_SAFE_MINOR = Number.MAX_SAFE_INTEGER;

/** How a rate was quoted. `inverse()` swaps 'bid' and 'ask'. */
export type RateType = 'mid' | 'bid' | 'ask' | (string & {});

/**
 * How a source published a rate, kept with the Rate for audit and display. The published direction
 * is `from` → `to`, or `to` → `from` when `inverted`.
 */
export interface RateQuote {
  /** The number exactly as published, trailing zeros included ('136.80'). */
  readonly rate: string;
  /**
   * How many units of the published direction's first currency the number is for: 100 for "NOK
   * per 100 JPY". Omitted for 1.
   */
  readonly per?: number;
  /** The source quoted `to` → `from`; this Rate is its exact inverse. */
  readonly inverted?: boolean;
}

/**
 * Where a rate came from. `asOf`, `availableAt` and `validUntil` are ISO-8601 calendar dates
 * ('2026-11-06') or instants ('YYYY-MM-DDTHH:MM[:SS[.sss]]' with 'Z' or '±HH:MM'), or a Date.
 */
export interface RateInfo {
  readonly source?: string;
  /** The date or time the rate applies to. */
  readonly asOf?: string | Date;
  /**
   * When the rate was published. A lookup for an earlier time doesn't get it, so a historical
   * lookup sees only what was known then. A date means from the start of that UTC day.
   */
  readonly availableAt?: string | Date;
  /** The last date or time the rate applies to. A date is valid all day (UTC). */
  readonly validUntil?: string | Date;
  readonly type?: RateType;
  /** The rate as the source published it. */
  readonly quote?: RateQuote;
}

/** Options for converting an amount. */
export interface ConvertOptions {
  /** Result scale (default: the target currency's exponent). */
  readonly scale?: number;
  /**
   * Throw RateExpiredError when the rate has a `validUntil` that has passed (by the system clock).
   * Off by default: ducat reads no clock unless asked to.
   */
  readonly strictValidity?: boolean;
}

/** Thrown by a strict-validity conversion with a rate past its `validUntil`. */
export class RateExpiredError extends RangeError {
  readonly validUntil: string;

  constructor(from: string, to: string, validUntil: string) {
    super(`Exchange rate ${from}→${to} expired at ${validUntil}`);
    this.name = 'RateExpiredError';
    this.validUntil = validUntil;
  }
}

/**
 * The JSON form of a Rate: the exact decimal string, or "num/den" when it doesn't terminate within
 * 1,000 places.
 */
export interface RateJSON {
  from: string;
  to: string;
  rate: string;
  source?: string;
  asOf?: string;
  availableAt?: string;
  validUntil?: string;
  type?: string;
  /** Present only when it says more than `rate` does: a `per` or an inverted quote. */
  quote?: RateQuote;
  derivedFrom?: RateJSON[];
}

type MutableInfo = {
  source?: string;
  asOf?: string;
  availableAt?: string;
  validUntil?: string;
  type?: RateType;
  quote?: RateQuote;
};
/** RateInfo that may also hold explicit undefineds (as optional parameters do). */
type LooseInfo = { readonly [Key in keyof RateInfo]?: RateInfo[Key] | undefined };

const OPPOSITE_SIDE: Record<string, RateType> = { bid: 'ask', ask: 'bid' };

const ISO_DATE = /^\d{4}-\d\d-\d\d$/;
const ISO_INSTANT =
  /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(?:Z|([+-])(\d\d):(\d\d))$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/**
 * @internal
 * Whether year-month-day is a day of the proleptic Gregorian calendar.
 */
export function isRealDay(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const limit = month === 2 && leapYear ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= limit;
}

/** A strict ISO time as stored, or undefined when it isn't one. */
function parseIsoTime(text: string): string | undefined {
  if (ISO_DATE.test(text)) {
    const year = Number(text.slice(0, 4));
    const month = Number(text.slice(5, 7));
    const day = Number(text.slice(8, 10));
    return isRealDay(year, month, day) ? text : undefined;
  }
  const parts = ISO_INSTANT.exec(text);
  if (parts === null) {
    return undefined;
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = parts[6] === undefined ? 0 : Number(parts[6]);
  const fraction = parts[7];
  const millis = fraction === undefined ? 0 : Number(fraction.padEnd(3, '0'));
  const offsetHours = parts[9] === undefined ? 0 : Number(parts[9]);
  const offsetMinutes = parts[10] === undefined ? 0 : Number(parts[10]);
  if (
    !isRealDay(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHours > 23 ||
    offsetMinutes > 59
  ) {
    return undefined;
  }
  const offset = (parts[8] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
  // Built with setters because Date.UTC reads years 0 to 99 as 1900 to 1999.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  const utc = new Date(date.getTime() - offset * 60_000);
  const utcYear = utc.getUTCFullYear();
  if (utcYear < 0 || utcYear > 9999) {
    return undefined;
  }
  return utc.toISOString();
}

/**
 * @internal
 * Reads the strict time grammar: a real calendar day stays as given ('2026-11-06'), and an instant
 * ('YYYY-MM-DDTHH:MM[:SS[.sss]]' followed by 'Z' or '±HH:MM') becomes UTC ISO
 * ('2026-11-06T15:00:00.000Z'), so that times with different offsets compare correctly as strings.
 * Any other string throws RangeError; a Date is accepted as it is.
 */
export function toIsoString(time: string | Date): string {
  if (time instanceof Date) {
    if (Number.isNaN(time.getTime())) {
      throw new RangeError(`Invalid date or time ${String(time)}`);
    }
    return time.toISOString();
  }
  const iso = parseIsoTime(time);
  if (iso === undefined) {
    throw new RangeError(`Invalid date or time ${String(time)}`);
  }
  return iso;
}

/** A date as the first instant of its UTC day; an instant as it is. */
function asInstant(time: string): string {
  return ISO_DATE.test(time) ? `${time}T00:00:00.000Z` : time;
}

/**
 * @internal
 * Whether `time` has come by `at`. A date `at` means the whole of that UTC day, so anything on or
 * before that day counts; a date `time` means the start of its day.
 */
export function hasStarted(time: string, at: string | Date): boolean {
  const instant = toIsoString(at);
  if (ISO_DATE.test(instant)) {
    return time.slice(0, 10) <= instant;
  }
  return asInstant(time) <= instant;
}

/**
 * The last instant a `validUntil` covers: an instant is valid up to and including itself, and a
 * date all day (UTC), so through 23:59:59.999 (instants have millisecond precision). It ends at
 * 00:00:00.000Z the next day.
 */
function lastValidInstant(validUntil: string): string {
  return ISO_DATE.test(validUntil) ? `${validUntil}T23:59:59.999Z` : validUntil;
}

/** @internal Whether `validUntil` (a date: valid all day, UTC) has passed at `at`. */
export function hasEnded(validUntil: string, at: string | Date): boolean {
  return asInstant(toIsoString(at)) > lastValidInstant(validUntil);
}

/**
 * The `validUntil` that ends first, compared as times by `lastValidInstant` (a date covers its
 * whole UTC day); on a tie, the instant form. Undefined = no limit.
 */
function earliestValidUntil(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  const [firstEnd, secondEnd] = [lastValidInstant(first), lastValidInstant(second)];
  if (firstEnd !== secondEnd) {
    return firstEnd < secondEnd ? first : second;
  }
  return ISO_DATE.test(first) ? second : first;
}

/**
 * The earlier of two ISO-8601 strings (one format compares lexicographically), or the later one
 * with `later`. An undefined one doesn't count: the other is returned, since a lookup reads a
 * missing date as no limit, and keeping the known one is what stops a composite being used before
 * that input existed. A date compares as the start of its day, which is right for `asOf` and
 * `availableAt`; `validUntil` uses `earliestValidUntil`.
 */
function earlier(
  first: string | undefined,
  second: string | undefined,
  later?: boolean,
): string | undefined {
  if (first === undefined) {
    return second;
  }
  if (second === undefined) {
    return first;
  }
  if (later === true) {
    return first >= second ? first : second;
  }
  return first <= second ? first : second;
}

/**
 * minor × rate × 10^scaleShift, rounded once with `rounding`. This is the kernel of every
 * conversion: `scaleShift` is the result scale minus the input scale. Pure, and `rate.den > 0` by
 * construction.
 */
export function multiplyByRatioAtScale(
  minor: number | bigint,
  rate: Ratio,
  scaleShift: number,
  rounding: RoundingMode,
): number | bigint {
  // Fast path: all factors are safe integers, so a product that stays in the safe range is exact.
  // `rate.n === rate.n` is false only for NaN, which marks a numerator that isn't a safe integer.
  const rateIsSafe = rate.n === rate.n && rate.d === rate.d;
  if (typeof minor === 'number' && rateIsSafe && scaleShift >= -15 && scaleShift <= 15) {
    let numerator = rate.n;
    let denominator = rate.d;
    if (scaleShift > 0) {
      numerator *= POW10[scaleShift]!;
    } else if (scaleShift < 0) {
      denominator *= POW10[-scaleShift]!;
    }

    if (numerator <= MAX_SAFE_MINOR && denominator <= MAX_SAFE_MINOR) {
      const product = minor * numerator;
      if (product <= MAX_SAFE_MINOR && product >= -MAX_SAFE_MINOR) {
        return divideAndRound(product, denominator, rounding);
      }
    }
  }

  // Slow path: the same single division, in bigint.
  let numerator = BigInt(minor) * rate.num;
  let denominator = rate.den;
  if (scaleShift > 0) {
    numerator *= pow10n(scaleShift);
  } else if (scaleShift < 0) {
    denominator *= pow10n(-scaleShift);
  }
  return normalizeMinor(divideAndRoundBigint(numerator, denominator, rounding));
}

/**
 * An exact exchange rate: one unit of `from` is worth `ratio` units of `to`. Build it with
 * `exchangeRate()`. Derived rates (`inverse`, `andThen`, `withMargin`, `round`) keep their inputs
 * in `derivedFrom`, the audit chain. Their `asOf` is the oldest of their inputs' and their
 * `validUntil` the earliest, counting only the inputs that have one: an undated input leaves the
 * `asOf` to the others, and its age is unknown.
 */
export class Rate<From extends string = string, To extends string = string> {
  readonly from: From;
  readonly to: To;
  readonly ratio: Ratio;
  // The optional fields are `declare`d, so only the ones that are set exist on an instance: class
  // field semantics would otherwise define them all as undefined.
  declare readonly source?: string;
  declare readonly asOf?: string;
  declare readonly availableAt?: string;
  declare readonly validUntil?: string;
  declare readonly type?: RateType;
  declare readonly quote?: RateQuote;
  declare readonly derivedFrom?: readonly Rate[];

  /** @internal use exchangeRate() */
  constructor(from: From, to: To, rate: Ratio, info?: RateInfo, derivedFrom?: readonly Rate[]) {
    // Rebuilt so that a hand-made Ratio object is reduced, has a positive denominator, and has
    // number fields that match its bigints (the fast path relies on them).
    const normalized = ratio(rate.num, rate.den);
    if (normalized.num <= 0n) {
      throw new RangeError('Exchange rate must be positive');
    }
    this.from = from;
    this.to = to;
    this.ratio = normalized;

    // Only defined fields are assigned, so rates compare and serialise without undefined keys.
    const writable = this as { -readonly [Key in keyof Rate]?: unknown };
    const quote = info?.quote;
    if (quote !== undefined) {
      // The quote must describe this rate exactly: rate = quote / per, or per / quote when
      // inverted. Otherwise toString, or the inverse's (which flips `inverted`), would print a
      // number that isn't the rate. ratio() caches strings, so for a rate built from the same text
      // this is two lookups.
      // A quote is a published positive price for a positive whole number of units.
      const published = ratio(quote.rate);
      if (published.num <= 0n) {
        throw new RangeError(`Quote ${quote.rate} isn't a positive rate`);
      }
      if (quote.per !== undefined && !(Number.isSafeInteger(quote.per) && quote.per > 0)) {
        throw new RangeError(`A quote's per is a positive integer, got ${quote.per}`);
      }
      const per = BigInt(quote.per ?? 1);
      const quoted =
        quote.inverted === true
          ? ratio(published.den * per, published.num)
          : ratio(published.num, published.den * per);
      if (quoted.num !== normalized.num || quoted.den !== normalized.den) {
        throw new RangeError(`Quote ${quote.rate} isn't the rate ${from}→${to}`);
      }
    }
    if (info !== undefined) {
      Object.assign(this, infoOf(info));
    }
    if (derivedFrom !== undefined) {
      writable.derivedFrom = derivedFrom;
    }
  }

  /** The exact reciprocal, `to` → `from`. A bid becomes an ask and vice versa. */
  inverse(): Rate<To, From> {
    let type = this.type;
    if (type !== undefined) {
      type = OPPOSITE_SIDE[type] ?? type;
    }
    const reciprocal = ratio(this.ratio.den, this.ratio.num);
    let info = timingOf(this, type);
    // The published number reads the other way round now, so the inverse of a quoted rate keeps
    // its digits too: the inverse of CAD→USD quoted as 1.3650 inverted prints '1.3650'.
    const quote = this.quote;
    if (quote !== undefined) {
      const { inverted, ...rest } = quote;
      info = { ...info, quote: inverted === true ? rest : { ...rest, inverted: true } };
    }
    return new Rate(this.to, this.from, reciprocal, info, [this]);
  }

  /**
   * The exact composite `from` → `next.to`. Nothing is rounded: converting with it rounds once.
   * (Named `andThen`, not `then`, so that a Rate is never mistaken for a promise.)
   */
  andThen<Next extends string>(next: Rate<To, Next>): Rate<From, Next> {
    if (next.from !== this.to) {
      throw new CurrencyMismatchError(this.to, next.from);
    }
    const product = ratio(this.ratio.num * next.ratio.num, this.ratio.den * next.ratio.den);

    // A composite keeps a type only when both legs agree, so it can't be mislabelled.
    let type: RateType | undefined;
    if (this.type === next.type) {
      type = this.type;
    }
    // A composite is known only once both legs are, and is valid only while both are.
    const asOf = earlier(this.asOf, next.asOf);
    const availableAt = earlier(this.availableAt, next.availableAt, true);
    const validUntil = earliestValidUntil(this.validUntil, next.validUntil);
    const info = timing(asOf, availableAt, validUntil, type);
    return new Rate(this.from, next.to, product, info, [this, next]);
  }

  /** This rate × (1 + margin), exactly: `withMargin('-0.02')` gives 2% less `to` per `from`. */
  withMargin(margin: Factor): Rate<From, To> {
    const marginRatio = ratio(margin);
    const numerator = this.ratio.num * (marginRatio.den + marginRatio.num);
    const denominator = this.ratio.den * marginRatio.den;
    return new Rate(this.from, this.to, ratio(numerator, denominator), timingOf(this), [this]);
  }

  /**
   * A new Rate rounded to `places` decimals, for businesses that quote rounded (e.g. inverse)
   * rates.
   */
  round(places: number, rounding: RoundingMode = 'halfEven'): Rate<From, To> {
    const rounded = ratio(this.toDecimal(places, rounding));
    return new Rate(this.from, this.to, rounded, timingOf(this, this.type), [this]);
  }

  /** The rate with exactly `places` decimals, for display. The Rate itself keeps every digit. */
  toDecimal(places: number, rounding: RoundingMode = 'halfEven'): string {
    const scaled = divideAndRoundBigint(this.ratio.num * pow10n(places), this.ratio.den, rounding);
    return formatScaled(scaled, places);
  }

  /**
   * The exact rate: '1.1165', or '2000/2233' when its decimal expansion doesn't terminate within
   * 1,000 places, the most ratio() reads. A rate published one unit for one unit keeps the
   * published digits ('136.80').
   */
  toString(): string {
    const quote = this.quote;
    if (quote !== undefined && quote.per === undefined && quote.inverted !== true) {
      return quote.rate;
    }
    return ratioToDecimal(this.ratio) ?? `${this.ratio.num}/${this.ratio.den}`;
  }

  /** The rate, its metadata and its audit chain as JSON. `rateFromJSON` reverses it. */
  toJSON(): RateJSON {
    const { quote, ...info } = infoOf(this);
    const json: RateJSON = { from: this.from, to: this.to, rate: this.toString(), ...info };
    // A direct quote is the `rate` string itself, so only a scaled or inverted one is written.
    if (quote !== undefined && (quote.per !== undefined || quote.inverted === true)) {
      json.quote = quote;
    }
    if (this.derivedFrom !== undefined) {
      json.derivedFrom = this.derivedFrom.map((input) => input.toJSON());
    }
    return json;
  }

  /**
   * Whether `validUntil` has passed at `now` (default: the system clock). A date is valid all day
   * (UTC).
   */
  isExpired(now: string | Date = new Date()): boolean {
    if (this.validUntil === undefined) {
      return false;
    }
    return hasEnded(this.validUntil, now);
  }

  /**
   * Whether the rate had been published by `at`: always, without an `availableAt`. A date `at`
   * means by the end of that UTC day.
   */
  isAvailable(at: string | Date): boolean {
    if (this.availableAt === undefined) {
      return true;
    }
    return hasStarted(this.availableAt, at);
  }

  /**
   * @internal With `strictValidity`, throws RateExpiredError when `validUntil` has passed. Every
   * conversion that takes ConvertOptions calls it, so the check can't differ between them.
   */
  checkValidity(options: ConvertOptions | undefined): void {
    if (options?.strictValidity === true && this.validUntil !== undefined && this.isExpired()) {
      throw new RateExpiredError(this.from, this.to, this.validUntil);
    }
  }

  /**
   * Converts `money`, rounding once: with a mode, to the target currency's exponent (or
   * `options.scale`); with a rounding policy, to the policy's scale and increment.
   */
  convert(
    money: Money<From>,
    rounding: RoundingInput = DEFAULT_ROUNDING,
    options?: ConvertOptions,
  ): Money<To> {
    if (money.currency !== this.from) {
      throw new CurrencyMismatchError(this.from, money.currency);
    }
    this.checkValidity(options);
    if (typeof rounding === 'function') {
      return convertWithPolicy(money, this.to, this.ratio, rounding, options);
    }
    const scale = resolveScale(this.to, options?.scale);
    const minor = multiplyByRatioAtScale(money.minor, this.ratio, scale - money.scale, rounding);
    return make(this.to, minor, scale);
  }
}

/**
 * @internal
 * money × rate in `to`, rounded once by a policy. The amount is relabelled `to` at its own scale,
 * so the policy rounds the product exactly as it would a multiplication in `to`: to its scale
 * (default `to`'s exponent) and increment, checking its currency against `to`.
 */
export function convertWithPolicy<To extends string>(
  money: Money,
  to: To,
  rate: Ratio,
  policy: RoundingPolicy,
  options?: ConvertOptions,
): Money<To> {
  // Two scales would leave it unclear which one the result has.
  if (options?.scale !== undefined) {
    throw new TypeError('options.scale with a rounding policy');
  }
  // a policy with its own scale would never look `to` up, and so never refuse a non-string
  if (typeof to !== 'string') {
    currencyExponent(to);
  }
  return roundWithPolicy(make(to, money.minor, money.scale), rate, policy);
}

/** The metadata fields of `info` that are defined (no undefined keys). */
function infoOf(info: LooseInfo): MutableInfo {
  const defined: MutableInfo = {};
  if (info.source !== undefined) {
    defined.source = info.source;
  }
  if (info.asOf !== undefined) {
    defined.asOf = toIsoString(info.asOf);
  }
  if (info.availableAt !== undefined) {
    defined.availableAt = toIsoString(info.availableAt);
  }
  if (info.validUntil !== undefined) {
    defined.validUntil = toIsoString(info.validUntil);
  }
  if (info.type !== undefined) {
    defined.type = info.type;
  }
  if (info.quote !== undefined) {
    defined.quote = info.quote;
  }
  return defined;
}

function timing(
  asOf?: string,
  availableAt?: string,
  validUntil?: string,
  type?: RateType,
): RateInfo {
  return infoOf({ asOf, availableAt, validUntil, type });
}

/**
 * A derived rate keeps the timing of its input; the input's source stays with it, in derivedFrom.
 */
function timingOf(input: Rate, type?: RateType): RateInfo {
  return timing(input.asOf, input.availableAt, input.validUntil, type);
}

// A published decimal whose canonical form drops digits: trailing fraction zeros only. Leading
// zeros ('01.50') aren't published digits, so those are left to the canonical form.
const PUBLISHED_DECIMAL = /^(?:0|[1-9]\d*)\.\d*0$/;

/**
 * Keeps the published digits of `text` on a Rate just built from it, when its canonical form would
 * drop some ('1.1650' prints as '1.165'). Assigned directly: the quote is the rate's own text, so
 * there is nothing to check, and building a rate inline stays cheap.
 */
function keepDigits<R extends Rate>(rate: R, text: Factor): R {
  // Only a last character of '0' can be dropped, so most rates are settled by one comparison.
  const dropsDigits =
    typeof text === 'string' &&
    text.charCodeAt(text.length - 1) === 48 &&
    rate.quote === undefined &&
    PUBLISHED_DECIMAL.test(text);
  if (dropsDigits) {
    (rate as { quote?: RateQuote }).quote = { rate: text };
  }
  return rate;
}

/**
 * An exact rate pinned to a currency pair, so converting the wrong currency is a type error. Give
 * the rate as a decimal string ('1.1165', every digit kept), a "num/den" string, a bigint or a
 * Ratio. Numbers are read at their shortest decimal form (1.234 is exactly 1234/1000).
 *
 *     const eurUsd = exchangeRate('EUR', 'USD', '1.1165', { source: 'ECB', asOf: '2026-11-06' });
 *     eurUsd.convert(money('100', 'EUR'), 'halfEven');   // 111.65 USD
 *     eurUsd.inverse().ratio                             // 2000/2233, exactly
 */
export function exchangeRate<From extends CurrencyInput, To extends CurrencyInput>(
  from: From,
  to: To,
  rate: Factor,
  info?: RateInfo,
): Rate<From, To> {
  return keepDigits(new Rate(from, to, ratio(rate), info), rate);
}

/** Rebuilds a Rate, with its audit chain, from `rate.toJSON()`. */
export function rateFromJSON(json: RateJSON): Rate {
  const derivedFrom = json.derivedFrom?.map(rateFromJSON);
  const rate = new Rate(json.from, json.to, ratio(json.rate), infoOf(json), derivedFrom);
  return keepDigits(rate, json.rate);
}

/** Whether `value` is a Rate. */
export function isRate(value: unknown): value is Rate {
  return value instanceof Rate;
}

/**
 * The exact rate a processor actually applied: settled ÷ presented. Use it to audit a quoted rate,
 * which after the processor's own rounding often doesn't reproduce the settled amount.
 *
 *     impliedRate(money('10.00', 'EUR'), money('12.34', 'USD'))   // EUR→USD 1.234
 */
export function impliedRate<From extends string, To extends string>(
  presented: Money<From>,
  settled: Money<To>,
  info?: RateInfo,
): Rate<From, To> {
  // (settled.minor / 10^settled.scale) ÷ (presented.minor / 10^presented.scale)
  const numerator = BigInt(settled.minor) * pow10n(presented.scale);
  const denominator = BigInt(presented.minor) * pow10n(settled.scale);
  return new Rate(presented.currency, settled.currency, ratio(numerator, denominator), info);
}
