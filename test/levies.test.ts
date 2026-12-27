// Levies (@ducatjs/money/levies). The shared vectors (spec/vectors/levies) check the rules and
// figures against a model in Python; these cases are those only JavaScript can make, agreement with
// addTax and extractTax, a second model of tax-inclusive prices, and properties. Every rate here is
// an illustration.
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assess,
  levyRule,
  type Condition,
  type LevyCell,
  type LevyRate,
  type Assessment,
  type LevyRule,
  type Mode,
  type Rounding,
} from '../src/entries/levies.js';
import { exact, sumExact, type ExactMoney } from '../src/exact.js';
import { exchangeRate, type Rate } from '../src/convert.js';
import { fixed, fromScaled, type Fixed } from '../src/fixed.js';
import { fromMinor } from '../src/index.js';
import { money, type Money } from '../src/plugins/all.js';
import { addTax, extractTax } from '../src/tax.js';

const MODES: Mode[] = ['halfEven', 'halfExpand', 'halfTrunc', 'expand', 'trunc', 'unnecessary'];
const line = { level: 'line' } as const;
const eur = (amount: string) => money(amount, 'EUR');

/** The result, or the name of what was thrown. */
function outcome<T>(call: () => T): T | string {
  try {
    return call();
  } catch (error) {
    return (error as Error).name;
  }
}

const one = (percent: string, price: Money, rounding: LevyRule['rounding'] = line) => ({
  rule: (prices: LevyRule['prices']): LevyRule => ({
    currency: price.currency,
    prices,
    levies: [{ id: 'vat', rate: { percent } }],
    rounding,
  }),
  document: { lines: [{ id: '1', amounts: { price }, levies: ['vat'] }] },
});

const percent = fc.oneof(
  fc.integer({ min: -9999, max: 30_000 }).map((n) => String(n / 100)),
  fc
    .tuple(fc.integer({ min: -99, max: 500 }), fc.integer({ min: 1, max: 997 }))
    .map(([n, d]) => `${n}/${d}`),
);
const units = fc.oneof(
  fc.integer({ min: -100_000, max: 100_000 }).map(BigInt),
  fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
);
const currency = fc.constantFrom('EUR', 'JPY', 'KWD');
const exponent = { EUR: 2, JPY: 0, KWD: 3 } as const;

const texts = (parts: { net: Money; tax: Money; gross: Money }) =>
  [parts.net, parts.tax, parts.gross].map(String);
const split = ({ net, totals, gross }: Assessment) => texts({ net, tax: totals[0]!.amount, gross });

describe('one levy on one line', () => {
  it('is addTax for exclusive prices and extractTax for inclusive ones, in all six modes', () => {
    fc.assert(
      fc.property(currency, units, percent, fc.constantFrom(...MODES), (code, n, rate, mode) => {
        const price = fromMinor(n, code);
        const { rule, document } = one(rate, price, { level: 'line', mode });
        expect(outcome(() => split(assess(rule('exclusive'), document)))).toEqual(
          outcome(() => texts(addTax(price, rate, mode))),
        );
        expect(outcome(() => split(assess(rule('inclusive'), document)))).toEqual(
          outcome(() => texts(extractTax(price, rate, mode))),
        );
      }),
      { numRuns: 3000 },
    );
  });
});

// --- random rules and documents -----------------------------------------------------------------

type Level = LevyRule['rounding']['level'];
const LEVELS: Level[] = ['line', 'rate', 'document'];

interface Case {
  rule: LevyRule;
  /** Per line: amounts in units of the rule's scale, and the levies named. */
  lines: {
    amounts: bigint[];
    named: string[];
    consignment?: string;
    /** Which amounts are in USD, in cents, instead. */
    foreign?: boolean[];
  }[];
  scale: number;
  step: bigint;
  /** USD→ the rule's currency and back. */
  rates?: [string, string];
}

// ties and whole steps need small figures and round rates
const anyPercent = fc.oneof(percent, fc.constantFrom('0', '10', '25', '50', '-50', '100'));
const anyUnits = fc.oneof(units, fc.integer({ min: -12, max: 12 }).map(BigInt));

const cases = (prices: LevyRule['prices'], modes: readonly Mode[] = MODES.slice(0, 5)) =>
  fc
    .record({
      code: currency,
      scale: fc.option(fc.constantFrom(0, 2, 4), { nil: undefined }),
      // how many amounts, then for each levy its percent, the names its base picks, whether it
      // has a rounding of its own and whether each line names it
      width: prices === 'inclusive' ? fc.constant(1) : fc.integer({ min: 1, max: 3 }),
      levies: fc.array(
        fc.record({
          rate: anyPercent,
          picks: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
          own: fc.option(
            fc.record({
              level: fc.constantFrom(...LEVELS),
              times: fc.constantFrom(1, 2, 5, 10, 100),
              mode: fc.constantFrom(...modes),
            }),
          ),
        }),
        { maxLength: 5 },
      ),
      lines: fc.array(
        fc.record({
          values: fc.array(anyUnits, { minLength: 3, maxLength: 3 }),
          names: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        }),
        { maxLength: 6 },
      ),
      increment: fc.constantFrom(1, 5, 25),
      level: fc.constantFrom(...LEVELS),
      mode: fc.constantFrom(...modes),
      payable: fc.option(
        fc.record(
          {
            scale: fc.constantFrom(0, 2, 4),
            increment: fc.constantFrom(1, 5, 25, 100),
            mode: fc.constantFrom(...modes),
          },
          { requiredKeys: [] },
        ),
        { nil: undefined },
      ),
    })
    .map((given): Case => {
      const { code, width, lines, increment, level, mode, payable } = given;
      const scale = given.scale ?? exponent[code];
      const amounts = ['price', 'freight', 'discount'].slice(0, width);
      // one rounding for all levies at level document
      let shared: Rounding | undefined =
        level === 'document' ? { level, scale, increment, mode } : undefined;
      const roundings = given.levies.map(({ own }) => {
        if (prices === 'inclusive' || own === null) {
          return undefined;
        }
        const rounding = {
          level: own.level,
          scale,
          increment: increment * own.times,
          mode: own.mode,
        };
        return own.level === 'document' ? (shared ??= rounding) : rounding;
      });
      const together = (at: number) => (roundings[at]?.level ?? level) === 'document';
      const built = given.levies.map(({ rate, picks }, index) => {
        const names = [...amounts, ...given.levies.slice(0, index).map((_, at) => `l${at}`)];
        const picked = names.filter(
          (name, at) =>
            (picks[at] || (prices === 'inclusive' && at === 0)) &&
            (at < width || !together(at - width)),
        );
        const rounding = roundings[index];
        return {
          id: `l${index}`,
          rate: { percent: rate },
          base: picked.length === 0 ? [names[0]!] : picked,
          ...(rounding === undefined ? {} : { rounding }),
        };
      });
      const step = BigInt(increment);
      return {
        rule: {
          currency: code,
          prices,
          amounts,
          levies: built,
          rounding: { level, scale, increment, mode },
          ...(payable === undefined ? {} : { payable }),
        },
        lines: lines.map(({ values, names }) => ({
          amounts: values.slice(0, width).map((value) => value * step),
          named: built.filter((_, at) => names[at]).map(({ id }) => id),
        })),
        scale,
        step,
      };
    });

function documentOf({ rule, lines, scale, rates }: Case, sign = 1n) {
  return {
    lines: lines.map(({ amounts, named, consignment, foreign }, index) => ({
      id: String(index),
      amounts: Object.fromEntries(
        rule.amounts!.map((name, at) => [
          name,
          foreign?.[at]
            ? fromMinor(sign * amounts[at]!, 'USD', 2)
            : fromMinor(sign * amounts[at]!, rule.currency, scale),
        ]),
      ),
      levies: named,
      ...(consignment === undefined ? {} : { consignment }),
    })),
    ...(rates === undefined
      ? {}
      : {
          rates: [
            exchangeRate('USD', rule.currency, rates[0]),
            exchangeRate(rule.currency, 'USD', rates[1]),
          ],
        }),
  };
}

const LEVY_TESTS = ['atLeast', 'over', 'upTo', 'below'] as const;
const SCOPES = ['line', 'consignment', 'document'] as const;

/** Exclusive cases with conditions, bounds, consignments and amounts in USD. */
const decorated = (modes: readonly Mode[] = MODES.slice(0, 5)) =>
  fc
    .record({
      base: cases('exclusive', modes),
      levies: fc.array(
        fc.record({
          when: fc.array(
            fc.record({
              on: fc.constantFrom(...SCOPES),
              is: fc.constantFrom(...LEVY_TESTS),
              // small thresholds, which small amounts hit exactly
              at: fc.integer({ min: 0, max: 30 }),
              usd: fc.boolean(),
              of: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
            }),
            { maxLength: 2 },
          ),
          bound: fc.option(
            fc.record({
              per: fc.constantFrom(...SCOPES),
              low: fc.integer({ min: 0, max: 5 }),
              more: fc.integer({ min: 0, max: 20 }),
              which: fc.constantFrom('min', 'max', 'both'),
            }),
          ),
        }),
        { minLength: 5, maxLength: 5 },
      ),
      lines: fc.array(
        fc.record({
          consignment: fc.constantFrom('p', 'q'),
          foreign: fc.array(fc.boolean(), { minLength: 3, maxLength: 3 }),
        }),
        { minLength: 6, maxLength: 6 },
      ),
      // 0 keeps the signs as they are, which a bound of a group mostly refuses
      sign: fc.constantFrom(1n, -1n, 0n),
      foreign: fc.boolean(),
      rates: fc.tuple(fc.constantFrom('0.92', '0.5', '2'), fc.constantFrom('1.1', '3', '1/3')),
    })
    .map(({ base, levies, lines, sign, foreign, rates }): Case => {
      const { rule, scale } = base;
      const code = rule.currency;
      const text = (minor: bigint) => fromMinor(minor, code, scale).toJSON().amount;
      const together = (levy: LevyRule['levies'][number]) =>
        (levy.rounding ?? rule.rounding).level === 'document';
      const built = rule.levies.map((levy, index) => {
        const { when, bound } = levies[index]!;
        const names = [
          ...rule.amounts!,
          ...rule.levies.slice(0, index).flatMap((each) => (together(each) ? [] : [each.id])),
        ];
        const conditions = when.map(({ on, is, at, usd, of }) => {
          const picked = names.filter((_, position) => of[position]);
          return {
            on,
            is,
            of: picked.length === 0 ? [names[0]!] : picked,
            amount: {
              amount: text(BigInt(at) * base.step),
              currency: usd && foreign ? 'USD' : code,
            },
          };
        });
        const { increment = 1, level } = levy.rounding ?? rule.rounding;
        const per = bound && level === 'rate' ? bound.per : 'line';
        const limit = (steps: number) => ({ amount: text(BigInt(steps * increment)), per });
        return {
          ...levy,
          when: conditions,
          ...(bound && bound.which !== 'max' ? { min: limit(bound.low) } : {}),
          ...(bound && bound.which !== 'min' ? { max: limit(bound.low + bound.more) } : {}),
        };
      });
      return {
        ...base,
        rule: { ...rule, levies: built },
        lines: base.lines.map((sold, index) => ({
          ...sold,
          amounts: sold.amounts.map((value) => {
            const size = value < 0n ? -value : value;
            return sign === 0n ? value : sign * size;
          }),
          consignment: lines[index]!.consignment,
          ...(foreign ? { foreign: lines[index]!.foreign } : {}),
        })),
        ...(foreign ? { rates } : {}),
      };
    });

