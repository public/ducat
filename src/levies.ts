// `@ducatjs/money/levies`: taxes, duties and fees by rules the caller supplies
// (docs/explanation/tax-design.md). ducat ships no rates and doesn't decide which levy applies.
// Built so far: percent rates, `base`, both price kinds, rounding per line, rate and document, cash
// rounding of the total, conditions, bounds, consignments and amounts in other currencies.
//
// Amounts are bigints in units of 10^-scale of the rule's rounding (only the payable may need more
// decimals), percents are exact ratios, and every value of a caller's is read once.
import { currencyExponent } from './currency.js';
import { checkScale, parseDecimal, pow10n, ratio, type Ratio } from './decimal.js';
import { ExactMoney } from './exact.js';
import { fromMinor, isMoney, toScaledUnits, type Money } from './money.js';
import type { Rate } from './rate.js';
import { divideAndRoundBigint } from './rounding.js';

/** How a levy is rounded: the modes under which a credit note mirrors its invoice. */
export type Mode = 'halfEven' | 'halfExpand' | 'halfTrunc' | 'expand' | 'trunc' | 'unnecessary';

export interface LevyRate {
  /** A decimal ('7.7') or a ratio ('1/3'); may be negative. */
  readonly percent: string;
}

export interface Rounding {
  /** Round each line's amount, each levy's sum over the lines, or one sum of all such levies. */
  readonly level: 'line' | 'rate' | 'document';
  /** Decimal places (default: the currency's exponent). */
  readonly scale?: number;
  /** A count of 10^-scale units to round to (default 1). */
  readonly increment?: number;
  /** Default 'halfExpand'. */
  readonly mode?: Mode;
}

/** A test on a sum of amounts and earlier levies: its magnitude against a threshold. */
export interface Condition {
  /** Sum over the line, over the lines of its consignment, or over every line. */
  readonly on: 'line' | 'consignment' | 'document';
  /** Amount names and earlier levy ids, summed. */
  readonly of: readonly string[];
  readonly is: 'atLeast' | 'over' | 'upTo' | 'below';
  readonly amount: { readonly amount: string; readonly currency: string };
}

/** A least or most magnitude of a levy. */
export interface Bound {
  /** A decimal, zero or more. */
  readonly amount: string;
  /** Default: the rule's currency. */
  readonly currency?: string;
  /** Per line, or over the levy's amounts of a consignment or of the document. */
  readonly per: 'line' | 'consignment' | 'document';
}

/** A rule as plain JSON data. `levyRule` returns one it has checked. */
export interface LevyRule {
  /** Copied into the result, for audit. */
  readonly id?: string;
  readonly currency: string;
  readonly prices: 'exclusive' | 'inclusive';
  /** The amounts each line gives (default `['price']`). */
  readonly amounts?: readonly string[];
  /** In the order they are calculated. */
  readonly levies: readonly {
    readonly id: string;
    readonly rate: LevyRate;
    /** Amount names and earlier levy ids (default: all amounts). */
    readonly base?: readonly string[];
    /** All must hold, else the levy is zero on the line (exclusive prices only). */
    readonly when?: readonly Condition[];
    /** `min` and `max` have one `per` (exclusive prices only). */
    readonly min?: Bound;
    readonly max?: Bound;
    /** Replaces the rule's `rounding` as a whole, for this levy (exclusive prices only). */
    readonly rounding?: Rounding;
  }[];
  readonly rounding: Rounding;
  /** Rounds the gross once more, as for cash. `scale` defaults to the currency's exponent. */
  readonly payable?: Omit<Rounding, 'level'>;
}

export interface LevyDocument {
  readonly lines: readonly {
    readonly id: string;
    /** Every name of the rule's `amounts`, and no other. */
    readonly amounts: Readonly<Record<string, Money>>;
    /** The ids of the levies that apply to this line. */
    readonly levies: readonly string[];
    /** The lines with one value are one consignment. */
    readonly consignment?: string;
  }[];
  /** For amounts, thresholds and bounds in another currency: the direct rate of each pair. */
  readonly rates?: readonly Rate[];
}

/** One levy's total over the lines. `residual` is `exact − amount`. */
export interface LevyTotal {
  readonly id: string;
  readonly base: Money;
  readonly rate: LevyRate;
  readonly exact: ExactMoney;
  readonly amount: Money;
  readonly residual: ExactMoney;
}

/** One levy on one line. */
export interface LevyCell extends LevyTotal {
  readonly decided: {
    /** For each condition, whether it held and the signed sum it compared. */
    readonly when?: readonly { readonly met: boolean; readonly compared: ExactMoney }[];
    /** The bound that changed the value. */
    readonly bound?: 'min' | 'max';
  };
}

/** An exchange rate used. An amount or a bound is converted and rounded, a threshold isn't. */
export type Conversion =
  | {
      readonly what: 'amount';
      readonly line: string;
      readonly name: string;
      readonly from: Money;
      readonly rate: Rate;
      readonly amount: Money;
      readonly residual: ExactMoney;
    }
  | {
      readonly what: 'bound';
      readonly levy: string;
      readonly bound: 'min' | 'max';
      readonly from: Money;
      readonly rate: Rate;
      readonly amount: Money;
      readonly residual: ExactMoney;
    }
  | { readonly what: 'threshold'; readonly levy: string; readonly rate: Rate };

export interface Assessment {
  /** The rule's `id`, if it has one. */
  readonly rule?: string;
  readonly lines: readonly {
    readonly id: string;
    readonly net: Money;
    /** Exact net less `net`: zero for exclusive prices. */
    readonly netResidual: ExactMoney;
    readonly levies: readonly LevyCell[];
    readonly gross: Money;
  }[];
  /** One per levy that a line names, in the rule's order. A `base` leaves failed conditions out. */
  readonly totals: readonly LevyTotal[];
  /** The amounts converted, then each levy's thresholds and bounds in the rule's order. */
  readonly conversions: readonly Conversion[];
  readonly net: Money;
  /** `net` plus every total. */
  readonly gross: Money;
  /** `payable − gross`: zero without `payable` in the rule. */
  readonly adjustment: Money;
  readonly payable: Money;
}

// --- reading: the ledger's rules (src/ledger.ts), copied so that neither entry carries the other --

type Values = Readonly<Record<string, unknown>>;

const quoted = JSON.stringify;

