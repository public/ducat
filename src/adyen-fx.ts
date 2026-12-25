// Adyen exchange rates as exact Rates, from settlement details report rows.
import { exchangeRate, isRealDay, type Rate, type RateInfo } from './rate.js';

// UTC offsets, in minutes, of the zone abbreviations that name one offset. Ambiguous ones are left
// out on purpose: IST is India, Ireland or Israel; CST is US Central or China; BST is British or
// Bangladesh.
const ZONE_OFFSET_MINUTES: Readonly<Record<string, number>> = {
  UTC: 0,
  GMT: 0,
  WET: 0,
  WEST: 60,
  CET: 60,
  CEST: 120,
  EET: 120,
  EEST: 180,
  MSK: 180,
  SGT: 480,
  HKT: 480,
  JST: 540,
  KST: 540,
  AEST: 600,
  AEDT: 660,
  NZST: 720,
  NZDT: 780,
  EST: -300,
  EDT: -240,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
};

const LOCAL_TIME = /^(\d{4}-\d\d-\d\d)[ T](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?$/;
const NUMERIC_OFFSET = /^(?:UTC|GMT)?\s*([+-])(\d{1,2})(?::?(\d\d))?$/;

// Real UTC offsets run from -12:00 to +14:00.
const MAX_OFFSET_MINUTES = 14 * 60;

/** The zone's offset in minutes, or undefined when it can't be read unambiguously. */
function offsetMinutes(zone: string): number | undefined {
  const named = ZONE_OFFSET_MINUTES[zone.toUpperCase()];
  if (named !== undefined) {
    return named;
  }
  const numeric = NUMERIC_OFFSET.exec(zone);
  if (numeric === null) {
    return undefined;
  }
  const hours = Number(numeric[2]);
  const minutes = Number(numeric[3] ?? 0);
  const total = hours * 60 + minutes;
  if (minutes >= 60 || total > MAX_OFFSET_MINUTES) {
    return undefined;
  }
  return numeric[1] === '-' ? -total : total;
}

// Building an Intl.DateTimeFormat is far slower than using one, and a report has thousands of rows
// in one zone, so keep one formatter per zone. The bound stops a stream of distinct zone names
// (case variants are accepted by Intl) from growing the cache without limit.
const MAX_CACHED_FORMATTERS = 32;
const formatters = /* @__PURE__ */ new Map<string, Intl.DateTimeFormat>();

/** The cached wall-clock formatter for an IANA time zone. */
function wallClockFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (formatter !== undefined) {
    return formatter;
  }

  formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    era: 'short',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  });
  if (formatters.size >= MAX_CACHED_FORMATTERS) {
    formatters.clear();
  }
  formatters.set(timeZone, formatter);
  return formatter;
}

/** The UTC milliseconds of these UTC fields, keeping years 0000 to 0099 literal. */
function utcMilliseconds(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millis: number,
): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millis);
  return date.getTime();
}

