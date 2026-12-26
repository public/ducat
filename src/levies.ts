// `@ducatjs/money/levies`: taxes, duties and fees by rules the caller supplies
// (docs/explanation/tax-design.md). ducat ships no rates and doesn't decide which levy applies.
// Built so far: percent rates, `base`, both price kinds and rounding per line.
//
// Amounts are bigints in units of 10^-scale of the rule's rounding, percents are exact ratios, and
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
  readonly level: 'line';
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
  }[];
  readonly rounding: Rounding;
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
  }[];
  readonly scale: number;
  readonly increment: bigint;
  readonly mode: Mode;
}

function compileRounding(value: unknown, currency: string) {
  const source = fields(value, 'rounding', ['level', 'scale', 'increment', 'mode']);
  const { level, scale, increment, mode } = source;
  const rounding: { -readonly [K in keyof Rounding]: Rounding[K] } = { level: 'line' };
  if (string(level, 'rounding.level') !== 'line') {
    throw new RangeError(
      `Unknown rounding.level ${JSON.stringify(level)}: only 'line' is built so far`,
    );
  }
  if (scale !== undefined) {
    if (typeof scale !== 'number') {
      throw new TypeError('rounding.scale must be a number');
    }
    rounding.scale = checkScale(scale) + 0;
  }
  if (increment !== undefined) {
    if (typeof increment !== 'number') {
      throw new TypeError('rounding.increment must be a number');
    }
    if (!(Number.isSafeInteger(increment) && increment >= 1)) {
      throw new RangeError(`Invalid increment ${increment}; it must be a positive integer`);
    }
    rounding.increment = increment;
  }
  if (mode !== undefined) {
    const given = string(mode, 'rounding.mode');
    if (Object.hasOwn(UNMIRRORED, given)) {
      throw new RangeError(
        `rounding.mode '${given}' would not mirror a credit note; use '${UNMIRRORED[given]}'`,
      );
    }
    if (!MODES.includes(given)) {
      throw new RangeError(`Invalid rounding mode ${JSON.stringify(given)}`);
    }
    rounding.mode = given as Mode;
  }
  return {
    rounding: Object.freeze(rounding),
    scale: rounding.scale ?? currencyExponent(currency),
    increment: BigInt(rounding.increment ?? 1),
    mode: rounding.mode ?? 'halfExpand',
  };
}