const run = (given: Case, sign = 1n) => assess(given.rule, documentOf(given, sign));

/** Whether no line's levies add up to -100% or less (only inclusive prices care). */
const assessable = (given: Case) => outcome(() => run(given)) !== 'RangeError';

/** The levies' own rounding or the rule's. */
const roundingOf = (rule: LevyRule, id: string) =>
  rule.levies.find((levy) => levy.id === id)!.rounding ?? rule.rounding;

function checkIdentities(result: Assessment, { rule, scale }: Case) {
  const code = rule.currency;
  const zero = fromMinor(0n, code, scale);
  const add = (amounts: Money[]) => amounts.reduce((sum, amount) => sum.add(amount), zero);
  for (const written of result.lines) {
    const amounts = written.levies.map((cell) => cell.amount);
    expect(String(written.net.add(add(amounts)))).toBe(String(written.gross));
    for (const cell of written.levies) {
      expect(cell.residual.equals(cell.exact.subtract(exact(cell.amount)))).toBe(true);
      // less than a step from exact, however it was rounded
      if (rule.prices === 'exclusive') {
        const { increment = 1, scale: places = scale } = roundingOf(rule, cell.id);
        const step = exact(fromMinor(BigInt(increment), code, places));
        const off = cell.residual.isNegative() ? cell.residual.negate() : cell.residual;
        expect(step.greaterThan(off)).toBe(true);
      }
    }
  }
  for (const sum of result.totals) {
    const cells = result.lines.flatMap(({ levies }) => levies.filter(({ id }) => id === sum.id));
    expect(String(add(cells.map((cell) => cell.amount)))).toBe(String(sum.amount));
    const taxed = cells.filter((cell) => cell.decided.when?.every(({ met }) => met) ?? true);
    expect(String(add(taxed.map((cell) => cell.base)))).toBe(String(sum.base));
    const exacts = cells.map((cell) => cell.exact);
    expect(sumExact(exacts, code).equals(sum.exact)).toBe(true);
    const residuals = cells.map((cell) => cell.residual);
    expect(sumExact(residuals, code).equals(sum.residual)).toBe(true);
    expect(sum.residual.equals(sum.exact.subtract(exact(sum.amount)))).toBe(true);
  }
  expect(String(add(result.lines.map((written) => written.net)))).toBe(String(result.net));
  expect(String(result.net.add(add(result.totals.map((sum) => sum.amount))))).toBe(
    String(result.gross),
  );
  expect(String(result.payable.subtract(result.gross))).toBe(String(result.adjustment));
  if (rule.payable === undefined) {
    expect(result.adjustment.isZero()).toBe(true);
  }
}

/** Every figure of a result as text, each amount and exact value multiplied by `sign`. */
function figures(result: Assessment, sign: 1 | -1) {
  const m = (amount: Money) => String(sign === 1 ? amount : amount.negate());
  const x = (value: ExactMoney) => String(sign === 1 ? value : value.negate());
  const total = (c: Assessment['totals'][number]) => [
    c.id,
    m(c.base),
    x(c.exact),
    m(c.amount),
    x(c.residual),
  ];
  const cell = (c: LevyCell) => [
    total(c),
    c.decided.bound,
    c.decided.when?.map(({ met, compared }) => [met, x(compared)]),
  ];
  return [
    result.lines.map((l) => [m(l.net), x(l.netResidual), l.levies.map(cell), m(l.gross)]),
    result.totals.map(total),
    m(result.net),
    m(result.gross),
    m(result.adjustment),
    m(result.payable),
  ];
}

describe.each(['exclusive', 'inclusive'] as const)('any rule with %s prices', (prices) => {
  it('keeps the identities, and negating every amount negates every figure', () => {
    fc.assert(
      fc.property(cases(prices).filter(assessable), (given) => {
        const result = run(given);
        checkIdentities(result, given);
        expect(figures(run(given, -1n), 1)).toEqual(figures(result, -1));
      }),
      { numRuns: 500 },
    );
  });
});

// A second model, written from the design alone with ExactMoney: each levy's exact values, each
// rounding for each group and the spread a step at a time.
function model({ rule, lines, scale, rates }: Case) {
  const code = rule.currency;
  const unit = exact(money('1', code));
  const zero = unit.multiply(0);
  const add = (values: ExactMoney[]) => sumExact(values.length === 0 ? [zero] : values, code);
  // to a whole number of steps
  const toStep = (value: ExactMoney, rounding: LevyRule['payable'] & object, mode?: Mode) => {
    const step = fromMinor(
      BigInt(rounding.increment ?? 1),
      code,
      rounding.scale ?? exponent[code as 'EUR'],
    );
    const count = value
      .divide(exact(step).ratioOf(unit))
      .round(mode ?? rounding.mode ?? 'halfExpand', 0);
    return exact(step).multiply(count.minor);
  };
  const rounded = new Map<string, ExactMoney>();
  /** `cells` in the order of ties, rounded to sum to `goal`. */
  const spread = (
    cells: { key: string; value: ExactMoney }[],
    goal: ExactMoney,
    rounding: LevyRule['rounding'],
  ) => {
    const step = exact(fromMinor(BigInt(rounding.increment!), code, rounding.scale!));
    const amounts = cells.map(({ value }) => toStep(value, rounding, 'halfExpand'));
    const taken = new Set<number>();
    let missing = goal.subtract(add(amounts));
    while (!missing.isZero()) {
      const sign = missing.isNegative() ? -1 : 1;
      const error = (i: number) => cells[i]!.value.subtract(amounts[i]!).multiply(sign);
      let best: number | undefined;
      cells.forEach((_, i) => {
        if (!taken.has(i) && (best === undefined || error(i).greaterThan(error(best)))) {
          best = i;
        }
      });
      // never a cell that was exact
      expect(error(best!).greaterThan(zero)).toBe(true);
      taken.add(best!);
      amounts[best!] = amounts[best!]!.add(step.multiply(sign));
      missing = missing.subtract(step.multiply(sign));
    }
    cells.forEach(({ key }, i) => rounded.set(key, amounts[i]!));
  };
  // a number is held as an amount of the rule's currency, whatever it is a number of
  const number = (amount: Money) =>
    unit.multiply(exact(amount).ratioOf(exact(money('1', amount.currency))));
  const into = (value: ExactMoney, from: string, to: string) =>
    from === to ? value : value.multiply(rates![from === 'USD' ? 0 : 1]);
  const given = lines.map((sold, index) => {
    const raw = new Map(
      rule.amounts!.map((name, at) => {
        const usd = sold.foreign?.[at];
        const amount = usd
          ? fromMinor(sold.amounts[at]!, 'USD', 2)
          : fromMinor(sold.amounts[at]!, code, scale);
        return [name, { currency: amount.currency, value: number(amount) }];
      }),
    );
    return {
      index,
      consignment: sold.consignment,
      named: rule.levies.filter(({ id }) => sold.named.includes(id)),
      raw,
      amounts: new Map(
        [...raw].map(([name, { currency: from, value }]) => [
          name,
          from === code ? value : toStep(into(value, from, code), rule.rounding),
        ]),
      ),
    };
  });
  type Sold = (typeof given)[number];
  type Levy = LevyRule['levies'][number];
  const holds = (sold: Sold, condition: NonNullable<Levy['when']>[number]) => {
    const { on, of, is, amount } = condition;
    const scope = given.filter((other) =>
      on === 'document'
        ? true
        : on === 'line'
          ? other === sold
          : other.consignment === sold.consignment,
    );
    const size = add(
      scope.flatMap((other) =>
        of.map((name) => {
          const own = other.raw.get(name);
          return own
            ? into(own.value, own.currency, amount.currency)
            : into(rounded.get(`${other.index} ${name}`) ?? zero, code, amount.currency);
        }),
      ),
    ).abs();
    const threshold = number(money(amount.amount, amount.currency, { scale: 6 }));
    return {
      atLeast: size.greaterThanOrEqual(threshold),
      over: size.greaterThan(threshold),
      upTo: size.lessThanOrEqual(threshold),
      below: size.lessThan(threshold),
    }[is];
  };
  /** The magnitude of `value` within the levy's bounds. */
  const clamped = (value: ExactMoney, { min, max }: Levy) => {
    let size = value.abs();
    for (const [bound, outside] of [
      [min, -1],
      [max, 1],
    ] as const) {
      if (bound && size.compare(number(money(bound.amount, code, { scale }))) === outside) {
        size = number(money(bound.amount, code, { scale }));
      }
    }
    return value.isNegative() ? size.negate() : size;
  };
  const exacts = new Map<string, ExactMoney>();
  const nets: ExactMoney[] = [];
  if (rule.prices === 'exclusive') {
    const figure = (sold: Sold, levy: Levy) => {
      const key = `${sold.index} ${levy.id}`;
      const on = add(
        levy.base!.map(
          (name) => sold.amounts.get(name) ?? rounded.get(`${sold.index} ${name}`) ?? zero,
        ),
      );
      const met = (levy.when ?? []).map((condition) => holds(sold, condition)).every(Boolean);
      let value = met ? on.percentage((levy.rate as { percent: string }).percent) : zero;
      const per = (levy.min ?? levy.max)?.per;
      if (per === 'line' && !value.isZero()) {
        value = clamped(value, levy);
      }
      exacts.set(key, value);
      const covered = per === 'document' ? '' : sold.consignment;
      return { key, value, met, group: per && per !== 'line' ? covered : undefined };
    };
    const naming = (levy: LevyRule['levies'][number]) =>
      given.filter(({ named }) => named.includes(levy));
    const own = (levy: LevyRule['levies'][number]) => levy.rounding ?? rule.rounding;
    for (const levy of rule.levies.filter((each) => own(each).level !== 'document')) {
      const cells = naming(levy).map((sold) => figure(sold, levy));
      const per = (levy.min ?? levy.max)?.per;
      let groups = own(levy).level === 'line' ? cells.map((each) => [each]) : [cells];
      if (per && per !== 'line') {
        groups = [...new Set(cells.map(({ group }) => group))].map((name) =>
          cells.filter(({ group }) => group === name),
        );
        for (const members of groups) {
          const met = members.filter((each) => each.met);
          const sum = add(met.map(({ value }) => value));
          if (met.some(({ value }) => value.multiply(sum.isNegative() ? -1 : 1).isNegative())) {
            throw new RangeError('both signs in a group');
          }
          if (!sum.isZero()) {
            const share = clamped(sum, levy).ratioOf(sum);
            for (const each of met) {
              each.value = each.value.multiply(share);
              exacts.set(each.key, each.value);
            }
          }
        }
      }
      for (const group of groups) {
        spread(group, toStep(add(group.map(({ value }) => value)), own(levy)), own(levy));
      }
    }
    const together = given.flatMap((sold) =>
      sold.named.filter((each) => own(each).level === 'document').map((levy) => ({ sold, levy })),
    );
    if (together.length > 0) {
      const cells = together.map(({ sold, levy }) => figure(sold, levy));
      const rounding = own(together[0]!.levy);
      spread(cells, toStep(add(cells.map(({ value }) => value)), rounding), rounding);
    }
    nets.push(...given.map(({ amounts }) => add([...amounts.values()])));
  } else {
    // each levy of a sold as a multiple of its net, which is the rule at a net of 1
    const multiples = given.map(({ named }) => {
      const at = new Map([['price', unit]]);
      for (const { id, rate, base } of named) {
        at.set(
          id,
          add(base!.map((name) => at.get(name) ?? zero)).percentage(
            (rate as { percent: string }).percent,
          ),
        );
      }
      return named.map(({ id }) => at.get(id)!);
    });
    const groups = new Map<string, (typeof given)[number][]>();
    for (const sold of given) {
      const set = sold.named.map(({ id }) => id).join();
      const key = rule.rounding.level === 'line' ? String(sold.index) : set;
      groups.set(key, [...(groups.get(key) ?? []), sold]);
    }
    for (const group of groups.values()) {
      const exactNets = group.map((sold) =>
        sold.amounts.get('price')!.divide(add([unit, ...multiples[sold.index]!]).ratioOf(unit)),
      );
      const gross = add(group.map((sold) => sold.amounts.get('price')!));
      const cells = group.flatMap((sold, i) =>
        sold.named.map(({ id }, at) => {
          const value = exactNets[i]!.multiply(multiples[sold.index]![at]!.ratioOf(unit));
          exacts.set(`${sold.index} ${id}`, value);
          return { key: `${sold.index} ${id}`, value };
        }),
      );
      if (cells.length > 0) {
        spread(cells, gross.subtract(toStep(add(exactNets), rule.rounding)), rule.rounding);
      }
      group.forEach((sold, i) => {
        const tax = add(sold.named.map(({ id }) => rounded.get(`${sold.index} ${id}`)!));
        const net = sold.amounts.get('price')!.subtract(tax);
        nets[sold.index] = net;
        // the exact net less the net
        exacts.set(`${sold.index} net`, exactNets[i]!.subtract(net));
      });
    }
  }
  const written = given.map(({ index, named }) => ({
    net: String(nets[index]),
    netResidual: String(exacts.get(`${index} net`) ?? zero),
    cells: named.map(({ id }) => [
      id,
      String(rounded.get(`${index} ${id}`)),
      String(exacts.get(`${index} ${id}`)),
    ]),
  }));
  const gross = add([...nets, ...rounded.values()]);
  const payable = rule.payable === undefined ? gross : toStep(gross, rule.payable);
  return { lines: written, gross: String(gross), payable: String(payable) };
}