function object(value: unknown, what: string): Values {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${what} must be an object`);
  }
  return value as Values;
}

/** Whether `source` only inherits `name` from Object.prototype, of this realm or another. */
function fromObjectPrototype(source: object, name: string): boolean {
  let owner: object = source;
  while (!Object.hasOwn(owner, name)) {
    owner = Object.getPrototypeOf(owner) as object;
  }
  return (
    owner !== source &&
    Object.getPrototypeOf(owner) === null &&
    Object.hasOwn(owner, 'hasOwnProperty')
  );
}

/** Refuses a field that isn't `known`, inherited ones too; `undefined` is absent. */
function fields(value: unknown, what: string, known: readonly string[]): Values {
  const source = object(value, what);
  for (const name in source) {
    if (!known.includes(name) && !fromObjectPrototype(source, name) && source[name] !== undefined) {
      throw new TypeError(`Unknown field "${name}" of ${what}`);
    }
  }
  return source;
}

function string(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${what} must be a string`);
  }
  return value;
}

function filled(value: unknown, what: string): string {
  const text = string(value, what);
  if (text === '') {
    throw new RangeError(`${what} is empty`);
  }
  return text;
}

/** A copy of an array, its length and each index read once. */
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${what} must be an array`);
  }
  return Array.from({ length: value.length }, (_, index) => (value as unknown[])[index]);
}

// --- the rule ----------------------------------------------------------------------------------

const MODES: readonly string[] = [
  'halfEven',
  'halfExpand',
  'halfTrunc',
  'expand',
  'trunc',
  'unnecessary',
];
// refused, with the mode that does the same to positive amounts and mirrors
const UNMIRRORED: Readonly<Record<string, Mode>> = {
  ceil: 'expand',
  floor: 'trunc',
  halfCeil: 'halfExpand',
  halfFloor: 'halfTrunc',
};

/** A decimal of a rule: a bad value is a RangeError, whatever the parser throws. */
function decimal(text: string): { digits: bigint; scale: number } {
  try {
    return parseDecimal(text);
  } catch (error) {
    throw error instanceof SyntaxError ? new RangeError(error.message) : error;
  }
}

/** percent/100 of a percent string: a decimal, or two around one '/'. */
function factor(text: string): Ratio {
  const parts = text.split('/');
  if (parts.length > 2) {
    throw new RangeError('A percent has at most one "/"');
  }
  const [top, bottom = { digits: 1n, scale: 0 }] = parts.map(decimal);
  return ratio(top!.digits * pow10n(bottom.scale), bottom.digits * pow10n(top!.scale) * 100n);
}

/** A rounding with its defaults filled in, its step in units of 10^-scale of the rule's. */
interface Step {
  readonly level: Rounding['level'];
  readonly step: bigint;
  readonly mode: Mode;
}

/** A condition's or bound's amount: `digits` × 10^-`scale` of `currency`, zero or more. */
interface Threshold {
  readonly digits: bigint;
  readonly scale: number;
  readonly currency: string;
}

function amountOf(value: unknown, currency: string, what: string): Threshold {
  const { digits, scale } = decimal(string(value, what));
  if (digits < 0n) {
    throw new RangeError(`${what} is below zero`);
  }
  return { digits, scale, currency };
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], what: string): T {
  const given = string(value, what);
  if (!(choices as readonly string[]).includes(given)) {
    throw new RangeError(`Unknown ${what} ${quoted(given)}`);
  }
  return given as T;
}

/** A known currency's code. */
function currencyCode(value: unknown, what: string): string {
  const code = string(value, what);
  currencyExponent(code);
  return code;
}

const SCOPES = ['line', 'consignment', 'document'] as const;
const TESTS = ['atLeast', 'over', 'upTo', 'below'] as const;

/** The positions of the names a `base` or `of` lists, at least one and each once. */
function positionsOf(
  written: readonly string[],
  positions: ReadonlyMap<string, number>,
  what: string,
): number[] {
  const at = written.map((name) => {
    const position = positions.get(name);
    if (position === undefined) {
      throw new RangeError(`${what} names ${quoted(name)}, no amount or earlier levy`);
    }
    return position;
  });
  if (at.length === 0 || new Set(at).size !== at.length) {
    throw new RangeError(`${what} must name at least one, each once`);
  }
  return at;
}

function nameList(value: unknown, what: string): readonly string[] {
  return frozen(list(value, what).map((part) => string(part, `a name in ${what}`)));
}

function readCondition(value: unknown, positions: ReadonlyMap<string, number>, what: string) {
  const source = fields(value, what, ['on', 'of', 'is', 'amount']);
  const on = oneOf(source['on'], SCOPES, `on of ${what}`);
  const of = nameList(source['of'], 'of');
  const test = oneOf(source['is'], TESTS, `is of ${what}`);
  const { amount, currency } = fields(source['amount'], `amount of ${what}`, [
    'amount',
    'currency',
  ]);
  const threshold = amountOf(
    amount,
    currencyCode(currency, `currency of ${what}`),
    `amount of ${what}`,
  );
  return {
    on,
    of: positionsOf(of, positions, `of of ${what}`),
    test,
    threshold,
    exact: frozen(
      new ExactMoney(threshold.currency, threshold.digits, pow10n(threshold.scale)),
    ) as ExactMoney,
    copy: frozen({
      on,
      of,
      is: test,
      amount: frozen({ amount: amount as string, currency: threshold.currency }),
    }),
  };
}

function readBound(value: unknown, ruleCurrency: string, what: string) {
  if (value === undefined) {
    return undefined;
  }
  const { amount, currency, per } = fields(value, what, ['amount', 'currency', 'per']);
  const own = currency === undefined ? undefined : currencyCode(currency, `currency of ${what}`);
  const threshold = amountOf(amount, own ?? ruleCurrency, `amount of ${what}`);
  const scope = oneOf(per, SCOPES, `per of ${what}`);
  return {
    ...threshold,
    per: scope,
    copy: present<Bound>({ amount: amount as string, currency: own, per: scope }),
  };
}

type BoundRead = NonNullable<ReturnType<typeof readBound>>;

/** `min` and `max` of a levy, which has at least one of them. */
interface Bounds {
  readonly per: Bound['per'];
  readonly min: Threshold | undefined;
  readonly max: Threshold | undefined;
}

function readBounds(
  [lowest, highest]: readonly [unknown, unknown],
  currency: string,
  step: bigint,
  scale: number,
  what: string,
) {
  const min = readBound(lowest, currency, `min of ${what}`);
  const max = readBound(highest, currency, `max of ${what}`);
  const per = min?.per ?? max?.per;
  if (per === undefined) {
    return undefined;
  }
  if (min && max) {
    if (min.per !== max.per) {
      throw new RangeError(`min and max of ${what} differ in per`);
    }
    if (
      min.currency === max.currency &&
      min.digits * pow10n(max.scale) > max.digits * pow10n(min.scale)
    ) {
      throw new RangeError(`min of ${what} is above its max`);
    }
  }
  for (const bound of [min, max]) {
    if (
      bound?.currency === currency &&
      (bound.digits * pow10n(scale)) % (step * pow10n(bound.scale)) !== 0n
    ) {
      throw new RangeError(`A bound of ${what} is not a multiple of its step`);
    }
  }
  return { per, min, max };
}

/** A checked rule, ready to calculate with. */
interface Compiled {
  readonly rule: LevyRule;
  readonly currency: string;
  readonly inclusive: boolean;
  readonly amounts: readonly string[];
  /** `base` holds positions among the amounts, then the levies. */
  readonly levies: readonly {
    readonly id: string;
    readonly rate: LevyRate;
    readonly factor: Ratio;
    readonly base: readonly number[];
    readonly when: readonly ReturnType<typeof readCondition>[];
    readonly bounds: Bounds | undefined;
    readonly rounding: Step;
  }[];
  readonly scale: number;
  readonly rounding: Step;
  /** The cash step, in units of 10^-`scale`, the rule's or finer; a step of 1 without `payable`. */
  readonly payable: { readonly scale: number; readonly step: bigint; readonly mode: Mode };
}

const LEVELS = ['line', 'rate', 'document'] as const;

/** `rounding`, or without a `level` the rule's `payable`: a copy of it, and its defaults. */
function readRounding(value: unknown, what: string, currency: string, hasLevel: boolean) {
  const known = ['scale', 'increment', 'mode'];
  const source = fields(value, what, hasLevel ? [...known, 'level'] : known);
  const { level, mode } = source;
  const copy: { -readonly [K in keyof Rounding]?: Rounding[K] } = {};
  if (hasLevel) {
    copy.level = oneOf(level, LEVELS, `${what}.level`);
  }
  for (const name of ['scale', 'increment'] as const) {
    const number = source[name];
    if (number !== undefined) {
      if (typeof number !== 'number') {
        throw new TypeError(`${what}.${name} must be a number`);
      }
      // + 0 turns -0 into 0
      copy[name] = number + 0;
    }
  }
  if (copy.scale !== undefined) {
    checkScale(copy.scale);
  }
  const { increment = 1 } = copy;
  if (!(Number.isSafeInteger(increment) && increment >= 1)) {
    throw new RangeError(`Invalid ${what}.increment ${increment}; it must be a positive integer`);
  }
  if (mode !== undefined) {
    const given = string(mode, `${what}.mode`);
    if (Object.hasOwn(UNMIRRORED, given)) {
      throw new RangeError(
        `${what}.mode '${given}' would not mirror a credit note; use '${UNMIRRORED[given]}'`,
      );
    }
    if (!MODES.includes(given)) {
      throw new RangeError(`Invalid rounding mode ${quoted(given)}`);
    }
    copy.mode = given as Mode;
  }
  return {
    copy: frozen(copy),
    scale: copy.scale ?? currencyExponent(currency),
    increment: BigInt(increment),
    mode: copy.mode ?? 'halfExpand',
  };
}

/** A rounding's step in units of 10^-`scale`, which must be a multiple of `finest`. */
function stepAt(
  read: ReturnType<typeof readRounding>,
  scale: number,
  finest: bigint,
  what: string,
): Step {
  const up = scale - read.scale;
  const divisor = up < 0 ? pow10n(-up) : 1n;
  const step = up < 0 ? read.increment / divisor : read.increment * pow10n(up);
  if (read.increment % divisor !== 0n || step % finest !== 0n) {
    throw new RangeError(`The step of ${what} is not a multiple of the rule's`);
  }
  return { level: (read.copy as Rounding).level, step, mode: read.mode };
}

