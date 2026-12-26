// Levies (@ducatjs/money/levies). The shared vectors (spec/vectors/levies) check the rules and
// figures against a model in Python; these cases are those only JavaScript can make, agreement with
// addTax and extractTax, a second model of tax-inclusive prices, and properties. Every rate here is
// an illustration.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assess,
  levyRule,
  type Assessment,
  type LevyRule,
  type Mode,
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

interface Case {
  rule: LevyRule;
  /** Per line: amounts in units of the rule's scale, and the levies named. */
  lines: { amounts: bigint[]; named: string[] }[];
  scale: number;
  step: bigint;
}

const cases = (prices: LevyRule['prices']) =>
  fc
    .record({
      code: currency,
      // how many amounts, then for each levy its percent, the names its base picks and whether
      // each line names it
      width: prices === 'inclusive' ? fc.constant(1) : fc.integer({ min: 1, max: 3 }),
      levies: fc.array(
        fc.record({ rate: percent, picks: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }) }),
        { maxLength: 5 },
      ),
      lines: fc.array(
        fc.record({
          values: fc.array(units, { minLength: 3, maxLength: 3 }),
          names: fc.array(fc.boolean(), { minLength: 5, maxLength: 5 }),
        }),
        { maxLength: 4 },
      ),
      increment: fc.constantFrom(1, 5, 25),
      mode: fc.constantFrom(...MODES.slice(0, 5)),
    })
    .map(({ code, width, levies, lines, increment, mode }): Case => {
      const amounts = ['price', 'freight', 'discount'].slice(0, width);
      const built = levies.map(({ rate, picks }, index) => {
        const names = [...amounts, ...levies.slice(0, index).map((_, at) => `l${at}`)];
        const picked = names.filter(
          (name, at) => picks[at] || (prices === 'inclusive' && at === 0),
        );
        return {
          id: `l${index}`,
          rate: { percent: rate },
          base: picked.length === 0 ? [names[0]!] : picked,
        };
      });
      const step = BigInt(increment);
      return {
        rule: {
          currency: code,
          prices,
          amounts,
          levies: built,
          rounding: { level: 'line', increment, mode },
        },
        lines: lines.map(({ values, names }) => ({
          amounts: values.slice(0, width).map((value) => value * step),
          named: built.filter((_, at) => names[at]).map(({ id }) => id),
        })),
        scale: exponent[code],
        step,
      };
    });

function documentOf({ rule, lines }: Case, sign = 1n) {
  return {
    lines: lines.map(({ amounts, named }, index) => ({
      id: String(index),
      amounts: Object.fromEntries(
        rule.amounts!.map((name, at) => [name, fromMinor(sign * amounts[at]!, rule.currency)]),
      ),
      levies: named,
    })),
  };
}

/** Whether no line's levies add up to -100% or less (only inclusive prices care). */
const assessable = (given: Case) =>
  outcome(() => assess(given.rule, documentOf(given))) !== 'RangeError';

const total = (amounts: Money[], code: string) =>
  amounts.reduce((sum, amount) => sum.add(amount), money('0', code));

function checkIdentities(result: Assessment, { rule }: Case) {
  const code = rule.currency;
  for (const written of result.lines) {
    const amounts = written.levies.map((cell) => cell.amount);
    expect(String(written.net.add(total(amounts, code)))).toBe(String(written.gross));
    for (const cell of written.levies) {
      expect(cell.residual.equals(cell.exact.subtract(exact(cell.amount)))).toBe(true);
    }
  }
  for (const sum of result.totals) {
    const cells = result.lines.flatMap(({ levies }) => levies.filter(({ id }) => id === sum.id));
    expect(
      String(
        total(
          cells.map((cell) => cell.amount),
          code,
        ),
      ),
    ).toBe(String(sum.amount));
    expect(
      String(
        total(
          cells.map((cell) => cell.base),
          code,
        ),
      ),
    ).toBe(String(sum.base));
    expect(
      sumExact(
        cells.map((cell) => cell.exact),
        code,
      ).equals(sum.exact),
    ).toBe(true);
    expect(
      sumExact(
        cells.map((cell) => cell.residual),
        code,
      ).equals(sum.residual),
    ).toBe(true);
    expect(sum.residual.equals(sum.exact.subtract(exact(sum.amount)))).toBe(true);
  }
  const nets = result.lines.map((written) => written.net);
  expect(String(total(nets, code))).toBe(String(result.net));
  const levied = total(
    result.totals.map((sum) => sum.amount),
    code,
  );
  expect(String(result.net.add(levied))).toBe(String(result.gross));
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
  ];
}