/** A result in the model's terms: amounts as exact values, so scales don't show. */
function asModel(result: Assessment) {
  const x = (amount: Money) => String(exact(amount));
  return {
    lines: result.lines.map((written) => ({
      net: x(written.net),
      netResidual: String(written.netResidual),
      cells: written.levies.map((cell) => [cell.id, x(cell.amount), String(cell.exact)]),
    })),
    gross: x(result.gross),
    payable: x(result.payable),
  };
}

describe.each(['exclusive', 'inclusive'] as const)('every level with %s prices', (prices) => {
  it('agrees with a model of its own: mixed signs, ties, zeros and unnecessary', () => {
    fc.assert(
      fc.property(cases(prices, MODES).filter(assessable), (given) => {
        expect(outcome(() => asModel(run(given)))).toEqual(outcome(() => model(given)));
      }),
      { numRuns: 1000 },
    );
  });
});

describe('any rule with conditions, bounds and another currency', () => {
  it('keeps the identities, mirrors a negated document and stays within its bounds', () => {
    fc.assert(
      fc.property(decorated().filter(assessable), (given) => {
        const result = run(given);
        checkIdentities(result, given);
        expect(figures(run(given, -1n), 1)).toEqual(figures(result, -1));
        for (const cell of result.lines.flatMap(({ levies }) => levies)) {
          const { min, max } = given.rule.levies.find(({ id }) => id === cell.id)!;
          const met = cell.decided.when?.every((each) => each.met) ?? true;
          if (!met) {
            expect([cell.amount.isZero(), cell.exact.isZero(), cell.decided.bound]).toEqual([
              true,
              true,
              undefined,
            ]);
          }
          // no rounding or spread crosses the bound of a line
          const size = cell.amount.abs();
          if (min?.per === 'line' && !cell.exact.isZero()) {
            expect(size.lessThan(money(min.amount, size.currency, { scale: given.scale }))).toBe(
              false,
            );
          }
          if (max?.per === 'line') {
            expect(size.greaterThan(money(max.amount, size.currency, { scale: given.scale }))).toBe(
              false,
            );
          }
        }
      }),
      { numRuns: 1500 },
    );
  });

  it('agrees with a model of its own, unnecessary too', () => {
    fc.assert(
      fc.property(decorated(MODES).filter(assessable), (given) => {
        expect(outcome(() => asModel(run(given)))).toEqual(outcome(() => model(given)));
      }),
      { numRuns: 2000 },
    );
  });

  it('refuses a group of both signs as the model does', () => {
    fc.assert(
      fc.property(decorated(), (given) => {
        expect(outcome(() => run(given)) === 'RangeError').toBe(
          outcome(() => model(given)) === 'RangeError',
        );
      }),
      { numRuns: 1000 },
    );
  });
});

const cents = fc
  .oneof(fc.integer({ min: -300, max: 300 }), fc.constantFrom(-100, -99, 0, 99, 100, 101, 200))
  .map((value) => fromMinor(value, 'EUR'));

const on = (scope: 'line' | 'consignment' | 'document', is: Condition['is'], amount: string) => ({
  on: scope,
  of: ['price'],
  is,
  amount: { amount, currency: 'EUR' },
});

const conditional = (...levies: [string, Condition[]][]) => ({
  currency: 'EUR',
  prices: 'exclusive' as const,
  levies: levies.map(([id, when]) => ({ id, rate: { percent: '10' }, when })),
  rounding: line,
});

const metOf = (result: Assessment) =>
  result.lines.map(({ levies }) => levies.map((cell) => cell.decided.when!.every((w) => w.met)));

describe('conditions', () => {
  it('split every value between a band and what lies below and above it, exactly once', () => {
    const limits = fc.tuple(fc.integer({ min: 0, max: 200 }), fc.integer({ min: 0, max: 100 }));
    fc.assert(
      fc.property(cents, limits, fc.constantFrom(...SCOPES), (price, [low, more], scope) => {
        const a = fromMinor(low, 'EUR').toJSON().amount;
        const b = fromMinor(low + more, 'EUR').toJSON().amount;
        const rule = conditional(
          ['under', [on(scope, 'upTo', a)]],
          ['band', [on(scope, 'over', a), on(scope, 'upTo', b)]],
          ['above', [on(scope, 'over', b)]],
        );
        const result = assess(rule, {
          lines: [
            { id: '1', amounts: { price }, levies: ['under', 'band', 'above'], consignment: 'p' },
          ],
        });
        expect(metOf(result)[0]!.filter(Boolean)).toHaveLength(1);
      }),
      { numRuns: 1000 },
    );
  });

  it('of a consignment don’t change when its lines are split', () => {
    const lines = fc.array(fc.record({ price: cents, part: cents }), {
      minLength: 1,
      maxLength: 4,
    });
    fc.assert(
      fc.property(
        lines,
        fc.constantFrom(...LEVY_TESTS),
        fc.integer({ min: 0, max: 400 }),
        (sold, is, at) => {
          const rule = conditional([
            'v',
            [on('consignment', is, fromMinor(at, 'EUR').toJSON().amount)],
          ]);
          const of = (prices: Money[]) =>
            assess(rule, {
              lines: prices.map((price, index) => ({
                id: String(index),
                amounts: { price },
                levies: ['v'],
                consignment: 'p',
              })),
            }).lines.map(({ levies }) => String(levies[0]!.decided.when![0]!.compared));
          const whole = of(sold.map(({ price }) => price));
          const parts = of(sold.flatMap(({ price, part }) => [price.subtract(part), part]));
          expect(parts[0]).toBe(whole[0]);
        },
      ),
      { numRuns: 1000 },
    );
  });
});

/** The rule with every levy taking `level` from the rule. */
const atLevel = (given: Case, level: Level, levies = given.rule.levies): Case => ({
  ...given,
  rule: {
    ...given.rule,
    levies: levies.map(({ rounding: _, ...levy }) => levy),
    rounding: { ...given.rule.rounding, level },
  },
});