/** A frozen copy without the fields that are undefined. */
function present<T extends object>(source: { [K in keyof T]: T[K] | undefined }): T {
  const entries = Object.entries(source).filter(([, value]) => value !== undefined);
  return frozen(Object.fromEntries(entries)) as T;
}

function compile(value: unknown): Compiled {
  const source = fields(value, 'the rule', [
    'id',
    'currency',
    'prices',
    'amounts',
    'levies',
    'rounding',
    'payable',
  ]);
  const { id, currency: code, prices, amounts, levies, rounding, payable } = source;
  const ruleId = id === undefined ? undefined : filled(id, 'id');
  const currency = string(code, 'currency');
  currencyExponent(currency);
  const kind = string(prices, 'prices');
  if (kind !== 'exclusive' && kind !== 'inclusive') {
    throw new RangeError(`prices must be 'exclusive' or 'inclusive'`);
  }
  const inclusive = kind === 'inclusive';
  const given =
    amounts === undefined
      ? undefined
      : frozen(list(amounts, 'amounts').map((item) => filled(item, 'an amount name')));
  const names = given ?? ['price'];
  // where each amount and levy is, which is also what a later base may name
  const positions = new Map(names.map((item, index) => [item, index]));
  if (names.length === 0 || positions.size !== names.length) {
    throw new RangeError('amounts must name at least one amount, each once');
  }
  if (inclusive && names.length > 1) {
    throw new RangeError('Inclusive prices take one amount');
  }
  const all = names.map((_, index) => index);
  // the rule's step is the finest one: every levy's is a multiple of it
  const main = readRounding(rounding, 'rounding', currency, true);
  const { scale } = main;
  const finest = stepAt(main, scale, 1n, 'rounding');

  const compiled = list(levies, 'levies').map((item) => {
    const entry = fields(item, 'a levy', ['id', 'rate', 'base', 'when', 'min', 'max', 'rounding']);
    const { id: levyId, rate, base, when, min, max, rounding: theirs } = entry;
    const own = filled(levyId, 'a levy id');
    if (positions.has(own)) {
      throw new RangeError(`Duplicate name ${quoted(own)}`);
    }
    const what = `levy ${quoted(own)}`;
    if (rate === undefined) {
      throw new RangeError(`${what} has no rate`);
    }
    const { percent } = fields(rate, 'a rate', ['percent']);
    if (percent === undefined) {
      throw new RangeError(`${what} has no rate`);
    }
    const text = string(percent, 'rate.percent');
    const written = base === undefined ? undefined : nameList(base, 'base');
    const indexes = written ? positionsOf(written, positions, `base of ${what}`) : all;
    if (inclusive && !indexes.includes(0)) {
      throw new RangeError(`base of ${what} must include the amount, since prices are inclusive`);
    }
    if (theirs !== undefined && inclusive) {
      throw new RangeError(`${what} has its own rounding, which inclusive prices don't allow`);
    }
    const replaced =
      theirs === undefined
        ? undefined
        : readRounding(theirs, `rounding of ${what}`, currency, true);
    const conditions =
      when === undefined
        ? undefined
        : list(when, `when of ${what}`).map((condition) =>
            readCondition(condition, positions, `a condition of ${what}`),
          );
    const step =
      replaced === undefined ? finest : stepAt(replaced, scale, finest.step, `rounding of ${what}`);
    const bounds = readBounds([min, max], currency, step.step, scale, what);
    if (inclusive && (conditions?.length || bounds)) {
      throw new RangeError(
        `${what} has a condition or a bound, which inclusive prices don't allow`,
      );
    }
    if (bounds && bounds.per !== 'line' && step.level !== 'rate') {
      throw new RangeError(
        `${what} has a bound per ${bounds.per}: its rounding level must be rate`,
      );
    }
    positions.set(own, positions.size);
    return {
      id: own,
      rate: frozen({ percent: text }),
      factor: factor(text),
      base: indexes,
      written,
      replaced: replaced?.copy as Rounding | undefined,
      conditions,
      when: conditions ?? [],
      bounds,
      rounding: step,
    };
  });

  checkTogether(compiled, names.length);
  const read =
    payable === undefined ? undefined : readRounding(payable, 'payable', currency, false);
  const finer = Math.max(scale, read?.scale ?? 0);
  const cash = read ? stepAt(read, finer, 1n, 'payable') : { step: 1n, mode: finest.mode };
  const rule = present<LevyRule>({
    id: ruleId,
    currency,
    prices: kind,
    amounts: given,
    levies: frozen(
      compiled.map(({ id: own, rate, written: base, conditions, bounds, replaced }) =>
        present<LevyRule['levies'][number]>({
          id: own,
          rate,
          base,
          when: conditions && frozen(conditions.map(({ copy }) => copy)),
          min: (bounds?.min as BoundRead | undefined)?.copy,
          max: (bounds?.max as BoundRead | undefined)?.copy,
          rounding: replaced,
        }),
      ),
    ),
    rounding: main.copy as Rounding,
    payable: read?.copy,
  });
  return {
    rule,
    currency,
    inclusive,
    amounts: names,
    levies: compiled,
    scale,
    rounding: finest,
    payable: { ...cash, scale: finer },
  };
}

