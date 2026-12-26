// `@ducatjs/money/levies`: taxes, duties and fees by rules the caller supplies
// (docs/explanation/tax-design.md). ducat ships no rates and doesn't decide which levy applies.
// Built so far: percent rates, `base`, both price kinds, rounding per line, rate and document, and
// cash rounding of the total.
//
// Amounts are bigints in units of 10^-scale of the rule's rounding (only the payable may need more
// decimals), percents are exact ratios, and
// every value of a caller's is read once.
import { currencyExponent } from './currency.js';
import { checkScale, parseDecimal, pow10n, ratio, type Ratio } from './decimal.js';
import { ExactMoney } from './exact.js';
import { fromMinor, isMoney, toScaledUnits, type Money } from './money.js';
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
  }[];
}

/** One levy on one line, or its total over the lines. `residual` is `exact − amount`. */
export interface LevyCell {
  readonly id: string;
  readonly base: Money;
  readonly rate: LevyRate;
  readonly exact: ExactMoney;
  readonly amount: Money;
  readonly residual: ExactMoney;
}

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
  /** One per levy that a line names, in the rule's order. */
  readonly totals: readonly LevyCell[];
  readonly net: Money;
  /** `net` plus every total. */
  readonly gross: Money;
  /** `payable − gross`: zero without `payable` in the rule. */
  readonly adjustment: Money;
  readonly payable: Money;
}

// --- reading: the ledger's rules (src/ledger.ts), copied so that neither entry carries the other --

type Values = Readonly<Record<string, unknown>>;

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

/** percent/100 of a percent string: a decimal, or two around one '/'. */
function factor(text: string): Ratio {
  const parts = text.split('/');
  if (parts.length > 2) {
    throw new RangeError('A percent has at most one "/"');
  }
  const [top, bottom = { digits: 1n, scale: 0 }] = parts.map((part) => {
    try {
      return parseDecimal(part);
    } catch (error) {
      // a bad value of a rule is a RangeError, whatever the parser throws
      throw error instanceof SyntaxError ? new RangeError(error.message) : error;
    }
  });
  return ratio(top!.digits * pow10n(bottom.scale), bottom.digits * pow10n(top!.scale) * 100n);
}

/** A rounding with its defaults filled in, its step in units of 10^-scale of the rule's. */
interface Step {
  readonly level: Rounding['level'];
  readonly step: bigint;
  readonly mode: Mode;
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
    readonly rounding: Step;
  }[];
  readonly scale: number;
  readonly rounding: Step;
  /** The cash step, in units of 10^-`scale`, the rule's or finer; a step of 1 without `payable`. */
  readonly payable: { readonly scale: number; readonly step: bigint; readonly mode: Mode };
}

const LEVELS: readonly string[] = ['line', 'rate', 'document'];

