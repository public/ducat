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
  type Assessment,
  type LevyRule,
  type Mode,
  type Rounding,
} from '../src/entries/levies.js';
import { exact, sumExact, type ExactMoney } from '../src/exact.js';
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
  lines: { amounts: bigint[]; named: string[] }[];
  scale: number;
  step: bigint;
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

function documentOf({ rule, lines, scale }: Case, sign = 1n) {
  return {
    lines: lines.map(({ amounts, named }, index) => ({
      id: String(index),
      amounts: Object.fromEntries(
        rule.amounts!.map((name, at) => [
          name,
          fromMinor(sign * amounts[at]!, rule.currency, scale),
        ]),
      ),
      levies: named,
    })),
  };
}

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
    expect(String(add(cells.map((cell) => cell.base)))).toBe(String(sum.base));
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
  const cell = (c: Assessment['totals'][number]) => [
    c.id,
    m(c.base),
    x(c.exact),
    m(c.amount),
    x(c.residual),
  ];
  return [
    result.lines.map((l) => [m(l.net), x(l.netResidual), l.levies.map(cell), m(l.gross)]),
    result.totals.map(cell),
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
function model({ rule, lines, scale }: Case) {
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
  const given = lines.map((sold, index) => ({
    index,
    named: rule.levies.filter(({ id }) => sold.named.includes(id)),
    amounts: new Map(
      rule.amounts!.map((name, at) => [name, exact(fromMinor(sold.amounts[at]!, code, scale))]),
    ),
  }));
  const exacts = new Map<string, ExactMoney>();
  const nets: ExactMoney[] = [];
  if (rule.prices === 'exclusive') {
    const figure = (sold: (typeof given)[number], levy: LevyRule['levies'][number]) => {
      const key = `${sold.index} ${levy.id}`;
      const on = add(
        levy.base!.map(
          (name) => sold.amounts.get(name) ?? rounded.get(`${sold.index} ${name}`) ?? zero,
        ),
      );
      const value = on.percentage(levy.rate.percent);
      exacts.set(key, value);
      return { key, value };
    };
    const naming = (levy: LevyRule['levies'][number]) =>
      given.filter(({ named }) => named.includes(levy));
    const own = (levy: LevyRule['levies'][number]) => levy.rounding ?? rule.rounding;
    for (const levy of rule.levies.filter((each) => own(each).level !== 'document')) {
      const cells = naming(levy).map((sold) => figure(sold, levy));
      for (const group of own(levy).level === 'line' ? cells.map((each) => [each]) : [cells]) {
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
        at.set(id, add(base!.map((name) => at.get(name) ?? zero)).percentage(rate.percent));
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

/** The rule with every levy taking `level` from the rule. */
const atLevel = (given: Case, level: Level, levies = given.rule.levies): Case => ({
  ...given,
  rule: {
    ...given.rule,
    levies: levies.map(({ rounding: _, ...levy }) => levy),
    rounding: { ...given.rule.rounding, level },
  },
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
    const inherited = Object.assign(Object.create({ when: [] }) as object, good().levies[0]);
    expect(() => levyRule({ ...good(), levies: [inherited] })).toThrow(/Unknown field "when"/);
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

  it('has no field of a later bead, not even an empty one', () => {
    const result = assess(good(), sale());
    const keys = new Set([...objects(result)].flatMap((part) => Object.keys(part)));
    for (const later of ['decided', 'quantities', 'conversions']) {
      expect(keys).not.toContain(later);
    }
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