/**
 * The levies at level document are rounded together: they need one step and mode, and none may be
 * named in a `base` or `of`, since it has no rounded amount until all of them are computed.
 */
function checkTogether(levies: Compiled['levies'], amounts: number): void {
  const first = levies.find(({ rounding }) => rounding.level === 'document')?.rounding;
  for (const { id, base, when, rounding } of levies) {
    if (
      rounding.level === 'document' &&
      (rounding.step !== first!.step || rounding.mode !== first!.mode)
    ) {
      throw new RangeError(
        `Levy ${quoted(id)} needs the step and mode of the other levies rounded per document`,
      );
    }
    for (const at of [base, ...when.map(({ of }) => of)].flat()) {
      const earlier = levies[at - amounts];
      if (earlier?.rounding.level === 'document') {
        throw new RangeError(
          `levy ${quoted(id)} names ${quoted(earlier.id)}, which is rounded per document`,
        );
      }
    }
  }
}

/**
 * Checks a rule given as plain JSON data and returns a copy of it, frozen at every depth. An
 * unknown field or a wrong type is a `TypeError`, a bad value a `RangeError`.
 */
export function levyRule(json: unknown): LevyRule {
  return compile(json).rule;
}

// --- the document ------------------------------------------------------------------------------

/** An amount as the caller gave it: `minor` × 10^-`scale` of `currency`. */
interface Given {
  readonly minor: bigint;
  readonly currency: string;
  readonly scale: number;
}

interface Line {
  readonly id: string;
  /** As given, in the order of the rule's amounts. */
  readonly given: readonly Given[];
  /** In units of 10^-scale of the rule's currency; one in another currency once converted. */
  readonly amounts: bigint[];
  /** The positions of the levies the line names, in the rule's order. */
  readonly named: readonly number[];
  readonly consignment: string | undefined;
}

/** A caller's rate, its codes and numbers read once. */
interface Pair {
  readonly rate: Rate;
  /** `from` and `to`, to sort by. */
  readonly codes: string;
  readonly num: bigint;
  readonly den: bigint;
}

/** The rate of a pair; ducat neither inverts nor chains them. */
type Rates = (from: string, to: string) => Pair;

// no `instanceof Rate`: the class would come along with the entry
function readRates(value: unknown): Rates {
  const pairs = new Map<string, Pair>();
  for (const item of value === undefined ? [] : list(value, 'rates')) {
    const { from, to, ratio: rate } = object(item, 'a rate');
    const { num, den } = object(rate, 'the ratio of a rate');
    if (
      typeof from !== 'string' ||
      typeof to !== 'string' ||
      typeof num !== 'bigint' ||
      typeof den !== 'bigint' ||
      num <= 0n ||
      den <= 0n
    ) {
      throw new TypeError('rates must be Rate objects');
    }
    const key = quoted([from, to]);
    if (from === to || pairs.has(key)) {
      throw new RangeError(`rates has a rate from ${from} to itself, or two for one pair`);
    }
    pairs.set(key, { rate: item as Rate, codes: `${from} ${to}`, num, den });
  }
  return (from, to) => {
    const pair = pairs.get(quoted([from, to]));
    if (pair === undefined) {
      throw new RangeError(`No rate from ${from} to ${to} in rates`);
    }
    return pair;
  };
}

function givenAmount(value: unknown, what: string): Given {
  if (!isMoney(value)) {
    throw new TypeError(`${what} must be Money (from this copy of ducat)`);
  }
  const { minor, currency, scale } = value;
  // fromMinor checks what JavaScript may have put in a Money
  return { minor: toScaledUnits(fromMinor(minor, currency, scale)), currency, scale };
}

/** An amount of the rule's currency in the rule's units. */
function units({ minor, scale }: Given, what: string, rule: Compiled): bigint {
  const up = rule.scale - scale;
  const divisor = up < 0 ? pow10n(-up) : 1n;
  const result = up < 0 ? minor / divisor : minor * pow10n(up);
  if (minor % divisor !== 0n || result % rule.rounding.step !== 0n) {
    throw new RangeError(`${what} is not a multiple of the rule's step`);
  }
  return result;
}