// Timed, because nothing in a result shows the size of what was added on the way. The limit is the
// time of the same lines rounded one by one, so it holds on a slow machine too.
describe.each(['rate', 'document'] as const)('a bound per line, rounded per %s', (level) => {
  it('costs about what it costs rounded per line, however irregular the amounts', () => {
    // no two alike, and few factors shared
    const lines = Array.from({ length: 16_000 }, (_, at) => ({
      id: String(at),
      amounts: { price: fromMinor(BigInt(((at * 2654435761) % 4294967291) + 1000003), 'EUR', 2) },
      levies: ['fee'],
    }));
    const timed = (rounding: Level) => {
      const rule: LevyRule = {
        currency: 'EUR',
        prices: 'exclusive',
        levies: [{ id: 'fee', rate: { percent: '7.7' }, max: { amount: '0.05', per: 'line' } }],
        rounding: { level: rounding },
      };
      const start = performance.now();
      const result = assess(rule, { lines });
      const time = performance.now() - start;
      expect(result.totals[0]!.amount.toString()).toBe('800.00 EUR');
      return time;
    };
    timed('line');
    // the quicker of two each, so that a pause in one run doesn't decide
    const quicker = (rounding: Level) => Math.min(timed(rounding), timed(rounding));
    const perLine = quicker('line');
    // about twice that here; with a denominator for each line, over ten times
    expect(quicker(level)).toBeLessThan(6 * perLine + 250);
  }, 60_000);
});

describe('the levels', () => {
  const same = (first: Case, second: Case) => {
    expect(figures(run(first), 1)).toEqual(figures(run(second), 1));
  };

  it('are the same at rate and document for one levy, and at line and rate for one line', () => {
    fc.assert(
      fc.property(cases('exclusive').filter(assessable), (given) => {
        const [first] = given.rule.levies;
        fc.pre(first !== undefined);
        const alone = {
          ...given,
          lines: given.lines.map(({ amounts, named }) => ({
            amounts,
            named: named.filter((id) => id === first.id),
          })),
        };
        const levies = [{ ...first, base: ['price'] }];
        same(atLevel(alone, 'rate', levies), atLevel(alone, 'document', levies));
        const single = { ...given, lines: given.lines.slice(0, 1) };
        const flat = given.rule.levies.map((levy) => ({ ...levy, base: ['price'] }));
        same(atLevel(single, 'line', flat), atLevel(single, 'rate', flat));
      }),
      { numRuns: 500 },
    );
  });

  it('are the same at rate and document for inclusive prices', () => {
    fc.assert(
      fc.property(cases('inclusive').filter(assessable), (given) => {
        // document refuses a base naming a levy
        const flat = given.rule.levies.map((levy) => ({ ...levy, base: ['price'] }));
        const cased = atLevel(given, 'rate', flat);
        fc.pre(assessable(cased));
        same(cased, atLevel(given, 'document', flat));
      }),
      { numRuns: 300 },
    );
  });
});

const onPrice = (id: string, rate: string) => ({ id, rate: { percent: rate }, base: ['price'] });
const linesOf = (prices: string[], levies: string[]) => ({
  lines: prices.map((price, at) => ({
    id: String(at + 1),
    amounts: { price: eur(price) },
    levies,
  })),
});
const cellsOf = (result: Assessment) =>
  result.lines.map((written) => written.levies.map((cell) => String(cell.amount.toDecimal())));

describe('the spread', () => {
  const rule = (level: Level, prices: LevyRule['prices'] = 'exclusive'): LevyRule => ({
    currency: 'EUR',
    prices,
    levies: [onPrice('vat', '19')],
    rounding: { level },
  });

  it('never gives a step to a cell that was exact, a line of zero included', () => {
    const result = assess(rule('rate'), linesOf(['0', '1.07', '1.00', '1.07', '1.07'], ['vat']));
    expect(cellsOf(result)).toEqual([['0.00'], ['0.21'], ['0.19'], ['0.20'], ['0.20']]);
  });

  it('can leave one levy’s total more than a step from exact with inclusive prices', () => {
    const result = assess(
      { ...rule('rate', 'inclusive'), levies: [onPrice('a', '10.1'), onPrice('b', '10')] },
      linesOf(['0.07', '0.07', '0.07', '0.07'], ['a', 'b']),
    );
    const [first] = result.totals;
    expect(String(first!.amount)).toBe('0.04 EUR');
    // exact is a little over 0.02, so the total is more than a cent above it
    expect(first!.exact.lessThan(eur('0.03'))).toBe(true);
  });

  it('keeps sets apart whose ids joined would be the same', () => {
    const odd: LevyRule = {
      ...rule('rate', 'inclusive'),
      levies: [onPrice('a', '10'), onPrice('b', '10'), onPrice('a,b', '10')],
    };
    const result = assess(odd, {
      lines: [
        { id: '1', amounts: { price: eur('6.60') }, levies: ['a', 'b'] },
        { id: '2', amounts: { price: eur('6.60') }, levies: ['a,b'] },
      ],
    });
    expect(result.lines.map((written) => String(written.net))).toEqual(['5.50 EUR', '6.00 EUR']);
  });
});