function compile(value: unknown): Compiled {
  const source = fields(value, 'the rule', [
    'id',
    'currency',
    'prices',
    'amounts',
    'levies',
    'rounding',
  ]);
  const { id, currency: code, prices, amounts, levies, rounding } = source;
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

  const compiled = list(levies, 'levies').map((item) => {
    const entry = fields(item, 'a levy', ['id', 'rate', 'base']);
    const { id: levyId, rate, base } = entry;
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
    positions.set(own, positions.size);
    return {
      id: own,
      rate: Object.freeze({ percent: text }),
      factor: factor(text),
      base: indexes,
      written,
    };
  });

  const { rounding: copy, ...step } = compileRounding(rounding, currency);
  const rule: LevyRule = Object.freeze({
    ...(ruleId === undefined ? {} : { id: ruleId }),
    currency,
    prices: kind,
    ...(given === undefined ? {} : { amounts: given }),
    levies: Object.freeze(
      compiled.map(({ id: own, rate, written }) =>
        Object.freeze({ id: own, rate, ...(written === undefined ? {} : { base: written }) }),
      ),
    ),
    rounding: copy,
  });
  return { rule, currency, inclusive, amounts: names, levies: compiled, ...step };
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
  if (amount % divisor !== 0n || result % rule.increment !== 0n) {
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

/** `numerator / denominator` rounded to the rule's step, in units; the denominator is positive. */
function toStep(numerator: bigint, denominator: bigint, rule: Compiled, mode: Mode): bigint {
  return divideAndRoundBigint(numerator, denominator * rule.increment, mode) * rule.increment;
}

/** A levy on a line before it is written out: figures in units, `exact` is `top / bottom` units. */
interface Figure {
  readonly levy: number;
  readonly base: bigint;
  readonly top: bigint;
  readonly bottom: bigint;
  readonly amount: bigint;
}

/** The sum of the figures a base names; `values` has a place per amount and levy. */
function sum(base: readonly number[], values: readonly (bigint | undefined)[]): bigint {
  let total = 0n;
  for (const at of base) {
    total += values[at] ?? 0n;
  }
  return total;
}

function exclusiveLine(line: Line, rule: Compiled) {
  const values: (bigint | undefined)[] = [...line.amounts];
  const figures = line.named.map((levy): Figure => {
    const { factor: rate, base } = rule.levies[levy]!;
    const on = sum(base, values);
    const top = on * rate.num;
    const amount = toStep(top, rate.den, rule, rule.mode);
    values[rule.amounts.length + levy] = amount;
    return { levy, base: on, top, bottom: rate.den, amount };
  });
  const net = line.amounts.reduce((total, amount) => total + amount, 0n);
  return { net, netTop: 0n, netBottom: 1n, figures };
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

function compare(first: bigint, second: bigint): number {
  if (first === second) {
    return 0;
  }
  return first < second ? -1 : 1;
}

function inclusiveLine(line: Line, rule: Compiled, { whole, parts, divisor }: Multiples) {
  const gross = line.amounts[0]!;
  const net = toStep(gross * whole, divisor, rule, rule.mode);
  // the spread: each exact value rounded half away from zero, then a step each to those with the
  // largest error in the direction of what is missing from gross − net, ties in the rule's order
  const tops = parts.map((part) => gross * part);
  const amounts = tops.map((top) => toStep(top, divisor, rule, 'halfExpand'));
  const missing = amounts.reduce((rest, amount) => rest - amount, gross - net);
  if (missing !== 0n) {
    const sign = missing > 0n ? 1n : -1n;
    const errors = tops.map((top, index) => sign * (top - amounts[index]! * divisor));
    const order = errors
      .map((_, index) => index)
      .toSorted((first, second) => compare(errors[second]!, errors[first]!));
    for (const index of order.slice(0, Number((sign * missing) / rule.increment))) {
      amounts[index] = amounts[index]! + sign * rule.increment;
    }
  }
  const values: (bigint | undefined)[] = [net];
  line.named.forEach((levy, index) => {
    values[1 + levy] = amounts[index];
  });
  const figures = line.named.map((levy, index): Figure => ({
    levy,
    base: sum(rule.levies[levy]!.base, values),
    top: tops[index]!,
    bottom: divisor,
    amount: amounts[index]!,
  }));
  return { net, netTop: gross * whole - net * divisor, netBottom: divisor, figures };
}

/**
 * Every levy of the rule that each line of the document names, with the exact value of each and
 * what rounding left out. `net + Σ totals = gross`, per line and in all. The rule is checked
 * first, so a hand-built one is refused or used as `levyRule` would copy it.
 */
export function assess(rule: LevyRule, document: LevyDocument): Assessment {
  const compiled = compile(rule);
  const { currency, scale, inclusive } = compiled;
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

  // Each levy's total. `residual` is that of the only cell so far: reducing an exact value can cost
  // more than anything else here (long chains in inclusive prices), so none is worked out twice.
  interface Total {
    base: bigint;
    amount: bigint;
    exact: ExactMoney;
    residual: ExactMoney | undefined;
  }
  const totals = compiled.levies.map((): Total | undefined => undefined);
  // lines that name the same levies share their multiples
  const sets = new Map<string, Multiples>();
  let net = 0n;
  let gross = 0n;
  const written = lines.map((line) => {
    let figured;
    if (inclusive) {
      const key = line.named.join();
      let shared = sets.get(key);
      if (shared === undefined) {
        shared = multiples(line.named, compiled);
        sets.set(key, shared);
      }
      if (shared.divisor <= 0n) {
        throw new RangeError(
          `Line ${JSON.stringify(line.id)}: its levies add up to -100% or less, so no net has its price`,
        );
      }
      figured = inclusiveLine(line, compiled, shared);
    } else {
      figured = exclusiveLine(line, compiled);
    }
    const cells = figured.figures.map(({ levy, base, top, bottom, amount }) => {
      const value = exact(top, bottom);
      const residual = exact(top - amount * bottom, bottom);
      const total = totals[levy];
      if (total === undefined) {
        totals[levy] = { base, amount, exact: value, residual };
      } else {
        total.base += base;
        total.amount += amount;
        total.exact = frozen(total.exact.add(value));
        total.residual = undefined;
      }
      return cell(levy, base, value, amount, residual);
    });
    const lineGross = figured.figures.reduce((total, { amount }) => total + amount, figured.net);
    net += figured.net;
    gross += lineGross;
    return Object.freeze({
      id: line.id,
      net: money(figured.net),
      netResidual: exact(figured.netTop, figured.netBottom),
      levies: Object.freeze(cells),
      gross: money(lineGross),
    });
  });

  return Object.freeze({
    ...(compiled.rule.id === undefined ? {} : { rule: compiled.rule.id }),
    lines: Object.freeze(written),
    totals: Object.freeze(
      totals.flatMap((total, levy) =>
        total === undefined
          ? []
          : [
              cell(
                levy,
                total.base,
                total.exact,
                total.amount,
                total.residual ?? frozen(total.exact.subtract(money(total.amount))),
              ),
            ],
      ),
    ),
    net: money(net),
    gross: money(gross),
  });
}