function readDocument(value: unknown, rule: Compiled) {
  const { lines, rates } = fields(value, 'the document', ['lines', 'rates']);
  const rateOf = readRates(rates);
  const positions = new Map(rule.levies.map(({ id }, index) => [id, index]));
  const known = new Set(rule.amounts);
  const ids = new Set<string>();
  const read = list(lines, 'lines').map((item): Line => {
    const source = fields(item, 'a line', ['id', 'amounts', 'levies', 'consignment']);
    const { id, amounts, levies, consignment } = source;
    const own = filled(id, 'a line id');
    if (ids.has(own)) {
      throw new RangeError(`Line ${quoted(own)} is there twice`);
    }
    ids.add(own);
    const what = `line ${quoted(own)}`;
    if (amounts === undefined || levies === undefined) {
      throw new RangeError(`${what} needs amounts and levies`);
    }
    const values = object(amounts, `amounts of ${what}`);
    // a Map or a class instance has no own keys to read: refuse it rather than find it empty
    const prototype = Object.getPrototypeOf(values) as object | null;
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
      throw new TypeError(`amounts of ${what} must be a plain object`);
    }
    const keys = new Set(Object.keys(values));
    for (const key of keys) {
      if (!known.has(key) && values[key] !== undefined) {
        throw new RangeError(`${what} has an unknown amount ${quoted(key)}`);
      }
    }
    const given: Given[] = [];
    const converted = rule.amounts.map((key) => {
      const amount = keys.has(key) ? values[key] : undefined;
      if (amount === undefined) {
        throw new RangeError(`${what} lacks the amount ${quoted(key)}`);
      }
      const name = `amount ${quoted(key)} of ${what}`;
      const one = givenAmount(amount, name);
      given.push(one);
      // one in another currency is converted once every line is read
      return one.currency === rule.currency ? units(one, name, rule) : 0n;
    });
    const group =
      consignment === undefined ? undefined : filled(consignment, `consignment of ${what}`);
    const taken = new Set<number>();
    for (const levy of list(levies, `levies of ${what}`)) {
      const at = positions.get(string(levy, `a levy of ${what}`));
      if (at === undefined || taken.has(at)) {
        throw new RangeError(`${what} names an unknown levy, or one twice`);
      }
      taken.add(at);
      const { when, bounds } = rule.levies[at]!;
      if (
        group === undefined &&
        (bounds?.per === 'consignment' || when.some(({ on }) => on === 'consignment'))
      ) {
        throw new RangeError(`${what} needs a consignment for levy ${quoted(levy)}`);
      }
    }
    return {
      id: own,
      given,
      amounts: converted,
      named: [...taken].toSorted((first, second) => first - second),
      consignment: group,
    };
  });
  return { lines: read, rateOf };
}

// --- assessing ---------------------------------------------------------------------------------

/** Object.freeze, keeping the type of a class with private members. */
function frozen<T extends object>(value: T): T {
  Object.freeze(value);
  return value;
}

/** `numerator / denominator` rounded to a multiple of `step`; the denominator is positive. */
function toStep(numerator: bigint, denominator: bigint, step: bigint, mode: Mode): bigint {
  return divideAndRoundBigint(numerator, denominator * step, mode) * step;
}

/** `digits` × 10^-`scale` at a rate, in the rule's units, rounded once to `step`. */
function convert(
  { digits, scale }: { readonly digits: bigint; readonly scale: number },
  { num, den }: Pick<Pair, 'num' | 'den'>,
  rule: Compiled,
  step: bigint,
  mode: Mode,
) {
  const top = digits * num * pow10n(rule.scale);
  const bottom = pow10n(scale) * den;
  return { amount: toStep(top, bottom, step, mode), top, bottom };
}

/** Freezes what a conversion of an amount or a bound shows. */
function shown(
  from: Given,
  pair: Pair,
  { amount, top, bottom }: ReturnType<typeof convert>,
  rule: Compiled,
) {
  const { currency, scale } = rule;
  return {
    from: frozen(fromMinor(from.minor, from.currency, from.scale)) as Money,
    rate: pair.rate,
    amount: frozen(fromMinor(amount, currency, scale)) as Money,
    residual: frozen(
      new ExactMoney(currency, top - amount * bottom, bottom * pow10n(scale)),
    ) as ExactMoney,
  };
}

/** Step 1: converts the amounts in other currencies, line by line and in the rule's order. */
function convertAmounts(lines: readonly Line[], rateOf: Rates, rule: Compiled): Conversion[] {
  const { step, mode } = rule.rounding;
  const conversions: Conversion[] = [];
  for (const line of lines) {
    line.given.forEach((given, index) => {
      if (given.currency !== rule.currency) {
        const pair = rateOf(given.currency, rule.currency);
        const result = convert({ digits: given.minor, scale: given.scale }, pair, rule, step, mode);
        line.amounts[index] = result.amount;
        conversions.push(
          frozen({
            what: 'amount',
            line: line.id,
            name: rule.amounts[index]!,
            ...shown(given, pair, result, rule),
          }),
        );
      }
    });
  }
  return conversions;
}

/** A levy on a line before it is written out: figures in units, `exact` is `top / bottom` units. */
interface Figure {
  readonly levy: number;
  /** Of its line: a place per amount and levy, for later bases. */
  readonly values: (bigint | undefined)[];
  base: bigint;
  top: bigint;
  bottom: bigint;
  amount: bigint;
  /** The line's index. */
  readonly line: number;
  /** Whether every condition holds. */
  met: boolean;
  when: NonNullable<LevyCell['decided']['when']> | undefined;
  bound: 'min' | 'max' | undefined;
}

/** A line being calculated. */
interface Working {
  /** One for each levy the line names, in the rule's order. */
  readonly figures: Figure[];
  net: bigint;
  /** The exact net less `net` is `netTop / netBottom` units. */
  netTop: bigint;
  netBottom: bigint;
}

function emptyWorking(line: Line, net: bigint, at: number): Working {
  const values: (bigint | undefined)[] = [...line.amounts];
  const figures = line.named.map((levy): Figure => ({
    levy,
    values,
    base: 0n,
    top: 0n,
    bottom: 1n,
    amount: 0n,
    line: at,
    met: true,
    when: undefined,
    bound: undefined,
  }));
  return { figures, net, netTop: 0n, netBottom: 1n };
}

/** The sum of the figures a base names. */
function sum(base: readonly number[], values: readonly (bigint | undefined)[]): bigint {
  let total = 0n;
  for (const at of base) {
    total += values[at] ?? 0n;
  }
  return total;
}

/**
 * The spread. Rounds each figure's exact value half away from zero, then adds a step each to those
 * with the largest error in the direction of what is missing from the total, ties in the order
 * given. The total is `goal`, or the exact sum rounded once with `mode`.
 */