describe.each(['exclusive', 'inclusive'] as const)('any rule with %s prices', (prices) => {
  it('keeps the identities, and negating every amount negates every figure', () => {
    fc.assert(
      fc.property(cases(prices).filter(assessable), (given) => {
        const result = assess(given.rule, documentOf(given));
        checkIdentities(result, given);
        expect(figures(assess(given.rule, documentOf(given, -1n)), 1)).toEqual(figures(result, -1));
      }),
      { numRuns: 500 },
    );
  });
});

// A second model of tax-inclusive prices, written from the design alone: each levy's exact value by
// taking the rule at a net of 1, then the spread a step at a time.
function modelLine(given: Case, asked: Case['lines'][number]) {
  const { rule } = given;
  const code = rule.currency;
  const unit = exact(money('1', code));
  const at = new Map([['price', unit]]);
  const named = rule.levies.filter(({ id }) => asked.named.includes(id));
  for (const { id, rate, base } of named) {
    const on = sumExact(
      base!.map((name) => at.get(name) ?? unit.multiply(0)),
      code,
    );
    at.set(id, on.percentage(rate.percent));
  }
  const gross = fromMinor(asked.amounts[0]!, code);
  const whole = sumExact([unit, ...named.map(({ id }) => at.get(id)!)], code);
  const net = exact(gross).divide(whole.ratioOf(unit));
  const exacts = named.map(({ id }) => net.multiply(at.get(id)!.ratioOf(unit)));
  const step = fromMinor(given.step, code);
  // to a whole number of steps
  const steps = (value: ExactMoney, mode: Mode) =>
    step.multiply(value.divide(exact(step).ratioOf(unit)).round(mode, 0).minor);
  const roundedNet = steps(net, rule.rounding.mode!);
  const cells = exacts.map((value) => steps(value, 'halfExpand'));
  const taken = new Set<number>();
  let missing = gross.subtract(roundedNet).subtract(total(cells, code));
  while (!missing.isZero()) {
    const sign = missing.isNegative() ? -1 : 1;
    let best: number | undefined;
    const error = (i: number) => exacts[i]!.subtract(exact(cells[i]!)).multiply(sign);
    cells.forEach((_, i) => {
      if (!taken.has(i) && (best === undefined || error(i).greaterThan(error(best)))) {
        best = i;
      }
    });
    taken.add(best!);
    cells[best!] = cells[best!]!.add(step.multiply(sign));
    missing = missing.subtract(step.multiply(sign));
  }
  return {
    net: String(gross.subtract(total(cells, code))),
    netResidual: String(net.subtract(exact(roundedNet))),
    cells: cells.map((cell, i) => [String(cell), String(exacts[i])]),
  };
}

describe('tax-inclusive prices with several levies', () => {
  it('agree with a model of their own, mixed signs included', () => {
    fc.assert(
      fc.property(cases('inclusive').filter(assessable), (given) => {
        const result = assess(given.rule, documentOf(given));
        const got = result.lines.map((written) => ({
          net: String(written.net),
          netResidual: String(written.netResidual),
          cells: written.levies.map((cell) => [String(cell.amount), String(cell.exact)]),
        }));
        expect(got).toEqual(given.lines.map((asked) => modelLine(given, asked)));
      }),
      { numRuns: 500 },
    );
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
    const broken = Object.assign(eur('1'), { minor: 1.5 });
    expect(() => assess(rule, lineWith({ price: broken }))).toThrow(RangeError);
    // eslint-disable-next-line no-sparse-arrays
    expect(() => assess(rule, { lines: [,] as never })).toThrow(TypeError);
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

  it('has no field of a later bead, not even an empty one', () => {
    const result = assess(good(), sale());
    const keys = new Set([...objects(result)].flatMap((part) => Object.keys(part)));
    for (const later of ['decided', 'quantities', 'conversions', 'adjustment', 'payable']) {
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