/** The offset of an IANA time zone at a UTC instant, in milliseconds. */
function ianaOffsetMilliseconds(timeZone: string, utcMs: number): number {
  const parts = wallClockFormatter(timeZone).formatToParts(new Date(utcMs));
  const field = (type: string): number => Number(parts.find((part) => part.type === type)!.value);
  const era = parts.find((part) => part.type === 'era')?.value;
  const year = era === 'BC' ? 1 - field('year') : field('year');
  const wallClockAsUtc = utcMilliseconds(
    year,
    field('month'),
    field('day'),
    field('hour'),
    field('minute'),
    field('second'),
    0,
  );
  return wallClockAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * The UTC instant of a wall-clock time in an IANA zone, summer time included. A wall time the clocks
 * pass twice (a fold) is the earlier instant, and one they skip (a gap) is pushed forward by the gap,
 * as Temporal's 'compatible' disambiguation does.
 */
function ianaToUtc(localAsUtcMs: number, timeZone: string): number {
  // The offsets a day either side bracket any clock change at this wall time; each gives one
  // candidate instant, which is a real reading of the wall time if the zone has that offset there.
  const before = ianaOffsetMilliseconds(timeZone, localAsUtcMs - 86_400_000);
  const after = ianaOffsetMilliseconds(timeZone, localAsUtcMs + 86_400_000);
  const byBefore = localAsUtcMs - before;
  const byAfter = localAsUtcMs - after;
  // In a fold both candidates read back (take byBefore, the earlier); in a gap neither does, and
  // byBefore is the wall time pushed forward by the gap. Only past a change is it byAfter.
  return before === after ||
    ianaOffsetMilliseconds(timeZone, byBefore) === before ||
    ianaOffsetMilliseconds(timeZone, byAfter) !== after
    ? byBefore
    : byAfter;
}

/** Creation Date as a UTC instant when its zone is known; otherwise its local day. */
function creationAsOf(
  created: string,
  label: string | undefined,
  timeZone: string | undefined,
): string | undefined {
  const local = LOCAL_TIME.exec(created.trim());
  if (local === null) {
    return /^\d{4}-\d\d-\d\d/.test(created) ? created.slice(0, 10) : undefined;
  }
  const date = local[1]!;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const hour = Number(local[2]);
  const minute = Number(local[3]);
  const second = local[4] === undefined ? 0 : Number(local[4]);
  const fraction = local[5];
  const millis = fraction === undefined ? 0 : Number(fraction.slice(0, 3).padEnd(3, '0'));
  if (
    !isRealDay(year, month, day) ||
    hour > 24 ||
    minute > 59 ||
    second > 59 ||
    (hour === 24 && (minute !== 0 || second !== 0 || millis !== 0))
  ) {
    throw new RangeError(`Invalid Creation Date ${created}`);
  }
  const localAsUtcMs = utcMilliseconds(year, month, day, hour, minute, second, millis);
  if (timeZone !== undefined) {
    return new Date(ianaToUtc(localAsUtcMs, timeZone)).toISOString();
  }
  const offset = label === undefined ? undefined : offsetMinutes(label.trim());
  if (offset === undefined) {
    return date;
  }
  return new Date(localAsUtcMs - offset * 60_000).toISOString();
}

/** Options for adyenRate. */
export interface AdyenRateOptions {
  /**
   * The account's IANA time zone ('Europe/Amsterdam'). When given, Creation Date is read in it,
   * summer time included, and the TimeZone column is not used.
   */
  readonly timeZone?: string;
}

/** A settlement details report row, keyed by column name (as from a CSV parser with headers). */
export type AdyenSettlementRow = Readonly<Record<string, string | undefined>>;

/**
 * The rate in a settlement details report row: "The exchange rate used for converting the gross
 * amount into the net amount", Gross Currency → Net Currency (1 when they are the same). The
 * decimal string is kept exactly. `asOf` comes from Creation Date, which Adyen gives in local time,
 * with the zone in the TimeZone column. Pass `{ timeZone: 'Europe/Amsterdam' }` (the account's IANA
 * zone) to read it correctly all year. Without it, an unambiguous abbreviation (CET, PST, ...) or
 * offset (+01:00) is taken literally: Adyen's documentation doesn't say whether the column switches
 * to CEST in summer, and if it doesn't, a literal CET is an hour off then. Any other label gives
 * the local day, which can be a day off from UTC. `undefined` when the row has no rate. For
 * externally settled payments Adyen lists its reference rate, not the acquirer's, so check those
 * with impliedRate().
 */
export function adyenRate(row: AdyenSettlementRow, options?: AdyenRateOptions): Rate | undefined {
  const gross = row['Gross Currency'];
  const net = row['Net Currency'];
  const rate = row['Exchange Rate']?.trim();
  if (gross === undefined || gross === '' || net === undefined || net === '') {
    return undefined;
  }
  if (rate === undefined || rate === '') {
    return undefined;
  }

  const created = row['Creation Date'];
  let info: RateInfo = { source: 'adyen' };
  const asOf =
    created === undefined ? undefined : creationAsOf(created, row['TimeZone'], options?.timeZone);
  if (asOf !== undefined) {
    info = { source: 'adyen', asOf };
  }
  return exchangeRate(gross, net, rate, info);
}