function roundTogether(figures: readonly Figure[], { step, mode }: Step, goal?: bigint): void {
  // the least common denominator
  let common = 1n;
  for (const bottom of new Set(figures.map((figure) => figure.bottom))) {
    common *= ratio(bottom, common).num;
  }
  const tops = figures.map(({ top, bottom }) => top * (common / bottom));
  let missing =
    goal ??
    toStep(
      tops.reduce((total, top) => total + top, 0n),
      common,
      step,
      mode,
    );
  for (const figure of figures) {
    // to the nearest step: `unnecessary` is about the sum, not these
    figure.amount = toStep(figure.top, figure.bottom, step, 'halfExpand');
    missing -= figure.amount;
  }
  if (missing === 0n) {
    return;
  }
  const sign = missing > 0n ? 1n : -1n;
  const errors = figures.map(({ amount }, index) => sign * (tops[index]! - amount * common));
  const order = figures
    .map((_, index) => index)
    .toSorted((first, second) => Number(errors[second]! - errors[first]!));
  for (const index of order.slice(0, Number((sign * missing) / step))) {
    figures[index]!.amount += sign * step;
  }
}

/** An exclusive calculation under way. */
interface Run {
  readonly lines: readonly Line[];
  readonly working: readonly Working[];
  readonly rateOf: Rates;
  readonly rule: Compiled;
  /** The lines of each consignment, and all of them. */
  readonly consignments: ReadonlyMap<string, readonly number[]>;
  readonly all: readonly number[];
  /** What a name adds up to over a consignment or the document, worked out once. */
  readonly sums: Map<string, ReadonlyMap<string, Given>>;
  /** Each levy's thresholds and bounds converted. */
  readonly used: Conversion[][];
}

/** Adds `part` to the sum of its currency and scale in `parts`. */
function add(parts: Map<string, Given>, part: Given): void {
  const key = `${part.scale} ${part.currency}`;
  const before = parts.get(key);
  parts.set(key, before ? { ...part, minor: before.minor + part.minor } : part);
}

/**
 * The sums of an amount or an earlier levy over the lines `members`, one for each currency and
 * scale: amounts as they were given, levies as they were rounded.
 */
function sumOver({ lines, working, rule }: Run, at: number, members: readonly number[]) {
  const parts = new Map<string, Given>();
  const { currency, scale } = rule;
  for (const line of members) {
    add(
      parts,
      at < rule.amounts.length
        ? lines[line]!.given[at]!
        : { minor: working[line]!.figures[0]?.values[at] ?? 0n, currency, scale },
    );
  }
  return parts;
}

/** What a condition of a levy compares on a line, and whether it holds. */
function compare(
  run: Run,
  condition: Compiled['levies'][number]['when'][number],
  line: number,
  thresholds: Map<string, Pair>,
) {
  const { on, of, exact: threshold } = condition;
  const target = threshold.currency;
  const { consignment } = run.lines[line]!;
  const parts = new Map<string, Given>();
  for (const at of of) {
    let sum: ReadonlyMap<string, Given> | undefined;
    if (on === 'line') {
      sum = sumOver(run, at, [line]);
    } else {
      const members = on === 'document' ? run.all : run.consignments.get(consignment!)!;
      const key = `${at} ${on === 'document' ? '' : quoted(consignment)}`;
      sum = run.sums.get(key);
      if (sum === undefined) {
        sum = sumOver(run, at, members);
        run.sums.set(key, sum);
      }
    }
    for (const part of sum.values()) {
      add(parts, part);
    }
  }
  const values = [...parts.values()].map(({ minor, currency, scale }) => {
    if (currency === target) {
      return new ExactMoney(target, minor, pow10n(scale));
    }
    const pair = run.rateOf(currency, target);
    thresholds.set(quoted([currency, target]), pair);
    return new ExactMoney(target, minor * pair.num, pow10n(scale) * pair.den);
  });
  const compared = frozen(addInPairs(values)) as ExactMoney;
  const side = compared.abs().compare(threshold);
  const met = {
    atLeast: side >= 0,
    over: side > 0,
    upTo: side <= 0,
    below: side < 0,
  }[condition.test];
  return frozen({ met, compared });
}

/** The figures of each consignment, or of the document, that a bound covers. */
function partitions(run: Run, per: Bound['per'], figures: readonly Figure[]): Figure[][] {
  const groups = new Map<string | undefined, Figure[]>();
  for (const figure of figures) {
    const key = per === 'consignment' ? run.lines[figure.line]!.consignment : undefined;
    const group = groups.get(key);
    if (group) {
      group.push(figure);
    } else {
      groups.set(key, [figure]);
    }
  }
  return [...groups.values()];
}

/** The levy's bounds in units, converted and recorded where in another currency. */
function convertBounds(run: Run, levy: number) {
  const { rule, rateOf } = run;
  const { id, bounds, rounding } = rule.levies[levy]!;
  const entries: Conversion[] = [];
  const [min, max] = (['min', 'max'] as const).map((name) => {
    const bound = bounds![name];
    if (bound === undefined) {
      return undefined;
    }
    const pair =
      bound.currency === rule.currency ? undefined : rateOf(bound.currency, rule.currency);
    const result = convert(bound, pair ?? { num: 1n, den: 1n }, rule, rounding.step, rounding.mode);
    if (pair) {
      const scale = Math.max(bound.scale, currencyExponent(bound.currency));
      const from = {
        minor: bound.digits * pow10n(scale - bound.scale),
        currency: bound.currency,
        scale,
      };
      entries.push(
        frozen({
          what: 'bound',
          levy: id,
          bound: name,
          ...shown(from, pair, result, rule),
        }),
      );
    }
    return result.amount;
  });
  if (min !== undefined && max !== undefined && min > max) {
    throw new RangeError(`min of levy ${quoted(id)} is above its max, once converted`);
  }
  return { min, max, entries };
}