describe('rounding and payable', () => {
  it('give the other scales the rule asks for, and no other', () => {
    const result = assess(
      {
        currency: 'EUR',
        prices: 'exclusive',
        levies: [{ ...onPrice('duty', '12'), rounding: { level: 'line', scale: 0 } }],
        rounding: { level: 'line', scale: 4 },
        payable: {},
      },
      linesOf(['99.99'], ['duty']),
    );
    expect(String(result.totals[0]!.amount)).toBe('12.0000 EUR');
    expect([result.gross, result.adjustment, result.payable].map(String)).toEqual([
      '111.9900 EUR',
      '0.0000 EUR',
      '111.9900 EUR',
    ]);
  });

  it('writes a copy of a levy’s rounding and of payable, without defaults', () => {
    const written = {
      ...good(),
      levies: [{ ...onPrice('a', '1'), rounding: { level: 'rate' as const, scale: undefined } }],
      payable: { increment: 5, scale: undefined },
    };
    const rule = levyRule(written);
    expect(rule.levies[0]!.rounding).toStrictEqual({ level: 'rate' });
    expect(rule.payable).toStrictEqual({ increment: 5 });
    for (const part of objects(rule)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(rule.levies[0]!.rounding).not.toBe(written.levies[0]!.rounding);
    expect(rule.payable).not.toBe(written.payable);
  });

  it('checks amounts against the rule’s step, not against a levy’s coarser one', () => {
    const rule = {
      ...good(),
      levies: [{ ...onPrice('a', '1'), rounding: { level: 'line' as const, increment: 10 } }],
    };
    expect(String(assess(rule, linesOf(['0.01'], ['a'])).gross)).toBe('0.01 EUR');
    const five = { ...rule, rounding: { level: 'line' as const, increment: 5 } };
    expect(String(assess(five, linesOf(['0.05'], ['a'])).gross)).toBe('0.05 EUR');
    expect(() => assess(five, linesOf(['0.01'], ['a']))).toThrow(RangeError);
  });

  it('checks every divisor before it rounds anything', () => {
    const rule: LevyRule = {
      currency: 'EUR',
      prices: 'inclusive',
      levies: [onPrice('a', '10'), onPrice('all', '-100')],
      rounding: { level: 'line', mode: 'unnecessary' },
    };
    const given = {
      lines: [
        { id: '1', amounts: { price: eur('0.01') }, levies: ['a'] },
        { id: '2', amounts: { price: eur('1') }, levies: ['all'] },
      ],
    };
    expect(() => assess(rule, given)).toThrow(/Line "2"/);
  });

  it('throws RoundingError for a payable off its step under unnecessary, for either sign', () => {
    const rule = { ...good(), payable: { increment: 5, mode: 'unnecessary' as const } };
    for (const price of ['0.01', '-0.01']) {
      expect(outcome(() => assess(rule, linesOf([price], [])))).toBe('RoundingError');
    }
  });
});

// --- reading ------------------------------------------------------------------------------------

const good = () => ({
  id: 'r',
  currency: 'EUR',
  prices: 'exclusive' as const,
  amounts: ['price'],
  levies: [
    { id: 'a', rate: { percent: '5' } },
    { id: 'b', rate: { percent: '10' }, base: ['price', 'a'] },
  ],
  rounding: { level: 'line' as const, scale: 2, increment: 1, mode: 'halfEven' as const },
});
const sale = () => ({
  lines: [{ id: '1', amounts: { price: eur('19.99') }, levies: ['a', 'b'] }],
});

/** Every object reachable from `value`, by any own property. */
function objects(value: unknown, seen = new Set<object>()): Set<object> {
  if (typeof value === 'object' && value !== null && !seen.has(value)) {
    seen.add(value);
    for (const key of Reflect.ownKeys(value)) {
      objects((value as Record<PropertyKey, unknown>)[key], seen);
    }
  }
  return seen;
}

/** `value`, each object in it counting what is read from it. */
function counted<T>(value: T, reads: Map<string, number>, path = ''): T {
  if (typeof value !== 'object' || value === null || Object.getPrototypeOf(value) === null) {
    return value;
  }
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  return new Proxy(value, {
    get(target, key) {
      const at = `${path}.${String(key)}`;
      reads.set(at, (reads.get(at) ?? 0) + 1);
      return counted(Reflect.get(target, key) as unknown, reads, at);
    },
  }) as T;
}

describe('a rule', () => {
  it('is a copy, frozen at every depth, that reads back from JSON as an equal rule', () => {
    const given = good();
    const rule = levyRule(given);
    expect(rule).toEqual(given);
    expect(JSON.parse(JSON.stringify(rule))).toEqual(rule);
    expect(levyRule(JSON.parse(JSON.stringify(rule)))).toEqual(rule);
    for (const part of objects(rule)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    const shared = objects(given);
    expect([...objects(rule)].filter((part) => shared.has(part))).toEqual([]);
    expect(Object.isFrozen(given.levies)).toBe(false);
  });

  it('holds what was written and nothing else: no defaults, no undefined', () => {
    const rule = levyRule({
      id: undefined,
      currency: 'EUR',
      prices: 'exclusive',
      amounts: undefined,
      levies: [{ id: 'a', rate: { percent: '1' }, base: undefined }],
      rounding: { level: 'line', scale: undefined },
      payable: undefined,
    });
    expect(Object.keys(rule)).toEqual(['currency', 'prices', 'levies', 'rounding']);
    expect(Object.keys(rule.levies[0]!)).toEqual(['id', 'rate']);
    expect(rule.rounding).toStrictEqual({ level: 'line' });
  });

  it('refuses an unknown field it only inherits, but not one of Object.prototype', () => {
    const inherited = Object.assign(Object.create({ per: [] }) as object, good().levies[0]);
    expect(() => levyRule({ ...good(), levies: [inherited] })).toThrow(/Unknown field "per"/);
    const polluted = Object.prototype as Record<string, unknown>;
    polluted['extra'] = 1;
    try {
      expect(levyRule(good()).id).toBe('r');
      expect(assess(good(), sale()).gross.toString()).toBe('23.09 EUR');
    } finally {
      delete polluted['extra'];
    }
  });

  it('reads each value of the caller’s once, and so does assess', () => {
    const reads = new Map<string, number>();
    assess(counted(good(), reads), counted(sale(), reads));
    expect(reads.size).toBeGreaterThan(20);
    expect([...reads].filter(([, times]) => times > 1)).toEqual([]);
  });

  it('reads each value once with conditions, bounds and rates too', () => {
    const limit = { amount: '1', currency: 'USD', per: 'line' as const };
    const reads = new Map<string, number>();
    assess(
      counted(
        {
          ...good(),
          levies: [
            {
              id: 'a',
              rate: { percent: '5' },
              when: [
                {
                  on: 'consignment' as const,
                  of: ['price'],
                  is: 'over' as const,
                  amount: { amount: '1', currency: 'GBP' },
                },
              ],
              min: limit,
              max: { ...limit, amount: '2' },
            },
          ],
          payable: { increment: 5 },
        },
        reads,
      ),
      counted(
        {
          lines: [
            {
              id: '1',
              amounts: { price: money('19.99', 'USD') },
              levies: ['a'],
              consignment: 'p',
            },
          ],
          // plain objects, so that their reads are counted
          rates: [
            { from: 'USD', to: 'EUR', ratio: { num: 9n, den: 10n } },
            { from: 'USD', to: 'GBP', ratio: { num: 4n, den: 5n } },
            { from: 'EUR', to: 'GBP', ratio: { num: 6n, den: 7n } },
          ] as unknown as Rate[],
        },
        reads,
      ),
    );
    expect([...reads.keys()].filter((key) => key.endsWith('.from'))).toHaveLength(3);
    expect([...reads].filter(([, times]) => times > 1)).toEqual([]);
  });

  it('keeps the first answer of a value that changes, a levy’s when and a rate’s codes', () => {
    /** An object whose `key` answers `value` once and `later` from then on. */
    const fickle = <T extends object>(rest: T, key: string, value: unknown, later: unknown) => {
      let asked = 0;
      return Object.defineProperty(rest, key, {
        enumerable: true,
        get: () => (asked++ === 0 ? value : later),
      });
    };
    const over = (code: string) => ({
      on: 'line' as const,
      of: ['price'],
      is: 'over' as const,
      amount: { amount: '1', currency: code },
    });
    const levy = fickle({ id: 'a', rate: { percent: '5' } }, 'when', [over('GBP'), over('USD')], 1);
    const toFirst = fickle({ from: 'EUR', ratio: { num: 1n, den: 1n } }, 'to', 'GBP', 'ZZZ');
    const toSecond = fickle({ from: 'EUR', ratio: { num: 1n, den: 1n } }, 'to', 'USD', 'AAA');
    const result = assess(
      { currency: 'EUR', prices: 'exclusive', levies: [levy], rounding: { level: 'line' } },
      {
        lines: [{ id: '1', amounts: { price: eur('2') }, levies: ['a'] }],
        rates: [toSecond, toFirst] as unknown as Rate[],
      },
    );
    expect(result.conversions.map((entry) => entry.rate)).toEqual([toFirst, toSecond]);
    expect(result.conversions[0]!.rate).toBe(toFirst);
  });

  it('is checked again by assess, so a hand-built one is used as a copy or refused', () => {
    const rule = { ...good(), rounding: { level: 'line' as const, mode: 'ceil' as Mode } };
    expect(() => assess(rule, sale())).toThrow(/would not mirror.*use 'expand'/);
    expect(() => assess({ ...good(), other: 1 } as LevyRule, sale())).toThrow(TypeError);
    expect(() => assess(undefined as never, sale())).toThrow(TypeError);
  });

  it('allows what it only inherits from another realm’s Object.prototype', () => {
    const rule = runInNewContext(
      `Object.prototype.extra = 1; (${JSON.stringify(good())})`,
    ) as LevyRule;
    expect(levyRule(rule).id).toBe('r');
  });

  it('keeps a scale of -0 as 0', () => {
    const rule = levyRule({ ...good(), rounding: { level: 'line', scale: -0 } });
    expect(Object.is(rule.rounding.scale, 0)).toBe(true);
  });

  it('refuses a percent with 100,000 slashes without running out of stack', () => {
    const rule = { ...good(), levies: [{ id: 'a', rate: { percent: '1/'.repeat(100_000) } }] };
    expect(() => levyRule(rule)).toThrow(RangeError);
  });
});

describe('a document', () => {
  const rule = levyRule(good());
  const lineWith = (amounts: unknown) => ({
    lines: [{ id: '1', amounts: amounts as Record<string, Money>, levies: [] }],
  });

  it('takes Money, and a plain object of it (TypeError)', () => {
    class Amounts {
      price = eur('1');
    }
    for (const amounts of [
      { price: '1.00' },
      { price: null },
      { price: { minor: 100, currency: 'EUR', scale: 2 } },
      new Map([['price', eur('1')]]),
      new Amounts(),
      [eur('1')],
      null,
    ]) {
      expect(() => assess(rule, lineWith(amounts))).toThrow(TypeError);
    }
    const bare = Object.assign(Object.create(null) as object, { price: eur('1') });
    expect(assess(rule, lineWith(bare)).gross.toString()).toBe('1.00 EUR');
  });

  it('refuses a Money that JavaScript has broken, and a hole in a list', () => {
    for (const harm of [{ minor: 1.5 }, { minor: '100' }, { scale: -1 }, { scale: 1.5 }]) {
      const broken = Object.assign(eur('1'), harm);
      expect(['RangeError', 'TypeError']).toContain(
        outcome(() => assess(rule, lineWith({ price: broken }))),
      );
    }
    // eslint-disable-next-line no-sparse-arrays
    expect(() => assess(rule, { lines: [,] as never })).toThrow(TypeError);
  });

  it('takes an unknown amount that is undefined as absent', () => {
    const result = assess(rule, lineWith({ price: eur('1'), freight: undefined }));
    expect(result.gross.toString()).toBe('1.00 EUR');
  });

  it('doesn’t take a missing amount from an inherited property', () => {
    const polluted = Object.prototype as Record<string, unknown>;
    polluted['price'] = eur('1');
    try {
      expect(() => assess(rule, lineWith({}))).toThrow(/lacks the amount/);
    } finally {
      delete polluted['price'];
    }
  });

  it('keeps names such as __proto__ as names, and touches no prototype', () => {
    const odd = levyRule({
      currency: 'EUR',
      prices: 'exclusive',
      amounts: ['__proto__'],
      levies: [{ id: 'constructor', rate: { percent: '10' }, base: ['__proto__'] }],
      rounding: line,
    });
    const amounts = JSON.parse('{"__proto__": null}') as Record<string, Money>;
    Object.defineProperty(amounts, '__proto__', { value: eur('10'), enumerable: true });
    const result = assess(odd, {
      lines: [{ id: '__proto__', amounts, levies: ['constructor'] }],
    });
    expect(result.gross.toString()).toBe('11.00 EUR');
    expect(result.totals.map(({ id }) => id)).toEqual(['constructor']);
    expect(Object.getPrototypeOf(result.lines[0])).toBe(Object.prototype);
    expect(Object.prototype).not.toHaveProperty('price');
  });
});

describe('a result', () => {
  it('is frozen at every depth, shares nothing with the document and leaves its Money alone', () => {
    const document = sale();
    const rule = good();
    const result = assess(rule, document);
    for (const part of objects(result)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    const given = new Set([...objects(document), ...objects(rule)]);
    expect([...objects(result)].filter((part) => given.has(part))).toEqual([]);
    expect(Object.isFrozen(document.lines[0]!.amounts.price)).toBe(false);
  });

  it('is frozen at every depth with conversions too, all but the rates the caller gave', () => {
    const rates = [exchangeRate('USD', 'EUR', '0.9')];
    const result = assess(
      {
        currency: 'EUR',
        prices: 'exclusive',
        levies: [
          {
            id: 'a',
            rate: { percent: '5' },
            when: [
              { on: 'line', of: ['price'], is: 'over', amount: { amount: '1', currency: 'EUR' } },
            ],
          },
        ],
        rounding: { level: 'line' },
      },
      { lines: [{ id: '1', amounts: { price: money('19.99', 'USD') }, levies: ['a'] }], rates },
    );
    const theirs = objects(rates);
    const ours = [...objects(result)].filter((part) => !theirs.has(part));
    expect(ours).toContain(result.conversions[0]!.what === 'amount' && result.conversions[0]!.from);
    expect(ours).toContain(result.lines[0]!.levies[0]!.decided.when![0]!.compared);
    for (const part of ours) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(result.conversions.map((entry) => entry.rate)).toContain(rates[0]);
    expect(Object.isFrozen(rates[0])).toBe(false);
  });

  it('has totals over several lines frozen too', () => {
    const [first] = sale().lines;
    const result = assess(good(), { lines: [first!, { ...first!, id: '2' }] });
    for (const part of objects(result.totals)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it('has totals over several sets of levies frozen too', () => {
    // different sets give a total several denominators, so it is a new sum that has to be frozen
    const levy = (id: string, rate: string) => ({ id, rate: { percent: rate } });
    const result = assess(
      {
        currency: 'EUR',
        prices: 'inclusive',
        levies: [levy('a', '10'), levy('b', '5')],
        rounding: { level: 'line' },
      },
      {
        lines: [['a'], ['a', 'b']].map((levies, i) => ({
          id: String(i),
          amounts: { price: eur('1.00') },
          levies,
        })),
      },
    );
    for (const part of objects(result.totals)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it('rounds the cells of a spread without an error under unnecessary', () => {
    const levy = (id: string) => ({ id, rate: { percent: '10' }, base: ['price'] });
    const result = assess(
      {
        currency: 'EUR',
        prices: 'inclusive',
        levies: [levy('a'), levy('b')],
        rounding: { level: 'line', mode: 'unnecessary' },
      },
      { lines: [{ id: '1', amounts: { price: eur('0.06') }, levies: ['a', 'b'] }] },
    );
    expect(result.lines[0]!.levies.map((cell) => cell.amount.toString())).toEqual([
      '0.00 EUR',
      '0.01 EUR',
    ]);
  });

  it('has no quantities or picks for percents, and decided on cells but not on totals', () => {
    const result = assess(good(), sale());
    const keys = new Set([...objects(result)].flatMap((part) => Object.keys(part)));
    for (const absent of ['quantities', 'picks']) {
      expect(keys).not.toContain(absent);
    }
    expect(result.lines[0]!.levies.map(({ decided }) => decided)).toEqual([{}, {}]);
    expect(result.totals.flatMap((total) => Object.keys(total))).not.toContain('decided');
    expect(result.conversions).toEqual([]);
  });

  it('has every Money at the rule’s scale, a zero too', () => {
    const rule = { ...good(), rounding: { level: 'line' as const, scale: 4 } };
    const result = assess(rule, {
      lines: [{ id: '1', amounts: { price: eur('0') }, levies: ['a'] }],
    });
    const scales = [...objects(result)].flatMap((part) =>
      'minor' in part ? [(part as Money).scale] : [],
    );
    expect(scales.length).toBeGreaterThan(5);
    expect(new Set(scales)).toEqual(new Set([4]));
  });

  it('throws RoundingError for unnecessary rounding, for either sign', () => {
    const rule = { ...good(), rounding: { level: 'line' as const, mode: 'unnecessary' as const } };
    for (const amount of ['0.01', '-0.01']) {
      const document = { lines: [{ id: '1', amounts: { price: eur(amount) }, levies: ['a'] }] };
      expect(outcome(() => assess(rule, document))).toBe('RoundingError');
    }
  });
});

// --- rate kinds ---------------------------------------------------------------------------------

/** One levy, 'a', on one line of 10.00 with a quantity. */
const rated = (rate: unknown, prices: LevyRule['prices'] = 'exclusive'): LevyRule =>
  ({ currency: 'EUR', prices, levies: [{ id: 'a', rate }], rounding: line }) as LevyRule;
const holding = (quantity: unknown) => ({
  lines: [{ id: '1', amounts: { price: eur('10') }, levies: ['a'], quantity: quantity as never }],
});
const perKg = (amount: string, unit = 'kg'): LevyRate => ({ perUnit: { amount, unit } });
const cellOf = (rate: unknown, quantity: unknown) =>
  assess(rated(rate), holding(quantity)).lines[0]!.levies[0]!;

describe('a quantity', () => {
  it('is a decimal string or a Fixed, shown at its shortest', () => {
    for (const quantity of ['12.50', fixed('12.50'), { value: 1250n, scale: 2 }, '125e-1']) {
      const cell = cellOf(perKg('2'), { kg: quantity });
      expect([cell.amount.toString(), cell.quantities]).toEqual(['25.00 EUR', { kg: '12.5' }]);
    }
    expect(cellOf(perKg('2'), { kg: fixed('-0.00') }).quantities).toEqual({ kg: '0' });
  });

  it('is nothing else', () => {
    const wrong = [
      1,
      1n,
      null,
      true,
      [],
      eur('1'),
      { value: 1.5, scale: 0 },
      { value: '1', scale: 0 },
      { value: 2 ** 53, scale: 0 },
      { value: 1, scale: -1 },
      { value: 1, scale: 1001 },
      { value: 1, scale: 0.5 },
      { value: 1, scale: '1' },
      { value: 1 },
    ];
    for (const quantity of wrong) {
      expect(() => cellOf(perKg('2'), { kg: quantity })).toThrow(TypeError);
      // checked whether or not a levy uses the unit
      expect(() => cellOf(perKg('2'), { kg: '1', l: quantity })).toThrow(TypeError);
    }
    expect(() => cellOf(perKg('2'), { kg: 'x' })).toThrow(RangeError);
  });

  it('is in a plain object, of which own keys count', () => {
    for (const quantity of [null, 'kg', ['1'], new Map([['kg', '1']])]) {
      expect(() => cellOf(perKg('2'), quantity)).toThrow(TypeError);
    }
    expect(() => cellOf(perKg('2'), Object.create({ kg: '1' }))).toThrow(TypeError);
    expect(() => cellOf(perKg('2'), { kg: undefined })).toThrow(/no quantity in "kg"/);
    expect(cellOf(perKg('2'), { kg: '1', l: undefined }).quantities).toEqual({ kg: '1' });
    const bare = Object.assign(Object.create(null) as object, { kg: '1' });
    expect(cellOf(perKg('2'), bare).amount).toEqual(eur('2'));
  });

  it('is read once, as are a Fixed’s value and scale and every field of a rate', () => {
    const reads: string[] = [];
    const watched = <T extends object>(values: T): T => {
      const out = {};
      for (const [name, value] of Object.entries(values)) {
        Object.defineProperty(out, name, {
          enumerable: true,
          get: () => (reads.push(name), value),
        });
      }
      return out as T;
    };
    const rate = watched({
      sum: [
        watched({ percent: '10' }),
        watched({ perUnit: watched({ amount: '2', unit: 'kg', currency: 'EUR' }) }),
      ],
    });
    const quantity = watched({ kg: watched({ value: 3, scale: 0 }) });
    expect(cellOf(rate, quantity).amount).toEqual(eur('7'));
    expect(reads.toSorted()).toEqual(
      [
        'amount',
        'currency',
        'kg',
        'perUnit',
        'percent',
        'scale',
        'sum',
        'unit',
        'value',
      ].toSorted(),
    );
  });

  it('is listed in the order of the rate, on cells and not on totals', () => {
    const rate = {
      greatest: [perKg('1', 'l'), { sum: [perKg('1', 'kg'), perKg('1', 'l'), perKg('1', '20')] }],
    };
    const result = assess(rated(rate), holding({ kg: '1', m: '9', '20': '2', l: '3' }));
    const { quantities, decided } = result.lines[0]!.levies[0]!;
    // JavaScript puts the keys that are array indices first
    expect(Object.keys(quantities!)).toEqual(['20', 'l', 'kg']);
    expect(decided).toEqual({ picks: [1] });
    expect(Object.isFrozen(quantities)).toBe(true);
    expect(Object.isFrozen(decided.picks)).toBe(true);
    expect(Object.keys(result.totals[0]!)).not.toContain('quantities');
  });
});

describe('a rate', () => {
  const nested = {
    sum: [{ greatest: [{ least: [{ percent: '1' }, perKg('2')] }] }, perKg('3', ' kg')],
  };

  it('is copied as written, frozen at every depth', () => {
    const written = structuredClone(nested);
    const copy = levyRule(rated(written)).levies[0]!.rate;
    expect(copy).toEqual(nested);
    for (const part of objects(copy)) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    written.sum.push({ percent: '9' } as never);
    expect(copy).toEqual(nested);
    expect(levyRule(rated({ perUnit: { amount: '1', unit: 'kg', currency: undefined } }))).toEqual(
      rated(perKg('1')),
    );
  });

  it('is refused however deep it goes, a cycle too', () => {
    let deep: unknown = { percent: '1' };
    for (let at = 0; at < 100_000; at += 1) {
      deep = { sum: [deep] };
    }
    const cycle: { sum: unknown[] } = { sum: [] };
    cycle.sum.push(cycle);
    for (const rate of [deep, cycle]) {
      expect(() => levyRule(rated(rate))).toThrow(RangeError);
    }
  });

  it('names what is wrong with a document', () => {
    expect(() => cellOf(perKg('1', 'l'), { kg: '1' })).toThrow(
      'line "1" has no quantity in "l", which levy "a" needs',
    );
    expect(() => cellOf(perKg('1'), { kg: '-1' })).toThrow(/Line "1".*"kg".*"a".*opposite signs/);
    expect(() => cellOf({ least: [{ percent: '1' }, perKg('-1')] }, { kg: '1' })).toThrow(
      /Line "1": levy "a" has a least of amounts of both signs/,
    );
  });

  it('converts a specific amount with the caller’s rate, listed as it is', () => {
    const rate = exchangeRate('USD', 'EUR', '0.92');
    const result = assess(rated({ perUnit: { amount: '0.005', unit: 'kg', currency: 'USD' } }), {
      ...holding({ kg: '3' }),
      rates: [rate],
    });
    expect(result.lines[0]!.levies[0]!.exact.toString()).toBe('69/5000 EUR');
    expect(result.conversions).toEqual([{ what: 'perUnit', levy: 'a', rate }]);
    expect(result.conversions[0]!.rate).toBe(rate);
    expect(Object.isFrozen(result.conversions[0])).toBe(true);
  });
});

describe('rates that name more than one unit, and inclusive chains over them', () => {
  const two: LevyRate = {
    sum: [{ perUnit: { amount: '1', unit: 'kg' } }, { perUnit: { amount: '0', unit: 'l' } }],
  };
  const charge = (quantity: Record<string, string>) =>
    assess(
      {
        currency: 'EUR',
        prices: 'exclusive',
        levies: [{ id: 'a', rate: two }],
        rounding: { level: 'line' },
      },
      { lines: [{ id: '1', amounts: { price: eur('10') }, levies: ['a'], quantity }] },
    );

  it('asks for every unit, not only the first', () => {
    expect(() => charge({ kg: '1' })).toThrow(RangeError);
  });

  it('says what a quantity has to be', () => {
    for (const kg of [1, null, true, [], {}, eur('1')]) {
      expect(() => charge({ kg: kg as string, l: '0' })).toThrow(TypeError);
      expect(() => charge({ kg: kg as string, l: '0' })).toThrow(
        'must be a decimal string or a Fixed',
      );
    }
  });

  it('checks the sign of every unit, not only the first', () => {
    expect(() => charge({ kg: '1', l: '-1' })).toThrow(RangeError);
  });

  it('carries a specific levy through two later bases', () => {
    const result = assess(
      {
        currency: 'EUR',
        prices: 'inclusive',
        levies: [
          { id: 'a', rate: { perUnit: { amount: '10', unit: 'kg' } } },
          { id: 'b', rate: { percent: '10' }, base: ['price', 'a'] },
          { id: 'c', rate: { percent: '10' }, base: ['price', 'b'] },
        ],
        rounding: { level: 'line' },
      },
      {
        lines: [
          {
            id: '1',
            amounts: { price: eur('100') },
            levies: ['a', 'b', 'c'],
            quantity: { kg: '1' },
          },
        ],
      },
    );
    expect(result.net).toEqual(eur('73.47'));
    expect(result.totals.map(({ amount }) => amount)).toEqual([
      eur('10'),
      eur('8.35'),
      eur('8.18'),
    ]);
  });
});

// --- random rates -------------------------------------------------------------------------------

const specific = fc
  .record({
    amount: fc.integer({ min: -5000, max: 5000 }).map((n) => String(n / 1000)),
    unit: fc.constantFrom('kg', 'l'),
  })
  .map((perUnit): LevyRate => ({ perUnit }));
const share = percent.map((value): LevyRate => ({ percent: value }));
const anyRate = (prices: LevyRule['prices']) =>
  fc.letrec<{ rate: LevyRate }>((tie) => {
    const parts = fc.array(tie('rate'), { minLength: 1, maxLength: 3 });
    const lists = [
      parts.map((sum): LevyRate => ({ sum })),
      parts.map((greatest): LevyRate => ({ greatest })),
      parts.map((least): LevyRate => ({ least })),
    ];
    return {
      rate: fc.oneof(
        { maxDepth: 3, depthSize: 'small' },
        share,
        specific,
        ...(prices === 'inclusive' ? lists.slice(0, 1) : lists),
      ),
    };
  }).rate;

const amounted = fc.record({
  price: units,
  kg: fc.integer({ min: 0, max: 10 ** 6 }),
  l: fc.integer({ min: 0, max: 10 ** 4 }),
  places: fc.integer({ min: 0, max: 4 }),
});

function ratedCase(prices: LevyRule['prices']) {
  return fc.record({
    rates: fc.array(anyRate(prices), { minLength: 1, maxLength: 3 }),
    lines: fc.array(amounted, { minLength: 1, maxLength: 4 }),
    level: fc.constantFrom(...LEVELS),
    mode: fc.constantFrom<Mode>('halfEven', 'halfExpand', 'trunc', 'expand'),
  });
}

function assessRated(
  prices: LevyRule['prices'],
  {
    rates,
    lines,
    level,
    mode,
  }: ReturnType<typeof ratedCase> extends fc.Arbitrary<infer T> ? T : never,
  sign: 1 | -1,
) {
  const rule: LevyRule = {
    currency: 'EUR',
    prices,
    // inclusive bases must hold the price
    levies: rates.map((rate, at) => ({ id: `l${at}`, rate })),
    rounding: { level, mode },
  };
  return assess(rule, {
    lines: lines.map(({ price, kg, l, places }, at) => {
      // every quantity has the sign of its price; a price of zero goes with either
      const quantity = (value: number): Fixed =>
        fromScaled(BigInt((price < 0n ? -value : value) * sign), places);
      return {
        id: String(at),
        amounts: { price: fromMinor(sign === 1 ? price : -price, 'EUR') },
        levies: rates.map((_, levy) => `l${levy}`),
        quantity: { kg: quantity(kg), l: quantity(l) },
      };
    }),
  });
}

describe.each(['exclusive', 'inclusive'] as const)('rates of every kind, %s', (prices) => {
  it('keeps the identities and the residuals, and mirrors', () => {
    fc.assert(
      fc.property(ratedCase(prices), (given) => {
        const result = outcome(() => assessRated(prices, given, 1));
        const other = outcome(() => assessRated(prices, given, -1));
        if (typeof result === 'string') {
          expect(other).toBe(result);
          return;
        }
        const mirrored = other as Assessment;
        const sum = (parts: readonly Money[]) =>
          parts.reduce((all, part) => all.add(part), eur('0'));
        for (const [at, row] of result.lines.entries()) {
          expect(row.net.add(sum(row.levies.map(({ amount }) => amount)))).toEqual(row.gross);
          for (const [levy, cell] of row.levies.entries()) {
            expect(cell.amount.add(eur('0')).currency).toBe('EUR');
            expect(cell.exact.subtract(cell.amount).equals(cell.residual)).toBe(true);
            const twin = mirrored.lines[at]!.levies[levy]!;
            expect(twin.amount).toEqual(cell.amount.negate());
            expect(twin.exact.negate().equals(cell.exact)).toBe(true);
            expect(twin.decided).toEqual(cell.decided);
          }
        }
        expect(result.net.add(sum(result.totals.map(({ amount }) => amount)))).toEqual(
          result.gross,
        );
        for (const [levy, total] of result.totals.entries()) {
          const cells = result.lines.map(({ levies }) => levies[levy]!);
          expect(total.amount).toEqual(sum(cells.map(({ amount }) => amount)));
          expect(sumExact(cells.map((cell) => cell.exact)).equals(total.exact)).toBe(true);
          expect(total.exact.subtract(total.amount).equals(total.residual)).toBe(true);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

// --- random rates on bases, with conditions, bounds and another currency ------------------------

const fxUsd = exchangeRate('USD', 'EUR', '0.92');
const foreign = fc
  .record({
    amount: fc.integer({ min: -5000, max: 5000 }).map((n) => String(n / 1000)),
    unit: fc.constantFrom('kg', 'l'),
    currency: fc.constant('USD'),
  })
  .map((perUnit): LevyRate => ({ perUnit }));

const compounded = (prices: LevyRule['prices']) =>
  fc.record({
    levies: fc.array(
      fc.record({
        rate: fc.oneof(anyRate(prices), foreign),
        // which of the price and the earlier levies the base names
        base: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        over: fc.option(fc.integer({ min: -500, max: 500 }), { nil: undefined }),
        min: fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
        more: fc.option(fc.integer({ min: 0, max: 500 }), { nil: undefined }),
      }),
      { minLength: 2, maxLength: 3 },
    ),
    lines: fc.array(amounted, { minLength: 1, maxLength: 3 }),
    level: fc.constantFrom(...LEVELS),
  });

type Compounded = ReturnType<typeof compounded> extends fc.Arbitrary<infer T> ? T : never;

/** A rate's exact value on a base, worked out apart from the engine. */
function valueOf(
  rate: LevyRate,
  base: ExactMoney,
  quantity: Readonly<Record<string, { digits: bigint; places: number }>>,
): ExactMoney {
  if ('percent' in rate) {
    return base.percentage(rate.percent);
  }
  if ('perUnit' in rate) {
    const { amount, unit, currency: own } = rate.perUnit;
    const { digits, places } = quantity[unit]!;
    const thousandths = BigInt(Math.round(Number(amount) * 1000));
    const value = eur('1')
      .exact()
      .multiply(`${thousandths * digits}/${1000n * 10n ** BigInt(places)}`);
    return own === 'USD' ? value.multiply('0.92') : value;
  }
  if ('sum' in rate) {
    return rate.sum
      .map((part) => valueOf(part, base, quantity))
      .reduce((all, part) => all.add(part));
  }
  const greatest = 'greatest' in rate;
  return (greatest ? rate.greatest : rate.least)
    .map((part) => valueOf(part, base, quantity))
    .reduce((best, part) => {
      const more = part.abs().compare(best.abs());
      return more === (greatest ? 1 : -1) ? part : best;
    });
}

/** Whether the document was assessed; refused ones are only checked to be refused both ways. */
function checkCompounded(
  prices: LevyRule['prices'],
  { levies, lines, level }: Compounded,
): boolean {
  const inclusive = prices === 'inclusive';
  const amountOf = (n: number) => fromMinor(BigInt(n), 'EUR');
  const built = levies.map(({ rate, base, over, min, more }, at) => {
    const named = ['price', ...levies.slice(0, at).map((_, earlier) => `l${earlier}`)].filter(
      // a levy rounded per document can't be named, and inclusive bases hold the price
      (name, place) =>
        name === 'price' ? inclusive || base[place] : level !== 'document' && base[place],
    );
    const bound = (n: number) => ({ amount: amountOf(n).toJSON().amount, per: 'line' as const });
    return {
      id: `l${at}`,
      rate,
      base: named.length > 0 ? named : ['price'],
      ...(inclusive || over === undefined
        ? {}
        : {
            when: [
              {
                on: 'line' as const,
                of: ['price'],
                is: 'atLeast' as const,
                amount: { amount: amountOf(Math.abs(over)).toJSON().amount, currency: 'EUR' },
              },
            ],
          }),
      ...(inclusive || min === undefined ? {} : { min: bound(min) }),
      ...(inclusive || more === undefined ? {} : { max: bound((min ?? 0) + more) }),
    };
  });
  const soldAs = (sign: 1 | -1) =>
    lines.map(({ price, kg, l, places }) => {
      // a quantity has the sign of its price
      const signed = (value: number) => ({
        digits: BigInt((price < 0n ? -value : value) * sign),
        places,
      });
      return {
        price: fromMinor(sign === 1 ? price : -price, 'EUR'),
        quantity: { kg: signed(kg), l: signed(l) },
      };
    });
  const sold = soldAs(1);
  const assessed = (given: typeof sold) =>
    assess(
      { currency: 'EUR', prices, levies: built, rounding: { level } },
      {
        lines: given.map(({ price, quantity }, at) => ({
          id: String(at),
          amounts: { price },
          levies: built.map(({ id }) => id),
          quantity: {
            kg: fromScaled(quantity.kg.digits, quantity.kg.places),
            l: fromScaled(quantity.l.digits, quantity.l.places),
          },
        })),
        rates: [fxUsd],
      },
    );
  const result = outcome(() => assessed(sold));
  const other = outcome(() => assessed(soldAs(-1)));
  // two candidates of opposite signs, or no net for a price
  if (typeof result === 'string') {
    expect([result, other]).toEqual(['RangeError', 'RangeError']);
    return false;
  }
  const mirrored = other as Assessment;
  const sum = (parts: readonly Money[]) => parts.reduce((all, part) => all.add(part), eur('0'));
  expect(mirrored.net).toEqual(result.net.negate());
  expect(result.net.add(sum(result.totals.map(({ amount }) => amount)))).toEqual(result.gross);
  for (const [index, sumOfLevy] of result.totals.entries()) {
    const cells = result.lines.map((row) => row.levies[index]!);
    expect(sumOfLevy.amount).toEqual(sum(cells.map(({ amount }) => amount)));
    expect(sumExact(cells.map((cell) => cell.exact)).equals(sumOfLevy.exact)).toBe(true);
  }
  for (const figure of [...result.totals, ...result.lines.flatMap((row) => row.levies)]) {
    expect(figure.exact.subtract(figure.amount).equals(figure.residual)).toBe(true);
  }
  for (const [at, row] of result.lines.entries()) {
    const { price, quantity } = sold[at]!;
    const net = row.net.exact().add(row.netResidual);
    const before = new Map<string, ExactMoney>([['price', inclusive ? net : price.exact()]]);
    let total = net;
    expect(row.net.add(sum(row.levies.map(({ amount }) => amount)))).toEqual(row.gross);
    for (const [index, levy] of built.entries()) {
      const cell = row.levies[index]!;
      const base = levy.base.map((name) => before.get(name)!).reduce((all, part) => all.add(part));
      let value = valueOf(levy.rate, base, quantity);
      if (
        levy.when &&
        price
          .abs()
          .exact()
          .lessThan(amountOf(Math.abs(levies[index]!.over!)))
      ) {
        value = eur('0').exact();
      } else if (!value.isZero()) {
        let size = value.abs();
        if (levy.min) {
          size = size.max(eur(levy.min.amount));
        }
        if (levy.max) {
          size = size.min(eur(levy.max.amount));
        }
        value = value.isNegative() ? size.negate() : size;
      }
      expect(cell.exact.toString()).toBe(value.toString());
      const twin = mirrored.lines[at]!.levies[index]!;
      expect(twin.amount).toEqual(cell.amount.negate());
      expect(twin.exact.negate().equals(cell.exact)).toBe(true);
      // what was compared is signed
      expect(twin.decided).toEqual({
        ...cell.decided,
        ...(cell.decided.when && {
          when: cell.decided.when.map(({ met, compared }) => ({
            met,
            compared: compared.negate(),
          })),
        }),
      });
      // a later base takes a rounded amount, but with inclusive prices the exact value
      before.set(levy.id, inclusive ? value : cell.amount.exact());
      total = total.add(value);
    }
    if (inclusive) {
      expect(total.toString()).toBe(price.exact().toString());
    }
  }
  return true;
}

describe.each(['exclusive', 'inclusive'] as const)('rates on bases, %s', (prices) => {
  it('keeps the identities, mirrors, and takes each exact value from what the rule says', () => {
    let accepted = 0;
    fc.assert(
      fc.property(compounded(prices), (given) => {
        accepted += checkCompounded(prices, given) ? 1 : 0;
      }),
      { numRuns: 500 },
    );
    // not passed by refusals alone
    expect(accepted).toBeGreaterThan(250);
  });
});

describe('greatest, least and sum', () => {
  it('take magnitudes no smaller and no larger than each other, and a sum of one is its part', () => {
    fc.assert(
      fc.property(
        fc.array(fc.oneof(share, specific), { minLength: 1, maxLength: 4 }),
        units,
        fc.integer({ min: 0, max: 10_000 }),
        (parts, price, kg) => {
          const quantity = String(price < 0n ? -kg : kg);
          const value = (rate: LevyRate) =>
            outcome(
              () =>
                assess(rated(rate), {
                  lines: [
                    {
                      id: '1',
                      amounts: { price: fromMinor(price, 'EUR') },
                      levies: ['a'],
                      quantity: { kg: quantity, l: quantity },
                    },
                  ],
                }).lines[0]!.levies[0]!.exact,
            );
          const each = parts.map((part) => value(part) as ExactMoney);
          expect((value({ sum: [parts[0]!] }) as ExactMoney).equals(each[0]!)).toBe(true);
          const most = value({ greatest: parts });
          const least = value({ least: parts });
          if (typeof most === 'string') {
            expect([most, least]).toEqual(['RangeError', 'RangeError']);
            return;
          }
          for (const part of each) {
            expect((most as ExactMoney).abs().compare(part.abs())).toBeGreaterThanOrEqual(0);
            expect((least as ExactMoney).abs().compare(part.abs())).toBeLessThanOrEqual(0);
          }
        },
      ),
      { numRuns: 1000 },
    );
  });
});

// The two rules of docs/how-to/round-tax-on-an-invoice.md (ducat-eg3.8). The names say which country
// the example is after; neither has been checked against its regulations, and every figure here is
// an illustration worked out by hand.
describe('the example rule named for Japan: yen, rounded once per rate', () => {
  // standard: three lines of 105 at 10%, 10.5 each, 31.5 on 315
  // reduced: two lines of 120 at 8%, 9.6 each, 19.2 on 240
  const prices = ['105', '105', '105', '120', '120'];
  const invoice = (level: Rounding['level'], mode: Mode, sign = 1) =>
    assess(
      {
        currency: 'JPY',
        prices: 'exclusive',
        levies: [
          { id: 'standard', rate: { percent: '10' } },
          { id: 'reduced', rate: { percent: '8' } },
        ],
        rounding: { level, mode },
      },
      {
        lines: prices.map((price, at) => ({
          id: String(at + 1),
          amounts: { price: money(price, 'JPY').multiply(sign) },
          levies: [price === '105' ? 'standard' : 'reduced'],
        })),
      },
    );
  const printed = ({ totals, gross }: Assessment) => [
    ...totals.map((total) => `${total.amount} on ${total.base}`),
    String(gross),
  ];

  // none of them is zero on this invoice, so that each has a sign to lose
  const everyFigure = (result: Assessment) =>
    [
      result.net,
      result.gross,
      result.payable,
      ...result.totals.flatMap((total) => [total.amount, total.base, total.exact]),
      ...result.lines.flatMap((row) => [
        row.net,
        ...row.levies.flatMap((cell) => [cell.amount, cell.base, cell.exact]),
      ]),
    ].map(String);
  // these may be zero, so they are compared as amounts
  const leftOvers = (result: Assessment) => [
    result.adjustment,
    ...result.totals.map((total) => total.residual),
    ...result.lines.map((row) => row.netResidual),
    ...result.lines.flatMap((row) => row.levies.map((cell) => cell.residual)),
  ];

  it.each([
    // 3 × 10 and 2 × 9
    ['line', 'trunc', 30, 18, 603],
    // 3 × 11 and 2 × 10
    ['line', 'expand', 33, 20, 608],
    // 31.5 and 19.2 rounded once
    ['rate', 'trunc', 31, 19, 605],
    ['rate', 'expand', 32, 20, 607],
  ] as const)('at level %s with %s', (level, mode, standard, reduced, gross) => {
    expect(printed(invoice(level, mode))).toEqual([
      `${standard} JPY on 315 JPY`,
      `${reduced} JPY on 240 JPY`,
      `${gross} JPY`,
    ]);
    // the credit note mirrors every figure
    const debit = invoice(level, mode);
    const credit = invoice(level, mode, -1);
    expect(everyFigure(credit)).toEqual(everyFigure(debit).map((figure) => `-${figure}`));
    expect(leftOvers(credit).map(String)).toEqual(
      leftOvers(debit).map((amount) => String(amount.negate())),
    );
    expect(printed(credit)).toEqual([
      `-${standard} JPY on -315 JPY`,
      `-${reduced} JPY on -240 JPY`,
      `-${gross} JPY`,
    ]);
  });

  // cells round half away from zero (11, 11, 11 and 10, 10); the steps come off the first lines
  it('shares the rounded total of a rate over its lines', () => {
    const cells = invoice('rate', 'trunc').lines.map((each) => String(each.levies[0]!.amount));
    expect(cells).toEqual(['10 JPY', '10 JPY', '11 JPY', '9 JPY', '10 JPY']);
  });
});

describe('tax-inclusive prices: the mode rounds the net, and the tax is what remains', () => {
  // two lines of 555 at 10% inclusive: the exact net of each is 504.5454…, of both 1009.0909…,
  // so the exact tax of both is 100.9090…
  const invoice = (level: Rounding['level'], mode: Mode) =>
    assess(
      {
        currency: 'JPY',
        prices: 'inclusive',
        levies: [{ id: 'standard', rate: { percent: '10' } }],
        rounding: { level, mode },
      },
      {
        lines: ['1', '2'].map((id) => ({
          id,
          amounts: { price: money('555', 'JPY') },
          levies: ['standard'],
        })),
      },
    );

  it.each([
    // the net of both, rounded once; then of each line
    ['halfEven', 101, 100],
    ['halfExpand', 101, 100],
    ['halfTrunc', 101, 100],
    ['expand', 100, 100],
    ['trunc', 101, 102],
  ] as const)('with %s the tax is %i once, %i per line', (mode, once, perLine) => {
    for (const [level, tax] of [
      ['rate', once],
      ['line', perLine],
    ] as const) {
      const { totals, net, gross } = invoice(level, mode);
      expect([totals[0]!.amount, net, totals[0]!.base, gross].map(String)).toEqual(
        [tax, 1110 - tax, 1110 - tax, 1110].map((figure) => `${figure} JPY`),
      );
    }
  });

  it('throws with unnecessary, at either level', () => {
    expect(outcome(() => invoice('rate', 'unnecessary'))).toBe('RoundingError');
    expect(outcome(() => invoice('line', 'unnecessary'))).toBe('RoundingError');
  });
});

describe('the example rule named for China: yuan, rounded per line, with a tolerance', () => {
  // an assumption of the example, not a figure from any authority
  const tolerance = money('0.02', 'CNY');
  const taxOf = (prices: string[]) =>
    assess(
      {
        currency: 'CNY',
        prices: 'exclusive',
        levies: [{ id: 'vat', rate: { percent: '13' } }],
        rounding: { level: 'line' },
      },
      {
        lines: prices.map((price, at) => ({
          id: String(at + 1),
          amounts: { price: money(price, 'CNY') },
          levies: ['vat'],
        })),
      },
    ).totals[0]!;
  const printed = (prices: string[]) => {
    const total = taxOf(prices);
    return {
      amount: String(total.amount),
      exact: String(total.exact),
      residual: String(total.residual),
      within: total.residual.abs().lessThanOrEqual(tolerance),
      roundedOnce: String(total.exact.round('halfExpand')),
    };
  };

  it.each([
    // 0.0455 → 0.05 three times and 1.2987 → 1.30, against 11.04 × 13% = 1.4352
    [['0.35', '0.35', '0.35', '9.99'], '1.45', '897/625', '-37/2500', true, '1.44'],
    [['-0.35', '-0.35', '-0.35', '-9.99'], '-1.45', '-897/625', '37/2500', true, '-1.44'],
    // six times 0.05, against 2.10 × 13% = 0.273
    [Array(6).fill('0.35'), '0.30', '273/1000', '-27/1000', false, '0.27'],
    [Array(6).fill('-0.35'), '-0.30', '-273/1000', '27/1000', false, '-0.27'],
  ])('%j', (prices, amount, exactTax, residual, within, roundedOnce) => {
    expect(printed(prices)).toEqual({
      amount: `${amount} CNY`,
      exact: `${exactTax} CNY`,
      residual: `${residual} CNY`,
      within,
      roundedOnce: `${roundedOnce} CNY`,
    });
  });
});