/** `rounding`, or without a `level` the rule's `payable`: a copy of it, and its defaults. */
function readRounding(value: unknown, what: string, currency: string, hasLevel: boolean) {
  const known = ['scale', 'increment', 'mode'];
  const source = fields(value, what, hasLevel ? [...known, 'level'] : known);
  const { level, mode } = source;
  const copy: { -readonly [K in keyof Rounding]?: Rounding[K] } = {};
  if (hasLevel) {
    const given = string(level, `${what}.level`);
    if (!LEVELS.includes(given)) {
      throw new RangeError(`Unknown ${what}.level ${JSON.stringify(given)}`);
    }
    copy.level = given as Rounding['level'];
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
      throw new RangeError(`Invalid rounding mode ${JSON.stringify(given)}`);
    }
    copy.mode = given as Mode;
  }
  return {
    copy: Object.freeze(copy),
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
      : Object.freeze(list(amounts, 'amounts').map((item) => filled(item, 'an amount name')));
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
    const entry = fields(item, 'a levy', ['id', 'rate', 'base', 'rounding']);
    const { id: levyId, rate, base, rounding: theirs } = entry;
    const own = filled(levyId, 'a levy id');
    if (positions.has(own)) {
      throw new RangeError(`Duplicate name ${JSON.stringify(own)}`);
    }
    const what = `levy ${JSON.stringify(own)}`;
    if (rate === undefined) {
      throw new RangeError(`${what} has no rate`);
    }
    const { percent } = fields(rate, 'a rate', ['percent']);
    if (percent === undefined) {
      throw new RangeError(`${what} has no rate`);
    }
    const text = string(percent, 'rate.percent');
    const written =
      base === undefined
        ? undefined
        : Object.freeze(list(base, 'base').map((part) => string(part, 'a name in base')));
    const indexes =
      written?.map((part) => {
        const at = positions.get(part);
        if (at === undefined) {
          throw new RangeError(
            `base of ${what} names ${JSON.stringify(part)}, no amount or earlier levy`,
          );
        }
        return at;
      }) ?? all;
    if (indexes.length === 0 || new Set(indexes).size !== indexes.length) {
      throw new RangeError(`base of ${what} must name at least one, each once`);
    }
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
    positions.set(own, positions.size);
    return {
      id: own,
      rate: Object.freeze({ percent: text }),
      factor: factor(text),
      base: indexes,
      written,
      replaced: replaced?.copy as Rounding | undefined,
      rounding:
        replaced === undefined
          ? finest
          : stepAt(replaced, scale, finest.step, `rounding of ${what}`),
    };
  });

  checkTogether(compiled, names.length);
  const read =
    payable === undefined ? undefined : readRounding(payable, 'payable', currency, false);
  const finer = Math.max(scale, read?.scale ?? 0);
  const cash = read ? stepAt(read, finer, 1n, 'payable') : { step: 1n, mode: finest.mode };
  const rule: LevyRule = Object.freeze({
    ...(ruleId === undefined ? {} : { id: ruleId }),
    currency,
    prices: kind,
    ...(given === undefined ? {} : { amounts: given }),
    levies: Object.freeze(
      compiled.map(({ id: own, rate, written, replaced }) =>
        Object.freeze({
          id: own,
          rate,
          ...(written === undefined ? {} : { base: written }),
          ...(replaced === undefined ? {} : { rounding: replaced }),
        }),
      ),
    ),
    rounding: main.copy as Rounding,
    ...(read === undefined ? {} : { payable: read.copy }),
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
 * named in a `base`, since it has no rounded amount until all of them are computed.
 */
function checkTogether(levies: Compiled['levies'], amounts: number): void {
  const first = levies.find(({ rounding }) => rounding.level === 'document')?.rounding;
  for (const { id, base, rounding } of levies) {
    if (
      rounding.level === 'document' &&
      (rounding.step !== first!.step || rounding.mode !== first!.mode)
    ) {
      throw new RangeError(
        `Levy ${JSON.stringify(id)} needs the step and mode of the other levies rounded per document`,
      );
    }
    for (const at of base) {
      const named = levies[at - amounts];
      if (named?.rounding.level === 'document') {
        throw new RangeError(
          `base of levy ${JSON.stringify(id)} names ${JSON.stringify(named.id)}, which is rounded per document`,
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

interface Line {
  readonly id: string;
  /** In units of 10^-scale, in the order of the rule's amounts. */
  readonly amounts: readonly bigint[];
  /** The positions of the levies the line names, in the rule's order. */
  readonly named: readonly number[];
}

function units(value: unknown, what: string, rule: Compiled): bigint {
  if (!isMoney(value)) {
    throw new TypeError(`${what} must be Money (from this copy of ducat)`);
  }
  const { minor, currency, scale } = value;
  if (currency !== rule.currency) {
    throw new RangeError(
      `${what} is in ${currency}, the rule in ${rule.currency}: converting isn't built yet`,
    );
  }
  // fromMinor checks what JavaScript may have put in a Money
  const amount = toScaledUnits(fromMinor(minor, currency, scale));
  const up = rule.scale - scale;
  const divisor = up < 0 ? pow10n(-up) : 1n;
  const result = up < 0 ? amount / divisor : amount * pow10n(up);
  if (amount % divisor !== 0n || result % rule.rounding.step !== 0n) {
    throw new RangeError(`${what} is not a multiple of the rule's step`);
  }
  return result;
}

function readDocument(value: unknown, rule: Compiled): Line[] {
  const { lines } = fields(value, 'the document', ['lines']);
  const positions = new Map(rule.levies.map(({ id }, index) => [id, index]));
  const known = new Set(rule.amounts);
  const ids = new Set<string>();
  return list(lines, 'lines').map((item) => {
    const { id, amounts, levies } = fields(item, 'a line', ['id', 'amounts', 'levies']);
    const own = filled(id, 'a line id');
    if (ids.has(own)) {
      throw new RangeError(`Line ${JSON.stringify(own)} is there twice`);
    }
    ids.add(own);
    const what = `line ${JSON.stringify(own)}`;
    if (amounts === undefined || levies === undefined) {
      throw new RangeError(`${what} needs amounts and levies`);
    }
    const given = object(amounts, `amounts of ${what}`);
    // a Map or a class instance has no own keys to read: refuse it rather than find it empty
    const prototype = Object.getPrototypeOf(given) as object | null;
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
      throw new TypeError(`amounts of ${what} must be a plain object`);
    }
    const keys = new Set(Object.keys(given));
    for (const key of keys) {
      if (!known.has(key) && given[key] !== undefined) {
        throw new RangeError(`${what} has an unknown amount ${JSON.stringify(key)}`);
      }
    }
    const values = rule.amounts.map((key) => {
      const amount = keys.has(key) ? given[key] : undefined;
      if (amount === undefined) {
        throw new RangeError(`${what} lacks the amount ${JSON.stringify(key)}`);
      }
      return units(amount, `amount ${JSON.stringify(key)} of ${what}`, rule);
    });
    const named = new Set<number>();
    for (const levy of list(levies, `levies of ${what}`)) {
      const at = positions.get(string(levy, `a levy of ${what}`));
      if (at === undefined || named.has(at)) {
        throw new RangeError(`${what} names an unknown levy, or one twice`);
      }
      named.add(at);
    }
    return {
      id: own,
      amounts: values,
      named: [...named].toSorted((first, second) => first - second),
    };
  });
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

/** A levy on a line before it is written out: figures in units, `exact` is `top / bottom` units. */
interface Figure {
  readonly levy: number;
  /** Of its line: a place per amount and levy, for later bases. */
  readonly values: (bigint | undefined)[];
  base: bigint;
  top: bigint;
  bottom: bigint;
  amount: bigint;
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

function emptyWorking(line: Line, net: bigint): Working {
  const values: (bigint | undefined)[] = [...line.amounts];
  const figures = line.named.map((levy): Figure => ({
    levy,
    values,
    base: 0n,
    top: 0n,
    bottom: 1n,
    amount: 0n,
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

function exclusiveLines(lines: readonly Line[], rule: Compiled): Working[] {
  const { amounts, levies } = rule;
  const working = lines.map((line) =>
    emptyWorking(
      line,
      line.amounts.reduce((total, amount) => total + amount, 0n),
    ),
  );
  // for each levy, its figure on each line that names it
  const naming = levies.map((): Figure[] => []);
  // the figures rounded per document, in line order and then the rule's: the order of ties
  const together: Figure[] = [];
  for (const figure of working.flatMap(({ figures }) => figures)) {
    const document = levies[figure.levy]!.rounding.level === 'document';
    (document ? together : naming[figure.levy]!).push(figure);
  }
  // what is rounded together, in order: each levy is wholly rounded before the next, and those
  // rounded per document last. A group of one is that figure rounded with the mode.
  const groups = levies.flatMap(({ rounding }, levy) =>
    rounding.level === 'line' ? naming[levy]!.map((figure) => [figure]) : [naming[levy]!],
  );
  for (const group of [...groups, together]) {
    if (group.length === 0) {
      continue;
    }
    for (const figure of group) {
      const { factor: rate, base } = levies[figure.levy]!;
      figure.base = sum(base, figure.values);
      figure.top = figure.base * rate.num;
      figure.bottom = rate.den;
    }
    roundTogether(group, levies[group[0]!.levy]!.rounding);
    for (const figure of group) {
      figure.values[amounts.length + figure.levy] = figure.amount;
    }
  }
  return working;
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
  const working = lines.map((line) => {
    // by the levies' places in the rule: an id may hold any separator
    const key = line.named.join();
    let shared = sets.get(key);
    if (shared === undefined) {
      shared = multiples(line.named, rule);
      sets.set(key, shared);
    }
    if (shared.divisor <= 0n) {
      throw new RangeError(
        `Line ${JSON.stringify(line.id)}: its levies add up to -100% or less, so no net has its price`,
      );
    }
    // the price, less each levy once it is known
    const own = emptyWorking(line, line.amounts[0]!);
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
  const lines = readDocument(document, compiled);
  const unit = pow10n(scale);
  const money = (amount: bigint): Money => Object.freeze(fromMinor(amount, currency, scale));
  // top / bottom units, as an exact amount of major units
  const exact = (top: bigint, bottom: bigint): ExactMoney =>
    frozen(new ExactMoney(currency, top, bottom * unit));
  const cell = (
    levy: number,
    base: bigint,
    value: ExactMoney,
    amount: bigint,
    residual: ExactMoney,
  ): LevyCell => {
    const { id, rate } = compiled.levies[levy]!;
    return Object.freeze({
      id,
      base: money(base),
      rate,
      exact: value,
      amount: money(amount),
      residual,
    });
  };

  // Each levy's total. Exact values are added as numerators, one sum per denominator (a set of
  // levies, in inclusive prices), and the sums only at the end: added line by line, the common
  // denominator would be carried through every addition. Reducing an exact value can cost more than
  // anything else here, so a total of one cell takes that cell's.
  interface Total {
    base: bigint;
    amount: bigint;
    tops: Map<bigint, bigint>;
    only: LevyCell | undefined;
  }
  const totals = compiled.levies.map((): Total | undefined => undefined);
  const working = (compiled.inclusive ? inclusiveLines : exclusiveLines)(lines, compiled);
  let net = 0n;
  let gross = 0n;
  const written = working.map((figured, index) => {
    const cells = figured.figures.map(({ levy, base, top, bottom, amount }) => {
      const value = exact(top, bottom);
      const residual = exact(top - amount * bottom, bottom);
      const figure = cell(levy, base, value, amount, residual);
      const total = totals[levy];
      if (total === undefined) {
        totals[levy] = { base, amount, tops: new Map([[bottom, top]]), only: figure };
      } else {
        total.base += base;
        total.amount += amount;
        total.tops.set(bottom, (total.tops.get(bottom) ?? 0n) + top);
        total.only = undefined;
      }
      return figure;
    });
    const lineGross = figured.figures.reduce((total, { amount }) => total + amount, figured.net);
    net += figured.net;
    gross += lineGross;
    return Object.freeze({
      id: lines[index]!.id,
      net: money(figured.net),
      netResidual: exact(figured.netTop, figured.netBottom),
      levies: Object.freeze(cells),
      gross: money(lineGross),
    });
  });

  const cash = compiled.payable;
  // the gross at the payable's scale, then the payable
  const before = gross * pow10n(cash.scale - scale);
  const payable = toStep(before, 1n, cash.step, cash.mode);
  const due = (amount: bigint): Money => Object.freeze(fromMinor(amount, currency, cash.scale));
  return Object.freeze({
    ...(compiled.rule.id === undefined ? {} : { rule: compiled.rule.id }),
    lines: Object.freeze(written),
    totals: Object.freeze(
      totals.flatMap((total, levy) => {
        if (total === undefined) {
          return [];
        }
        if (total.only !== undefined) {
          return [total.only];
        }
        const value = frozen(
          addInPairs([...total.tops].map(([bottom, top]) => exact(top, bottom))),
        );
        const residual = frozen(value.subtract(money(total.amount)));
        return [cell(levy, total.base, value, total.amount, residual)];
      }),
    ),
    net: money(net),
    gross: money(gross),
    adjustment: due(payable - before),
    payable: due(payable),
  });
}