/** Clamps the magnitude of each cell, or of each group's sum, shared pro rata. */
function applyBounds(
  run: Run,
  levy: number,
  figures: readonly Figure[],
  { min, max }: ReturnType<typeof convertBounds>,
): void {
  const { id, bounds } = run.rule.levies[levy]!;
  const { per } = bounds!;
  const groups = per === 'line' ? figures.map((figure) => [figure]) : partitions(run, per, figures);
  for (const group of groups) {
    // one levy's figures have one denominator
    const { bottom } = group[0]!;
    let total = 0n;
    let above = false;
    let below = false;
    for (const { top } of group) {
      total += top;
      above ||= top > 0n;
      below ||= top < 0n;
    }
    if (above && below) {
      throw new RangeError(
        `Levy ${quoted(id)} has amounts of both signs in one group of its bound`,
      );
    }
    const magnitude = total < 0n ? -total : total;
    let hit: 'min' | 'max';
    let clamped: bigint;
    if (min !== undefined && magnitude < min * bottom) {
      [hit, clamped] = ['min', min];
    } else if (max !== undefined && magnitude > max * bottom) {
      [hit, clamped] = ['max', max];
    } else {
      continue;
    }
    for (const figure of group) {
      if (figure.top === 0n) {
        continue;
      }
      if (per === 'line') {
        // the bound itself, over 1: left over its own magnitude, every line would bring a
        // denominator of its own into the common one that lines rounded together are added over
        figure.top = figure.top < 0n ? -clamped : clamped;
        figure.bottom = 1n;
      } else {
        // top / bottom × clamped / (magnitude / bottom)
        figure.top *= clamped;
        figure.bottom = magnitude;
      }
      figure.bound = hit;
    }
  }
}

/** A levy's exact values on the lines that name it: base, conditions, rate, bounds. */
function figureOut(run: Run, levy: number, figures: readonly Figure[]): void {
  if (figures.length === 0) {
    return;
  }
  const { id, factor: rate, base, when, bounds } = run.rule.levies[levy]!;
  const converted = bounds && convertBounds(run, levy);
  const thresholds = new Map<string, Pair>();
  // what each condition compared on a line, consignment or document
  const tested = when.map(() => new Map<unknown, ReturnType<typeof compare>>());
  for (const figure of figures) {
    figure.base = sum(base, figure.values);
    if (when.length > 0) {
      figure.when = frozen(
        when.map((condition, index) => {
          const { on } = condition;
          let key: unknown = figure.line;
          if (on !== 'line') {
            key = on === 'consignment' ? run.lines[figure.line]!.consignment : undefined;
          }
          let result = tested[index]!.get(key);
          if (result === undefined) {
            result = compare(run, condition, figure.line, thresholds);
            tested[index]!.set(key, result);
          }
          return result;
        }),
      );
      figure.met = figure.when.every(({ met }) => met);
    }
    figure.top = figure.met ? figure.base * rate.num : 0n;
    figure.bottom = rate.den;
  }
  // a bound counts as used if a cell that isn't zero is compared with it
  const compared = converted !== undefined && figures.some(({ top }) => top !== 0n);
  if (compared) {
    applyBounds(run, levy, figures, converted);
  }
  run.used[levy] = [
    ...[...thresholds.values()]
      .toSorted((first, second) => (first.codes < second.codes ? -1 : 1))
      .map(({ rate: used }): Conversion => frozen({ what: 'threshold', levy: id, rate: used })),
    ...(compared ? converted.entries : []),
  ];
}

function exclusiveLines(lines: readonly Line[], rateOf: Rates, rule: Compiled) {
  const { amounts, levies } = rule;
  const working = lines.map((line, index) =>
    emptyWorking(
      line,
      line.amounts.reduce((total, amount) => total + amount, 0n),
      index,
    ),
  );
  const consignments = new Map<string, number[]>();
  lines.forEach(({ consignment }, index) => {
    if (consignment !== undefined) {
      const members = consignments.get(consignment);
      if (members) {
        members.push(index);
      } else {
        consignments.set(consignment, [index]);
      }
    }
  });
  const run: Run = {
    lines,
    working,
    rateOf,
    rule,
    consignments,
    all: lines.map((_, index) => index),
    sums: new Map(),
    used: levies.map(() => []),
  };
  // for each levy, its figure on each line that names it
  const naming = levies.map((): Figure[] => []);
  // the figures rounded per document, in line order and then the rule's: the order of ties
  const together: Figure[] = [];
  for (const figure of working.flatMap(({ figures }) => figures)) {
    naming[figure.levy]!.push(figure);
    if (levies[figure.levy]!.rounding.level === 'document') {
      together.push(figure);
    }
  }
  const keep = (figures: readonly Figure[]) => {
    for (const figure of figures) {
      figure.values[amounts.length + figure.levy] = figure.amount;
    }
  };
  // each levy is wholly rounded before the next, and those rounded per document last
  levies.forEach(({ rounding, bounds }, levy) => {
    if (rounding.level === 'document') {
      return;
    }
    const figures = naming[levy]!;
    figureOut(run, levy, figures);
    // a group of one is that figure rounded with the mode
    let groups = [figures];
    if (rounding.level === 'line') {
      groups = figures.map((figure) => [figure]);
    } else if (bounds && bounds.per !== 'line') {
      groups = partitions(run, bounds.per, figures);
    }
    for (const group of groups) {
      if (group.length > 0) {
        roundTogether(group, rounding);
      }
    }
    keep(figures);
  });
  levies.forEach(({ rounding }, levy) => {
    if (rounding.level === 'document') {
      figureOut(run, levy, naming[levy]!);
    }
  });
  if (together.length > 0) {
    roundTogether(together, levies[together[0]!.levy]!.rounding);
    keep(together);
  }
  return { working, used: run.used.flat() };
}

/**
 * For inclusive prices every levy is a multiple of the exact net. Over one denominator, `whole`,
 * the product of the percents' denominators, each multiple is an integer of `parts`, in the rule's
 * order; the net is `gross × whole / divisor` and a levy `gross × part / divisor`.
 */
function multiples(named: readonly number[], rule: Compiled) {
  const whole = named.reduce((product, levy) => product * rule.levies[levy]!.factor.den, 1n);
  const values: (bigint | undefined)[] = [whole];
  let divisor = whole;
  const parts = named.map((levy) => {
    const { factor: rate, base } = rule.levies[levy]!;
    // exact: what `base` names is a multiple of this levy's denominator
    const part = (sum(base, values) / rate.den) * rate.num;
    values[1 + levy] = part;
    divisor += part;
    return part;
  });
  return { whole, parts, divisor };
}

type Multiples = ReturnType<typeof multiples>;

/** Lines that name the same levies: their net is rounded once, and the tax spread over them. */
interface Group {
  readonly shared: Multiples;
  readonly lines: [Line, Working][];
}

