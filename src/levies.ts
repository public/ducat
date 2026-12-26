// `@ducatjs/money/levies`: taxes, duties and fees by rules the caller supplies
// (docs/explanation/tax-design.md). ducat ships no rates and doesn't decide which levy applies.
// Built so far: every rate kind, `base`, both price kinds, rounding per line, rate and document, cash
// rounding of the total, conditions, bounds, consignments and amounts in other currencies.
//
// Amounts are bigints in units of 10^-scale of the rule's rounding (only the payable may need more
// decimals), rates and quantities are exact, and every value of a caller's is read once.
import { currencyExponent } from './currency.js';
import { checkScale, formatScaled, parseDecimal, pow10n, ratio, type Ratio } from './decimal.js';
import { ExactMoney } from './exact.js';
import type { Fixed } from './fixed.js';
import { fromMinor, isMoney, toScaledUnits, type Money } from './money.js';
import type { Rate } from './rate.js';
import { divideAndRoundBigint } from './rounding.js';

/** How a levy is rounded: the modes under which a credit note mirrors its invoice. */
export type Mode = 'halfEven' | 'halfExpand' | 'halfTrunc' | 'expand' | 'trunc' | 'unnecessary';

/** How a levy's exact value on a line follows from its base and the line's quantities. */
export type LevyRate =
  /** Of the levy's base: a decimal ('7.7') or a ratio ('1/3'); may be negative. */
  | { readonly percent: string }
  /** An amount, a decimal of either sign, times the line's quantity in `unit`. */
  | {
      readonly perUnit: {
        readonly amount: string;
        readonly unit: string;
        /** Default: the rule's currency. */
        readonly currency?: string;
      };
    }
  /** The rates added. */
  | { readonly sum: readonly LevyRate[] }
  /** The one of the greatest or least magnitude; a tie takes the first. */
  | { readonly greatest: readonly LevyRate[] }
  | { readonly least: readonly LevyRate[] };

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
    /** The line's quantity per unit, as a decimal string or a `Fixed`, for `perUnit` rates. */
    readonly quantity?: Readonly<Record<string, string | Fixed>>;
  }[];
  /** For amounts, thresholds, bounds and `perUnit` rates in another currency. */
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
  /** The line's quantity, for each unit the rate names; not there if a condition failed. */
  readonly quantities?: Readonly<Record<string, string>>;
  readonly decided: {
    /** For each condition, whether it held and the signed sum it compared. */
    readonly when?: readonly { readonly met: boolean; readonly compared: ExactMoney }[];
    /** The chosen index of each `greatest` and `least` of the rate, outer ones first. */
    readonly picks?: readonly number[];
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
  | { readonly what: 'threshold'; readonly levy: string; readonly rate: Rate }
  | { readonly what: 'perUnit'; readonly levy: string; readonly rate: Rate };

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
  /** The amounts converted, then each levy's thresholds, `perUnit` rates and bounds. */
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

/** A `perUnit` as read: `digits` × 10^-`scale` of `currency` per `unit`. */
interface PerUnit {
  readonly digits: bigint;
  readonly scale: number;
  readonly currency: string;
}

/** A rate ready to evaluate: `parts` of a list, or the position of a percent or perUnit. */
type Tree =
  | { readonly kind: 'sum' | 'greatest' | 'least'; readonly parts: readonly Tree[] }
  | { readonly kind: 'leaf'; readonly at: number; readonly unit: string | undefined };

const KINDS = ['percent', 'perUnit', 'sum', 'greatest', 'least'] as const;
/** The most rates inside one another, so that no rule can exhaust the stack. */
const DEPTH = 10;

/** Reads a rate, adding its percents and perUnits to `leaves`. Returns the tree and a copy. */
function readRate(
  value: unknown,
  currency: string,
  what: string,
  leaves: (Ratio | PerUnit)[],
  depth: number,
): [Tree, LevyRate] {
  const source = fields(value, 'a rate', KINDS);
  const given = KINDS.map((name) => [name, source[name]] as const).filter(
    ([, held]) => held !== undefined,
  );
  if (given.length > 1) {
    throw new TypeError(`A rate of ${what} has two kinds`);
  }
  if (given.length === 0) {
    throw new RangeError(`${what} has no rate`);
  }
  if (depth > DEPTH) {
    throw new RangeError(`The rate of ${what} is more than ${DEPTH} rates deep`);
  }
  const [kind, held] = given[0]!;
  const at = leaves.length;
  if (kind === 'percent') {
    const text = string(held, 'rate.percent');
    leaves.push(factor(text));
    return [{ kind: 'leaf', at, unit: undefined }, frozen({ percent: text })];
  }
  if (kind === 'perUnit') {
    const read = fields(held, 'perUnit', ['amount', 'unit', 'currency']);
    const { amount, unit: named, currency: written } = read;
    const text = string(amount, 'perUnit.amount');
    const unit = filled(named, 'perUnit.unit');
    const own =
      written === undefined ? undefined : currencyCode(written, `perUnit.currency of ${what}`);
    leaves.push({ ...decimal(text), currency: own ?? currency });
    const perUnit = present<{ amount: string; unit: string; currency?: string }>({
      amount: text,
      unit,
      currency: own,
    });
    return [{ kind: 'leaf', at, unit }, frozen({ perUnit })];
  }
  const read = list(held, `${kind} of ${what}`).map((part) =>
    readRate(part, currency, what, leaves, depth + 1),
  );
  if (read.length === 0) {
    throw new RangeError(`${kind} of ${what} is empty`);
  }
  return [
    { kind, parts: read.map(([tree]) => tree) },
    frozen({ [kind]: frozen(read.map(([, copy]) => copy)) }) as unknown as LevyRate,
  ];
}

/** Whether a rate takes the greatest or least somewhere. */
const picking = (tree: Tree): boolean =>
  tree.kind !== 'leaf' && (tree.kind !== 'sum' || tree.parts.some(picking));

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
    readonly tree: Tree;
    /** Of `tree`, in the order written. */
    readonly leaves: readonly (Ratio | PerUnit)[];
    /** The units the rate names, each once, in the order written. */
    readonly units: readonly string[];
    /** The other currencies of its perUnits, sorted. */
    readonly currencies: readonly string[];
    /** The percents added: what inclusive prices solve with. */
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

/** The units a rate names, each once, in the order written. */
function unitsOf(tree: Tree, into = new Set<string>()): string[] {
  if (tree.kind !== 'leaf') {
    for (const part of tree.parts) {
      unitsOf(part, into);
    }
  } else if (tree.unit !== undefined) {
    into.add(tree.unit);
  }
  return [...into];
}

/** The percents among a rate's leaves, added. */
function percents(leaves: readonly (Ratio | PerUnit)[]): Ratio {
  let total = ratio(0n, 1n);
  for (const leaf of leaves) {
    if ('num' in leaf) {
      total = ratio(total.num * leaf.den + leaf.num * total.den, total.den * leaf.den);
    }
  }
  return total;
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
    const leaves: (Ratio | PerUnit)[] = [];
    const [tree, copy] = readRate(rate, currency, what, leaves, 1);
    if (inclusive && picking(tree)) {
      throw new RangeError(`${what} has a greatest or least, which inclusive prices don't allow`);
    }
    const perUnits = leaves.filter((leaf): leaf is PerUnit => 'currency' in leaf);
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
      rate: copy,
      tree,
      leaves,
      units: unitsOf(tree),
      currencies: [...new Set(perUnits.map((leaf) => leaf.currency))]
        .filter((other) => other !== currency)
        .toSorted(),
      factor: inclusive ? percents(leaves) : ratio(0n, 1n),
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
  readonly quantities: ReadonlyMap<string, Quantity>;
}

/** `digits` × 10^-`scale`, with no trailing zero after the point. */
interface Quantity {
  readonly digits: bigint;
  readonly scale: number;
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

/** An object to read own keys of: a Map or a class instance would read as empty. */
function plain(value: unknown, what: string): Values {
  const values = object(value, what);
  const prototype = Object.getPrototypeOf(values) as object | null;
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    throw new TypeError(`${what} must be a plain object`);
  }
  return values;
}

/** A decimal string, or a `Fixed`, of which `value` and `scale` are read. */
function readQuantity(value: unknown, what: string): Quantity {
  let digits: bigint;
  let scale: number;
  if (typeof value === 'string') {
    ({ digits, scale } = decimal(value));
  } else {
    // no `instanceof Fixed`: the class would come along with the entry
    // `Object`: a number or null has neither, and gets the message below
    const { value: held, scale: places } = Object(value) as Record<string, unknown>;
    if (
      !(typeof held === 'bigint' || Number.isSafeInteger(held)) ||
      !(Number.isInteger(places) && (places as number) >= 0 && (places as number) <= 1000)
    ) {
      throw new TypeError(`${what} must be a decimal string or a Fixed`);
    }
    digits = BigInt(held as number | bigint);
    scale = places as number;
  }
  while (scale > 0 && digits % 10n === 0n) {
    digits /= 10n;
    scale -= 1;
  }
  return { digits, scale };
}

function readQuantities(value: unknown, what: string): Map<string, Quantity> {
  const quantities = new Map<string, Quantity>();
  if (value !== undefined) {
    const values = plain(value, what);
    for (const unit of Object.keys(values)) {
      const given = values[unit];
      if (given === undefined) {
        continue;
      }
      if (unit === '') {
        throw new RangeError(`${what} has an empty unit`);
      }
      quantities.set(unit, readQuantity(given, `${quoted(unit)} of ${what}`));
    }
  }
  return quantities;
}

/** An amount of the rule's currency in the rule's units. */
function inRuleUnits({ minor, scale }: Given, what: string, rule: Compiled): bigint {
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
    const source = fields(item, 'a line', ['id', 'amounts', 'levies', 'consignment', 'quantity']);
    const { id, amounts, levies, consignment, quantity } = source;
    const own = filled(id, 'a line id');
    if (ids.has(own)) {
      throw new RangeError(`Line ${quoted(own)} is there twice`);
    }
    ids.add(own);
    const what = `line ${quoted(own)}`;
    if (amounts === undefined || levies === undefined) {
      throw new RangeError(`${what} needs amounts and levies`);
    }
    const values = plain(amounts, `amounts of ${what}`);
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
      return one.currency === rule.currency ? inRuleUnits(one, name, rule) : 0n;
    });
    const group =
      consignment === undefined ? undefined : filled(consignment, `consignment of ${what}`);
    const quantities = readQuantities(quantity, `quantity of ${what}`);
    const taken = new Set<number>();
    for (const levy of list(levies, `levies of ${what}`)) {
      const at = positions.get(string(levy, `a levy of ${what}`));
      if (at === undefined || taken.has(at)) {
        throw new RangeError(`${what} names an unknown levy, or one twice`);
      }
      taken.add(at);
      const { when, bounds, units: needed } = rule.levies[at]!;
      const missing = needed.find((unit) => !quantities.has(unit));
      if (missing !== undefined) {
        throw new RangeError(
          `${what} has no quantity in ${quoted(missing)}, which levy ${quoted(levy)} needs`,
        );
      }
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
      quantities,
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

/** A quantity left positive on a credit would charge a specific levy again. */
function checkSigns(lines: readonly Line[], rule: Compiled): void {
  for (const line of lines) {
    const total = line.amounts.reduce((all, amount) => all + amount, 0n);
    for (const levy of line.named) {
      const { id, units: needed } = rule.levies[levy]!;
      for (const unit of needed) {
        if (line.quantities.get(unit)!.digits * total < 0n) {
          throw new RangeError(
            `Line ${quoted(line.id)}: its amounts and its quantity in ${quoted(unit)}, which ` +
              `levy ${quoted(id)} needs, have opposite signs`,
          );
        }
      }
    }
  }
}

/** A levy's percents and perUnits over one denominator, `den`, and the exchange rates used. */
interface Parts {
  /** Per leaf: of a base in units for a percent, of a quantity for a perUnit. */
  readonly times: readonly bigint[];
  readonly den: bigint;
  readonly used: readonly Conversion[];
}

/** The least common multiple of two positive integers. */
const lcm = (first: bigint, second: bigint): bigint => first * ratio(second, first).num;

function partsOf(levy: number, rateOf: Rates, rule: Compiled): Parts {
  const { id, leaves, currencies } = rule.levies[levy]!;
  const pairs = new Map(currencies.map((from) => [from, rateOf(from, rule.currency)]));
  // foreign amounts are converted exactly, and not rounded
  const values = leaves.map((leaf) => {
    if ('num' in leaf) {
      return leaf;
    }
    const { num, den } = pairs.get(leaf.currency) ?? { num: 1n, den: 1n };
    return ratio(leaf.digits * num * pow10n(rule.scale), pow10n(leaf.scale) * den);
  });
  const den = values.reduce((common, value) => lcm(common, value.den), 1n);
  return {
    times: values.map((value) => value.num * (den / value.den)),
    den,
    used: [...pairs.values()].map(({ rate }): Conversion =>
      frozen({ what: 'perUnit', levy: id, rate }),
    ),
  };
}

/** The most decimals of a line's quantities in `units`. */
const placesOf = (line: Line, units: readonly string[]): number =>
  units.reduce((most, unit) => Math.max(most, line.quantities.get(unit)!.scale), 0);

/**
 * A rate on a line, times `den` × 10^`places`: `base` is given times 10^`places`. `picks` gets the
 * choice of each greatest and least, those not chosen too.
 */
function evaluate(
  tree: Tree,
  times: readonly bigint[],
  base: bigint,
  line: Line,
  places: number,
  picks: number[],
  levy: string,
): bigint {
  if (tree.kind === 'leaf') {
    if (tree.unit === undefined) {
      return base * times[tree.at]!;
    }
    const { digits, scale } = line.quantities.get(tree.unit)!;
    return digits * pow10n(places - scale) * times[tree.at]!;
  }
  const { kind, parts } = tree;
  const place = kind === 'sum' ? -1 : picks.push(0) - 1;
  const values = parts.map((part) => evaluate(part, times, base, line, places, picks, levy));
  if (kind === 'sum') {
    return values.reduce((total, value) => total + value, 0n);
  }
  if (values.some((value) => value > 0n) && values.some((value) => value < 0n)) {
    throw new RangeError(
      `Line ${quoted(line.id)}: levy ${quoted(levy)} has a ${kind} of amounts of both signs`,
    );
  }
  let chosen = 0;
  values.forEach((value, index) => {
    const best = values[chosen]!;
    // one sign, so the magnitudes compare as the values times it
    const more = (value < 0n ? -value : value) - (best < 0n ? -best : best);
    if (kind === 'greatest' ? more > 0n : more < 0n) {
      chosen = index;
    }
  });
  picks[place] = chosen;
  return values[chosen]!;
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
  picks: number[] | undefined;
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
    picks: undefined,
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
    // one levy's denominators differ by the decimals of its quantities: each divides the largest
    const bottom = group.reduce(
      (most, figure) => (figure.bottom > most ? figure.bottom : most),
      1n,
    );
    let total = 0n;
    let above = false;
    let below = false;
    for (const { top, bottom: own } of group) {
      total += top * (bottom / own);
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
        // top / its bottom × clamped / (magnitude / bottom)
        figure.top *= (bottom / figure.bottom) * clamped;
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
  const { id, tree, units: needed, base, when, bounds } = run.rule.levies[levy]!;
  const { times, den, used } = partsOf(levy, run.rateOf, run.rule);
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
    if (figure.met) {
      const line = run.lines[figure.line]!;
      const places = placesOf(line, needed);
      const shift = pow10n(places);
      const picks: number[] = [];
      figure.top = evaluate(tree, times, figure.base * shift, line, places, picks, id);
      figure.bottom = den * shift;
      figure.picks = picks.length > 0 ? frozen(picks) : undefined;
    } else {
      figure.bottom = den;
    }
  }
  // a bound counts as used if a cell that isn't zero is compared with it
  const compared = converted !== undefined && figures.some(({ top }) => top !== 0n);
  if (compared) {
    applyBounds(run, levy, figures, converted);
  }
  run.used[levy] = [
    ...[...thresholds.values()]
      .toSorted((first, second) => (first.codes < second.codes ? -1 : 1))
      .map(({ rate }): Conversion => frozen({ what: 'threshold', levy: id, rate })),
    ...used,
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
 * For inclusive prices every levy is a multiple of the exact net, from its percents, plus a part
 * from the line's quantities. Over one denominator, `whole`, the product of the percents'
 * denominators, each multiple is an integer of `parts`, in the rule's order.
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
  const units = [...new Set(named.flatMap((levy) => rule.levies[levy]!.units))];
  return { named, whole, parts, divisor, units };
}

type Multiples = ReturnType<typeof multiples>;

/** Lines that name the same levies: their net is rounded once, and the tax spread over them. */
interface Group {
  readonly shared: Multiples;
  readonly lines: [Line, Working][];
}

/**
 * What each levy of a line has whatever the net: its own perUnits and its percents of earlier
 * ones, as `fixed[i] / (whole × scale)`.
 */
function fixedParts(
  line: Line,
  { named, whole, units }: Multiples,
  rates: readonly Parts[],
  rule: Compiled,
) {
  const common = named.reduce((den, levy) => lcm(den, rates[levy]!.den), 1n);
  const places = placesOf(line, units);
  const values: (bigint | undefined)[] = [];
  let total = 0n;
  const fixed = named.map((levy) => {
    const { id, factor: rate, base, tree } = rule.levies[levy]!;
    const { times, den } = rates[levy]!;
    // the percents of a base of nothing are nothing: what is left is the perUnits
    const own = evaluate(tree, times, 0n, line, places, [], id);
    const part = (sum(base, values) / rate.den) * rate.num + own * (common / den) * whole;
    values[1 + levy] = part;
    total += part;
    return part;
  });
  return { fixed, total, scale: common * pow10n(places) };
}

function inclusiveGroup({ shared, lines }: Group, rates: readonly Parts[], rule: Compiled): void {
  const { whole, parts, divisor, units } = shared;
  const { step, mode } = rule.rounding;
  const gross = lines.reduce((total, [line]) => total + line.amounts[0]!, 0n);
  // line by line, then the rule's order. A line's exact net is `top / (scale × divisor)`
  const nets = lines.map(([line, working]) => {
    const price = line.amounts[0]!;
    const specific = units.length > 0 ? fixedParts(line, shared, rates, rule) : undefined;
    const scale = specific?.scale ?? 1n;
    const top = price * whole * scale - (specific?.total ?? 0n);
    working.figures.forEach((figure, index) => {
      if (specific === undefined) {
        figure.top = price * parts[index]!;
        figure.bottom = divisor;
      } else {
        figure.top = parts[index]! * top + specific.fixed[index]! * divisor;
        figure.bottom = whole * divisor * scale;
      }
    });
    return { top, scale };
  });
  // the scales differ by the decimals of the quantities: each divides the largest
  const most = nets.reduce((largest, { scale }) => (scale > largest ? scale : largest), 1n);
  const net = nets.reduce((total, { top, scale }) => total + top * (most / scale), 0n);
  roundTogether(
    lines.flatMap(([, working]) => working.figures),
    rule.rounding,
    gross - toStep(net, most * divisor, step, mode),
  );
  lines.forEach(([, working], at) => {
    for (const figure of working.figures) {
      working.net -= figure.amount;
      figure.values[1 + figure.levy] = figure.amount;
    }
    for (const figure of working.figures) {
      figure.values[0] = working.net;
      figure.base = sum(rule.levies[figure.levy]!.base, figure.values);
    }
    const { top, scale } = nets[at]!;
    working.netTop = top - working.net * divisor * scale;
    working.netBottom = divisor * scale;
  });
}

function inclusiveLines(lines: readonly Line[], rateOf: Rates, rule: Compiled) {
  // every exchange rate needed and every divisor is checked before anything is rounded
  const named = new Set(lines.flatMap((line) => line.named));
  const rates: Parts[] = [];
  const used = rule.levies.flatMap((_, levy) => {
    if (!named.has(levy)) {
      return [];
    }
    rates[levy] = partsOf(levy, rateOf, rule);
    return rates[levy].used;
  });
  // lines that name the same levies share their multiples, and unless rounded per line a group
  const sets = new Map<string, Multiples>();
  const groups = new Map<Multiples | Line, Group>();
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
    inclusiveGroup(group, rates, rule);
  }
  return { working, used };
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
  checkSigns(lines, compiled);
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
  const { working, used } = compiled.inclusive
    ? inclusiveLines(lines, rateOf, compiled)
    : exclusiveLines(lines, rateOf, compiled);
  conversions.push(...used);
  let net = 0n;
  let gross = 0n;
  const written = working.map((figured, index) => {
    const cells = figured.figures.map((figure): LevyCell => {
      const { levy, base, top, bottom, amount, met, when, picks, bound } = figure;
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
        when === undefined && picks === undefined && bound === undefined
          ? nothing
          : present<LevyCell['decided']>({ when, picks, bound });
      const { units: needed } = compiled.levies[levy]!;
      if (needed.length === 0 || !met) {
        return frozen({ ...one, decided });
      }
      const quantities = Object.fromEntries(
        needed.map((asked) => {
          const { digits, scale: places } = lines[index]!.quantities.get(asked)!;
          return [asked, formatScaled(digits, places)];
        }),
      );
      return frozen({ ...one, quantities: frozen(quantities), decided });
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