function inclusiveGroup({ shared, lines }: Group, rule: Compiled): void {
  const { whole, parts, divisor } = shared;
  const { step, mode } = rule.rounding;
  const gross = lines.reduce((total, [line]) => total + line.amounts[0]!, 0n);
  // line by line, then the rule's order
  const figures = lines.flatMap(([line, working]) => {
    working.figures.forEach((figure, index) => {
      figure.top = line.amounts[0]! * parts[index]!;
      figure.bottom = divisor;
    });
    return working.figures;
  });
  roundTogether(figures, rule.rounding, gross - toStep(gross * whole, divisor, step, mode));
  for (const [line, working] of lines) {
    for (const figure of working.figures) {
      working.net -= figure.amount;
      figure.values[1 + figure.levy] = figure.amount;
    }
    for (const figure of working.figures) {
      figure.values[0] = working.net;
      figure.base = sum(rule.levies[figure.levy]!.base, figure.values);
    }
    working.netTop = line.amounts[0]! * whole - working.net * divisor;
    working.netBottom = divisor;
  }
}

function inclusiveLines(lines: readonly Line[], rule: Compiled): Working[] {
  // lines that name the same levies share their multiples, and unless rounded per line a group
  const sets = new Map<string, Multiples>();
  const groups = new Map<Multiples | Line, Group>();
  // every divisor is checked before anything is rounded
  const working = lines.map((line, index) => {
    // by the levies' places in the rule: an id may hold any separator
    const key = line.named.join();
    let shared = sets.get(key);
    if (shared === undefined) {
      shared = multiples(line.named, rule);
      sets.set(key, shared);
    }
    if (shared.divisor <= 0n) {
      throw new RangeError(
        `Line ${quoted(line.id)}: its levies add up to -100% or less, so no net has its price`,
      );
    }
    // the price, less each levy once it is known
    const own = emptyWorking(line, line.amounts[0]!, index);
    // a line without levies is in a group too: its tax is zero and nothing is rounded
    const at = rule.rounding.level === 'line' ? line : shared;
    let group = groups.get(at);
    if (group === undefined) {
      group = { shared, lines: [] };
      groups.set(at, group);
    }
    group.lines.push([line, own]);
    return own;
  });
  for (const group of groups.values()) {
    inclusiveGroup(group, rule);
  }
  return working;
}

/** The sum of at least one value, added in pairs so that large denominators meet as late as can be. */
function addInPairs(values: ExactMoney[]): ExactMoney {
  let rest = values;
  while (rest.length > 1) {
    const sums: ExactMoney[] = [];
    for (let at = 0; at < rest.length; at += 2) {
      const next = rest[at + 1];
      sums.push(next === undefined ? rest[at]! : rest[at]!.add(next));
    }
    rest = sums;
  }
  return rest[0]!;
}

/**
 * Every levy of the rule that each line of the document names, with the exact value of each and
 * what rounding left out. `net + Σ totals = gross`, per line and in all. The rule is checked
 * first, so a hand-built one is refused or used as `levyRule` would copy it.
 */
export function assess(rule: LevyRule, document: LevyDocument): Assessment {
  const compiled = compile(rule);
  const { currency, scale } = compiled;
  const { lines, rateOf } = readDocument(document, compiled);
  const conversions = convertAmounts(lines, rateOf, compiled);
  const unit = pow10n(scale);
  const money = (amount: bigint): Money => frozen(fromMinor(amount, currency, scale));
  // top / bottom units, as an exact amount of major units
  const exact = (top: bigint, bottom: bigint): ExactMoney =>
    frozen(new ExactMoney(currency, top, bottom * unit));
  const cell = (
    levy: number,
    base: bigint,
    value: ExactMoney,
    amount: bigint,
    residual: ExactMoney,
  ): LevyTotal => {
    const { id, rate } = compiled.levies[levy]!;
    return { id, base: money(base), rate, exact: value, amount: money(amount), residual };
  };
  const nothing: LevyCell['decided'] = frozen({});

  // Each levy's total. Exact values are added as numerators, one sum per denominator (a set of
  // levies, in inclusive prices), and the sums only at the end: added line by line, the common
  // denominator would be carried through every addition. Reducing an exact value can cost more than
  // anything else here, so a total of one cell takes that cell's.
  interface Total {
    base: bigint;
    amount: bigint;
    tops: Map<bigint, bigint>;
    only: LevyTotal | undefined;
  }
  const totals = compiled.levies.map((): Total | undefined => undefined);
  let working: Working[];
  if (compiled.inclusive) {
    working = inclusiveLines(lines, compiled);
  } else {
    const figured = exclusiveLines(lines, rateOf, compiled);
    working = figured.working;
    conversions.push(...figured.used);
  }
  let net = 0n;
  let gross = 0n;
  const written = working.map((figured, index) => {
    const cells = figured.figures.map((figure): LevyCell => {
      const { levy, base, top, bottom, amount, met, when, bound } = figure;
      const value = exact(top, bottom);
      const residual = exact(top - amount * bottom, bottom);
      const one = cell(levy, base, value, amount, residual);
      // a base that wasn't taxed is left out of the total
      const taxed = met ? base : 0n;
      const total = totals[levy];
      if (total === undefined) {
        totals[levy] = { base: taxed, amount, tops: new Map([[bottom, top]]), only: one };
      } else {
        total.base += taxed;
        total.amount += amount;
        total.tops.set(bottom, (total.tops.get(bottom) ?? 0n) + top);
        total.only = undefined;
      }
      const decided =
        when === undefined && bound === undefined
          ? nothing
          : present<LevyCell['decided']>({ when, bound });
      return frozen({ ...one, decided });
    });
    const lineGross = figured.figures.reduce((total, { amount }) => total + amount, figured.net);
    net += figured.net;
    gross += lineGross;
    return frozen({
      id: lines[index]!.id,
      net: money(figured.net),
      netResidual: exact(figured.netTop, figured.netBottom),
      levies: frozen(cells),
      gross: money(lineGross),
    });
  });

  const cash = compiled.payable;
  // the gross at the payable's scale, then the payable
  const before = gross * pow10n(cash.scale - scale);
  const payable = toStep(before, 1n, cash.step, cash.mode);
  const due = (amount: bigint): Money => frozen(fromMinor(amount, currency, cash.scale));
  return frozen({
    ...(compiled.rule.id === undefined ? {} : { rule: compiled.rule.id }),
    lines: frozen(written),
    totals: frozen(
      totals.flatMap((total, levy) => {
        if (total === undefined) {
          return [];
        }
        let value = total.only?.exact;
        let residual = total.only?.residual;
        if (value === undefined || residual === undefined) {
          value = frozen(addInPairs([...total.tops].map(([bottom, top]) => exact(top, bottom))));
          residual = frozen(value.subtract(money(total.amount)));
        }
        return [frozen(cell(levy, total.base, value, total.amount, residual))];
      }),
    ),
    conversions: frozen(conversions),
    net: money(net),
    gross: money(gross),
    adjustment: due(payable - before),
    payable: due(payable),
  });
}
