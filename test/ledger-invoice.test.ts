// invoice() (ducat-523.11). The legs, notes and refusals of a single call are in
// spec/vectors/ledger/invoice.json; here is what a row can't say (copies, reads, messages, time) and
// random rules and documents against a model of the design's text.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { exchangeRate } from '../src/convert.js';
import { checkCommit, journal, transactionToJSON } from '../src/entries/ledger.js';
import { invoice, type InvoiceFields } from '../src/entries/invoice.js';
import {
  assess,
  levyRule,
  type Assessment,
  type LevyDocument,
  type LevyRule,
  type Mode,
} from '../src/entries/levies.js';
import { ExactMoney, exact } from '../src/exact.js';
import { fromMinor, money, type Money } from '../src/index.js';
import { runs, SEED } from './fc-config.js';

const eur = (amount: string) => money(amount, 'EUR');
const usd = (amount: string) => money(amount, 'USD');
const exactOf = (fraction: string, currency = 'EUR') => {
  const [n, d] = fraction.split('/');
  return new ExactMoney(currency, BigInt(n!), BigInt(d!));
};

const simpleRule = () =>
  levyRule({
    currency: 'EUR',
    prices: 'exclusive',
    amounts: ['price'],
    levies: [{ id: 'vat', rate: { percent: '20' } }],
    rounding: { level: 'line' },
  });
const simpleAssessment = () =>
  assess(simpleRule(), {
    lines: [{ id: 'l1', amounts: { price: eur('100.00') }, levies: ['vat'] }],
  });

const baseFields = (more: Partial<InvoiceFields> = {}): InvoiceFields => ({
  as: 'seller',
  party: 'assets:receivable',
  net: 'income:sales',
  levies: { vat: 'liabilities:vat' },
  rounding: 'income:rounding',
  id: 'inv-1',
  effective: '2026-03-01',
  ...more,
});

const handLine = (id: string, net: string, currency = 'EUR') => ({
  id,
  net: money(net, currency),
  netResidual: exactOf('0/1', currency),
  levies: [],
  gross: money(net, currency),
});
const handTotal = (id: string, amount: string, residual = '0/1', currency = 'EUR') => ({
  id,
  base: money('0', currency),
  rate: { percent: '0' },
  exact: exact(money(amount, currency)).add(exactOf(residual, currency)),
  amount: money(amount, currency),
  residual: exactOf(residual, currency),
});
const assessment = (more: Partial<Assessment> = {}): Assessment =>
  ({
    lines: [],
    totals: [],
    conversions: [],
    net: eur('0.00'),
    gross: eur('0.00'),
    adjustment: eur('0.00'),
    payable: eur('0.00'),
    ...more,
  }) as Assessment;
const saleAssessment = () =>
  assessment({
    lines: [handLine('l1', '100.00')],
    totals: [handTotal('vat', '20.00', '-1/200')],
    net: eur('100.00'),
    gross: eur('120.00'),
    payable: eur('120.00'),
  });

const thrown = (call: () => unknown): Error => {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
};
const legsOf = (entry: ReturnType<typeof invoice>) =>
  entry?.legs.map((leg) => `${leg.account} ${leg.amount}`);
const notesOf = (entry: ReturnType<typeof invoice>) =>
  entry?.residuals?.map((note) => `${note.on} ${note.account} ${note.amount}`);

describe('what it posts', () => {
  it('posts a sale, a purchase and their notes in the design order', () => {
    const sale = invoice(saleAssessment(), baseFields())!;
    expect(legsOf(sale)).toEqual([
      'assets:receivable 120.00 EUR',
      'income:sales -100.00 EUR',
      'liabilities:vat -20.00 EUR',
    ]);
    expect(notesOf(sale)).toEqual(['liabilities:vat income:rounding 1/200 EUR']);
    expect(Object.keys(sale)).toEqual(['id', 'effective', 'legs', 'residuals']);

    const buyer = invoice(
      saleAssessment(),
      baseFields({
        as: 'buyer',
        party: 'liabilities:payable',
        net: 'expenses:purchases',
        levies: { vat: 'assets:vat-recoverable' },
      }),
    )!;
    expect(legsOf(buyer)).toEqual([
      'liabilities:payable -120.00 EUR',
      'expenses:purchases 100.00 EUR',
      'assets:vat-recoverable 20.00 EUR',
    ]);
    expect(notesOf(buyer)).toEqual(['assets:vat-recoverable income:rounding -1/200 EUR']);
  });

  it('keeps every leg of a shared account, and allows accounts to coincide', () => {
    const shared = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [handTotal('vat', '20.00', '-1/200'), handTotal('duty', '5.00', '1/100')],
      net: eur('100.00'),
      gross: eur('125.00'),
      payable: eur('125.00'),
    });
    const tx = invoice(
      shared,
      baseFields({ levies: { vat: 'liabilities:tax', duty: 'liabilities:tax' } }),
    )!;
    expect(legsOf(tx)).toEqual([
      'assets:receivable 125.00 EUR',
      'income:sales -100.00 EUR',
      'liabilities:tax -20.00 EUR',
      'liabilities:tax -5.00 EUR',
    ]);
    expect(tx.residuals).toHaveLength(2);
    expect(tx.residuals!.map((note) => ({ on: note.on, amount: String(note.amount) }))).toEqual([
      { on: 'liabilities:tax', amount: '1/200 EUR' },
      { on: 'liabilities:tax', amount: '-1/100 EUR' },
    ]);

    expect(
      legsOf(
        invoice(
          simpleAssessment(),
          baseFields({
            party: 'books:one',
            net: 'books:one',
            levies: { vat: 'books:one' },
            rounding: 'books:one',
          }),
        ),
      ),
    ).toEqual(['books:one 120.00 EUR', 'books:one -100.00 EUR', 'books:one -20.00 EUR']);
  });

  it('leaves out zero legs, keeps a note of rounding and notes alone', () => {
    expect(
      invoice(
        assessment({ lines: [], totals: [], net: eur('0.00'), payable: eur('0.00') }),
        baseFields({ levies: {} }),
      ),
    ).toBeUndefined();
    expect(
      invoice(
        assessment({ lines: [], totals: [], net: eur('0.00'), payable: eur('0.00') }),
        baseFields({ net: {}, levies: {} }),
      ),
    ).toBeUndefined();

    const noteAlone = assessment({
      lines: [handLine('l1', '0.00')],
      totals: [handTotal('vat', '0.00', '1/100')],
      net: eur('0.00'),
      payable: eur('0.00'),
    });
    const sale = invoice(noteAlone, baseFields())!;
    expect(sale.legs).toEqual([]);
    expect(notesOf(sale)).toEqual(['liabilities:vat income:rounding -1/100 EUR']);
    const buyer = invoice(noteAlone, baseFields({ as: 'buyer' }))!;
    expect(buyer.legs).toEqual([]);
    expect(notesOf(buyer)).toEqual(['liabilities:vat income:rounding 1/100 EUR']);

    const zeroTax = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [handTotal('vat', '0.00', '-1/100')],
      net: eur('100.00'),
      gross: eur('100.00'),
      payable: eur('100.00'),
    });
    expect(legsOf(invoice(zeroTax, baseFields())!)).toEqual([
      'assets:receivable 100.00 EUR',
      'income:sales -100.00 EUR',
    ]);
    expect(notesOf(invoice(zeroTax, baseFields())!)).toEqual([
      'liabilities:vat income:rounding 1/100 EUR',
    ]);
  });

  it('rounds by a levy account only when its residual is zero', () => {
    const noResidual = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [handTotal('vat', '20.00')],
      net: eur('100.00'),
      gross: eur('120.00'),
      payable: eur('120.00'),
    });
    const tx = invoice(noResidual, baseFields({ rounding: 'liabilities:vat' }))!;
    expect(tx.residuals).toBeUndefined();
    expect(legsOf(tx)).toEqual([
      'assets:receivable 120.00 EUR',
      'income:sales -100.00 EUR',
      'liabilities:vat -20.00 EUR',
    ]);
    const error = thrown(() =>
      invoice(
        assessment({
          lines: [handLine('l1', '100.00')],
          totals: [handTotal('vat', '20.00', '-1/200')],
          net: eur('100.00'),
          gross: eur('120.00'),
          payable: eur('120.00'),
        }),
        baseFields({ rounding: 'liabilities:vat' }),
      ),
    );
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe(
      "A residual on liabilities:vat can't be settled to the same account",
    );
  });

  it('cancels a perUnit invoice when every amount and quantity is negated', () => {
    const rule = levyRule({
      currency: 'EUR',
      prices: 'exclusive',
      amounts: ['price'],
      levies: [{ id: 'duty', rate: { perUnit: { amount: '2', unit: 'kg' } } }],
      rounding: { level: 'line' },
    });
    const fields = baseFields({ levies: { duty: 'liabilities:duty' } });
    const document = (kg: string) => ({
      lines: [
        {
          id: 'l1',
          amounts: { price: eur('0.00') },
          levies: ['duty'],
          quantity: { kg },
        },
      ],
    });
    const sale = invoice(assess(rule, document('3')), fields)!;
    const credit = invoice(assess(rule, document('-3')), fields)!;
    expect(legsOf(sale)).toEqual(['assets:receivable 6.00 EUR', 'liabilities:duty -6.00 EUR']);
    expect(legsOf(credit)).toEqual(['assets:receivable -6.00 EUR', 'liabilities:duty 6.00 EUR']);
    // Negating only the price, a zero, and leaving the quantity positive books the sale again.
    const priceOnly = {
      lines: [
        {
          id: 'l1',
          amounts: { price: eur('0.00').negate() },
          levies: ['duty'],
          quantity: { kg: '3' },
        },
      ],
    };
    expect(legsOf(invoice(assess(rule, priceOnly), fields)!)).toEqual(legsOf(sale));
  });

  it('does not note a line’s netResidual', () => {
    const withNetResidual = assessment({
      lines: [{ ...handLine('l1', '100.00'), netResidual: exactOf('-1/200') }],
      totals: [],
      net: eur('100.00'),
      gross: eur('100.00'),
      payable: eur('100.00'),
    });
    const tx = invoice(withNetResidual, baseFields({ levies: {} }))!;
    expect(tx.residuals).toBeUndefined();
    expect(legsOf(tx)).toEqual(['assets:receivable 100.00 EUR', 'income:sales -100.00 EUR']);
  });

  it('sums line nets per account in the order an account first appears', () => {
    const many = assessment({
      lines: [
        handLine('l1', '10.00'),
        handLine('l2', '20.00'),
        handLine('l3', '-5.00'),
        handLine('l4', '0.00'),
      ],
      totals: [],
      net: eur('25.00'),
      gross: eur('25.00'),
      payable: eur('25.00'),
    });
    const map = JSON.parse(
      '{"l1":"income:sales","l2":"income:sales","l3":"income:refunds","l4":"income:sales","extra":5}',
    );
    const tx = invoice(many, baseFields({ net: map, levies: {} }))!;
    expect(legsOf(tx)).toEqual([
      'assets:receivable 25.00 EUR',
      'income:sales -30.00 EUR',
      'income:refunds 5.00 EUR',
    ]);

    const mixed = assessment({
      lines: [
        { ...handLine('a', '10.00') },
        { ...handLine('b', '2.50'), net: fromMinor(2500, 'EUR', 3) },
      ],
      totals: [],
      net: fromMinor(12500, 'EUR', 3),
      gross: fromMinor(12500, 'EUR', 3),
      payable: fromMinor(12500, 'EUR', 3),
    });
    expect(
      legsOf(invoice(mixed, baseFields({ net: { a: 'income:a', b: 'income:a' }, levies: {} }))),
    ).toEqual(['assets:receivable 12.500 EUR', 'income:a -12.500 EUR']);
  });

  it('keeps each rate once, in first-use order, as toJSON writes it', () => {
    const one = exchangeRate('EUR', 'USD', '1.08');
    const two = exchangeRate('EUR', 'JPY', '160');
    const withRates = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [],
      net: eur('100.00'),
      gross: eur('100.00'),
      payable: eur('100.00'),
      conversions: [
        { what: 'threshold', levy: 'vat', rate: one } as never,
        { what: 'bound', levy: 'duty', bound: 'min', rate: two } as never,
        { what: 'threshold', levy: 'duty', rate: one } as never,
      ],
    });
    const tx = invoice(withRates, baseFields({ levies: {} }))!;
    expect(tx.rates).toEqual([one.toJSON(), two.toJSON()]);
    expect(tx.rates).not.toBe(withRates.conversions);

    const keyOrder = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [],
      net: eur('100.00'),
      gross: eur('100.00'),
      payable: eur('100.00'),
      conversions: [
        { rate: { toJSON: () => ({ from: 'EUR', to: 'USD', rate: '1.5' }) } },
        { rate: { toJSON: () => ({ rate: '1.5', to: 'USD', from: 'EUR' }) } },
      ] as never,
    });
    const same = invoice(keyOrder, baseFields({ levies: {} }))!;
    expect(same.rates).toEqual([{ from: 'EUR', to: 'USD', rate: '1.5' }]);

    const noRates = invoice(simpleAssessment(), baseFields())!;
    expect(noRates.rates).toBeUndefined();
  });

  it('is frozen, copies what it keeps, and leaves books unknown', () => {
    const given = saleAssessment();
    const sale = invoice(given, baseFields({ recorded: '2026-03-01T09:00:00.000Z' }))!;
    const all = [
      sale,
      sale.legs,
      sale.legs[0],
      sale.legs[0]!.amount,
      sale.residuals,
      sale.residuals![0],
      sale.residuals![0]!.amount,
    ];
    expect(all.every(Object.isFrozen)).toBe(true);
    expect(sale.legs[0]!.amount).not.toBe(given.payable);
    expect(sale.residuals![0]!.amount).not.toBe(given.totals[0]!.residual);

    const withRate = assessment({
      lines: [handLine('l1', '100.00')],
      totals: [],
      net: eur('100.00'),
      gross: eur('100.00'),
      payable: eur('100.00'),
      conversions: [{ rate: exchangeRate('EUR', 'USD', '1.08') }] as never,
    });
    const rate = withRate.conversions[0]!.rate;
    const rated = invoice(withRate, baseFields({ levies: {} }))!;
    expect(Object.isFrozen(rated.rates)).toBe(true);
    expect(Object.isFrozen(rated.rates![0])).toBe(true);
    expect(rated.rates![0]).not.toBe(rate.toJSON());

    const books = journal({ book: 'USD' });
    books.post(sale);
    expect(books.carrying('assets:receivable', 'EUR')).toBeUndefined();
  });

  it('needs residuals and rates features in a store', () => {
    const noted = invoice(saleAssessment(), baseFields({ recorded: '2026-03-01T09:00:00.000Z' }))!;
    expect(() => checkCommit(noted, {})).toThrow("'residuals'");
    expect(checkCommit(noted, { supports: ['residuals'] })).toBe('write');

    const rated = invoice(
      assessment({
        lines: [handLine('l1', '100.00')],
        totals: [],
        net: eur('100.00'),
        gross: eur('100.00'),
        payable: eur('100.00'),
        conversions: [{ rate: exchangeRate('EUR', 'USD', '1.08') }] as never,
      }),
      baseFields({ levies: {}, recorded: '2026-03-01T09:00:00.000Z' }),
    )!;
    expect(() => checkCommit(rated, {})).toThrow("'rates'");
    expect(checkCommit(rated, { supports: ['rates'] })).toBe('write');
  });

  it('takes every header field, leaving empty strings and metadata out', () => {
    const full = invoice(
      simpleAssessment(),
      baseFields({
        recorded: '2026-03-01T09:00:00.000Z',
        key: 'inv:1',
        description: 'sale',
        metadata: JSON.parse('{"__proto__":"x"}'),
      }),
    )!;
    expect(full.recorded).toBe('2026-03-01T09:00:00.000Z');
    expect(full.key).toBe('inv:1');
    expect(full.description).toBe('sale');
    expect(Object.hasOwn(full.metadata!, '__proto__')).toBe(true);
    expect(full.metadata!['__proto__']).toBe('x');
    const empty = invoice(simpleAssessment(), baseFields({ description: '', metadata: {} }))!;
    expect(empty.description).toBeUndefined();
    expect(empty.metadata).toBeUndefined();
    expect(transactionToJSON(full).version).toBe(1);
  });
});

/** An object whose values count their reads; ignored getters throw. */
function watched(
  entries: readonly (readonly [string, unknown])[],
  ignored: readonly string[],
  reads: Map<string, number>,
  where: string,
): Record<string, unknown> {
  const source: Record<string, unknown> = {};
  const bump = (name: string) => {
    const key = `${where}.${name}`;
    reads.set(key, (reads.get(key) ?? 0) + 1);
  };
  for (const [name, value] of entries) {
    Object.defineProperty(source, name, {
      enumerable: true,
      get: () => {
        bump(name);
        return value;
      },
    });
  }
  for (const name of ignored) {
    Object.defineProperty(source, name, {
      enumerable: true,
      get: () => {
        throw new Error(`${where}.${name} was read`);
      },
    });
  }
  return source;
}

function countedArray<T>(items: T[], reads: Map<string, number>, where: string): T[] {
  return new Proxy(items, {
    get: (target, name) => {
      const key = `${where}[${String(name)}]`;
      reads.set(key, (reads.get(key) ?? 0) + 1);
      return Reflect.get(target, name) as unknown;
    },
  });
}

describe('what is read', () => {
  it('reads every value once, and no field or entry it does not use', () => {
    const reads = new Map<string, number>();
    let calls = 0;
    const rateJson = watched(
      [
        ['from', 'EUR'],
        ['to', 'USD'],
        ['rate', '1.08'],
        ['source', undefined],
        ['asOf', undefined],
        ['availableAt', undefined],
        ['validUntil', undefined],
        ['type', undefined],
        ['quote', undefined],
        ['derivedFrom', undefined],
      ],
      [],
      reads,
      'rateJSON',
    );
    const rateObject = {};
    Object.defineProperty(rateObject, 'toJSON', {
      enumerable: true,
      get: () => {
        calls += 1;
        return () => rateJson;
      },
    });
    const conversion = (where: string) =>
      watched(
        [['rate', rateObject]],
        ['what', 'levy', 'line', 'name', 'from', 'amount', 'residual', 'bound'],
        reads,
        where,
      );
    const conversions = countedArray(
      [conversion('conversion0'), conversion('conversion1')],
      reads,
      'conversions',
    );
    const line = watched(
      [
        ['id', 'l1'],
        ['net', eur('100.00')],
      ],
      ['netResidual', 'levies', 'gross'],
      reads,
      'line',
    );
    const totalsLine = watched(
      [
        ['id', 'vat'],
        ['amount', eur('0.00')],
        ['residual', exactOf('0/1')],
      ],
      ['base', 'rate', 'exact', 'decided'],
      reads,
      'total',
    );
    const netMap = watched([['l1', 'income:sales']], ['extra'], reads, 'netMap');
    const levyMap = watched([['vat', 'liabilities:vat']], ['extra'], reads, 'levyMap');
    const givenAssessment = watched(
      [
        ['lines', countedArray([line], reads, 'lines')],
        ['totals', countedArray([totalsLine], reads, 'totals')],
        ['conversions', conversions],
        ['net', eur('100.00')],
        ['adjustment', eur('0.00')],
        ['payable', eur('100.00')],
      ],
      ['rule', 'gross', 'extra'],
      reads,
      'assessment',
    );
    const fieldsGiven = watched(
      [
        ['as', 'seller'],
        ['party', 'assets:receivable'],
        ['net', netMap],
        ['levies', levyMap],
        ['rounding', 'income:rounding'],
        ['id', 'inv-1'],
        ['effective', '2026-03-01'],
        ['recorded', '2026-03-01T09:00:00.000Z'],
        ['key', 'inv:1'],
        ['description', 'sale'],
        ['metadata', { by: 'ann' }],
      ],
      [],
      reads,
      'fields',
    );
    const tx = invoice(
      givenAssessment as unknown as Assessment,
      fieldsGiven as unknown as InvoiceFields,
    )!;
    expect(tx.rates).toHaveLength(1);
    expect(calls).toBe(1);
    expect([...reads].filter(([, count]) => count !== 1)).toEqual([]);
    expect([...reads.keys()].filter((key) => key.includes('extra'))).toEqual([]);
  });

  it('reads a refused field once', () => {
    for (const field of ['follows', 'pending', 'residuals', 'rates', 'extra']) {
      let reads = 0;
      const given = baseFields() as unknown as Record<string, unknown>;
      Object.defineProperty(given, field, {
        enumerable: true,
        get: () => {
          reads += 1;
          return reads === 1 ? undefined : { kind: 'reverses', id: 'x' };
        },
      });
      expect(invoice(simpleAssessment(), given as unknown as InvoiceFields)).toBeDefined();
      expect([field, reads]).toEqual([field, 1]);
    }
    for (const [field, value] of [
      ['follows', { kind: 'reverses', id: 'x' }],
      ['pending', {}],
      ['residuals', []],
      ['rates', []],
    ] as const) {
      let reads = 0;
      const given = baseFields() as unknown as Record<string, unknown>;
      Object.defineProperty(given, field, {
        enumerable: true,
        get: () => {
          reads += 1;
          return value;
        },
      });
      expect(
        thrown(() => invoice(simpleAssessment(), given as unknown as InvoiceFields)),
      ).toBeInstanceOf(TypeError);
      expect(reads).toBe(1);
    }
  });
});

describe('what is refused', () => {
  it('names the side, the map, and the id', () => {
    expect(
      thrown(() => invoice(simpleAssessment(), baseFields({ as: 'other' as never }))).message,
    ).toBe("as must be 'seller' or 'buyer', got \"other\"");
    const missingLine = assessment({
      lines: [handLine('l1', '10.00'), handLine('l2', '0.00')],
      net: eur('10.00'),
      payable: eur('10.00'),
    });
    const lineError = thrown(() =>
      invoice(missingLine, baseFields({ net: { l1: 'income:sales' }, levies: {} })),
    );
    expect(lineError).toBeInstanceOf(RangeError);
    expect(lineError.message).toBe('net has no account for "l2"');

    const missingLevy = assessment({
      lines: [],
      totals: [handTotal('vat', '0.00')],
      net: eur('0.00'),
      payable: eur('0.00'),
    });
    const levyError = thrown(() => invoice(missingLevy, baseFields({ levies: {} })));
    expect(levyError).toBeInstanceOf(RangeError);
    expect(levyError.message).toBe('levies has no account for "vat"');
  });

  it('reads only own properties of the maps, including names on Object.prototype', () => {
    const weird = assessment({
      lines: [handLine('__proto__', '10.00'), handLine('constructor', '20.00')],
      totals: [handTotal('__proto__', '1.00'), handTotal('constructor', '2.00')],
      net: eur('30.00'),
      payable: eur('33.00'),
    });
    const net = JSON.parse('{"__proto__":"income:a","constructor":"income:b"}');
    const levies = JSON.parse('{"__proto__":"liabilities:a","constructor":"liabilities:b"}');
    expect(legsOf(invoice(weird, baseFields({ net, levies })))).toEqual([
      'assets:receivable 33.00 EUR',
      'income:a -10.00 EUR',
      'income:b -20.00 EUR',
      'liabilities:a -1.00 EUR',
      'liabilities:b -2.00 EUR',
    ]);

    const inherited = Object.create({ vat: 'liabilities:vat' });
    expect(
      thrown(() => invoice(simpleAssessment(), baseFields({ levies: inherited }))),
    ).toBeInstanceOf(RangeError);
    const inheritedNet = Object.create({ l1: 'income:sales' });
    expect(
      thrown(() => invoice(simpleAssessment(), baseFields({ net: inheritedNet }))),
    ).toBeInstanceOf(RangeError);
    const ownProto = Object.create(null);
    ownProto.l1 = 'income:sales';
    Object.defineProperty(ownProto, '__proto__', {
      value: 'income:other',
      enumerable: true,
    });
    expect(
      legsOf(
        invoice(
          simpleAssessment(),
          baseFields({ net: ownProto, levies: { vat: 'liabilities:vat' } }),
        ),
      ),
    ).toEqual([
      'assets:receivable 120.00 EUR',
      'income:sales -100.00 EUR',
      'liabilities:vat -20.00 EUR',
    ]);
  });

  it('refuses a fields argument that is not an object, and a mixed currency sum', () => {
    for (const given of [null, 5, [], 'x']) {
      expect(thrown(() => invoice(simpleAssessment(), given as never))).toBeInstanceOf(TypeError);
    }
    const mixed = assessment({
      lines: [
        { ...handLine('l1', '10.00'), net: eur('10.00') },
        { ...handLine('l2', '5.00', 'USD'), net: usd('5.00') },
      ],
      net: eur('10.00'),
      payable: eur('10.00'),
    });
    const error = thrown(() =>
      invoice(mixed, baseFields({ net: { l1: 'income:sales', l2: 'income:sales' }, levies: {} })),
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.name).toBe('CurrencyMismatchError');
    const zeroBadAccount = assessment({
      lines: [{ ...handLine('z', '0.00'), net: eur('0.00') }],
      net: eur('0.00'),
      payable: eur('0.00'),
    });
    expect(
      thrown(() => invoice(zeroBadAccount, baseFields({ net: { z: 'income:' }, levies: {} }))),
    ).toBeInstanceOf(RangeError);
    const zeroLevyBadAccount = assessment({
      totals: [handTotal('vat', '0.00')],
      net: eur('0.00'),
      payable: eur('0.00'),
    });
    expect(
      thrown(() => invoice(zeroLevyBadAccount, baseFields({ levies: { vat: 'liabilities:' } }))),
    ).toBeInstanceOf(RangeError);
  });

  it('does not read extra entries of either map, even invalid ones', () => {
    const fields = baseFields({
      net: {
        l1: 'income:sales',
        get extra(): never {
          throw new Error('mextra');
        },
      },
      levies: {
        vat: 'liabilities:vat',
        get unused(): never {
          throw new Error('munused');
        },
      },
    });
    expect(invoice(simpleAssessment(), fields)).toBeDefined();
  });

  it('checks the assessment’s shape but trusts its sums', () => {
    const bad = (given: unknown) =>
      thrown(() => invoice(given as Assessment, baseFields({ levies: {} })));
    expect(bad(null)).toBeInstanceOf(TypeError);
    expect(bad([])).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), lines: {} })).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), totals: {} })).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), conversions: {} })).toBeInstanceOf(TypeError);
    expect(
      bad({ ...simpleAssessment(), net: eur('100.00'), payable: eur('100.00'), adjustment: 5 }),
    ).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), lines: [null] })).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), lines: [{ id: 1, net: eur('1.00') }] })).toBeInstanceOf(
      TypeError,
    );
    expect(bad({ ...simpleAssessment(), lines: [{ id: 'l1', net: '1.00' }] })).toBeInstanceOf(
      TypeError,
    );
    expect(bad({ ...simpleAssessment(), totals: [null] })).toBeInstanceOf(TypeError);
    expect(bad({ ...simpleAssessment(), conversions: [null] })).toBeInstanceOf(TypeError);
    const nonExact = {
      ...simpleAssessment(),
      totals: [{ ...handTotal('vat', '20.00'), residual: '0/1' }],
    };
    expect(bad(nonExact)).toBeInstanceOf(TypeError);
    const unknownResidual = {
      ...simpleAssessment(),
      totals: [{ ...handTotal('vat', '20.00'), residual: new ExactMoney('XYZ', 1, 2) }],
    };
    expect(bad(unknownResidual)).toBeInstanceOf(RangeError);

    const unbalanced = saleAssessment();
    const error = thrown(() => invoice({ ...unbalanced, payable: eur('121.00') }, baseFields()));
    expect(error.name).toBe('UnbalancedTransactionError');
    expect(error).toBeInstanceOf(RangeError);
    expect(
      thrown(() => invoice({ ...unbalanced, payable: eur('121.00') }, baseFields({ as: 'buyer' })))
        .name,
    ).toBe('UnbalancedTransactionError');
  });

  it('refuses every field before returning undefined', () => {
    const zero = assessment({});
    const zeroFields = baseFields({ levies: {} });
    expect(invoice(zero, zeroFields)).toBeUndefined();
    const bad: [string, unknown][] = [
      ['as', 'other'],
      ['party', 'assets:'],
      ['net', 'income:'],
      ['levies', 'liabilities:vat'],
      ['rounding', 'income:'],
      ['id', ''],
      ['effective', '2026-02-30'],
      ['recorded', '2026-03-01'],
      ['key', ''],
      ['description', 5],
      ['metadata', { a: 5 }],
      ['extra', 1],
      ['follows', { kind: 'reverses', id: 'x' }],
      ['pending', {}],
      ['residuals', []],
      ['rates', []],
    ];
    for (const [field, value] of bad) {
      expect(
        thrown(() => invoice(zero, { ...zeroFields, [field]: value } as InvoiceFields)),
      ).toBeInstanceOf(Error);
    }
    const zeroBad: [string, unknown][] = [
      ['assessment net', { ...zero, net: '0.00' }],
      ['assessment adjustment', { ...zero, adjustment: 5 }],
      ['assessment payable', { ...zero, payable: null }],
      ['missing lines', { ...zero, lines: undefined }],
      ['missing totals', { ...zero, totals: undefined }],
      ['missing conversions', { ...zero, conversions: undefined }],
    ];
    for (const [name, given] of zeroBad) {
      expect([
        name,
        thrown(() => invoice(given as Assessment, zeroFields)) instanceof TypeError,
      ]).toEqual([name, true]);
    }
    const leftOut = ['as', 'party', 'net', 'levies', 'rounding', 'id', 'effective'] as const;
    for (const field of leftOut) {
      const given = { ...zeroFields } as Record<string, unknown>;
      delete given[field];
      expect(thrown(() => invoice(zero, given as unknown as InvoiceFields))).toBeInstanceOf(
        TypeError,
      );
    }
  });

  it('refuses rates that are not dates-bearing rates', () => {
    const rated = (rate: unknown) =>
      invoice(
        assessment({
          lines: [handLine('l1', '100.00')],
          totals: [],
          net: eur('100.00'),
          gross: eur('100.00'),
          payable: eur('100.00'),
          conversions: [{ rate }] as never,
        }),
        baseFields({ levies: {} }),
      );
    expect(thrown(() => rated(5))).toBeInstanceOf(TypeError);
    expect(thrown(() => rated({ from: 'EUR', to: 'USD', rate: '1.1' }))).toBeInstanceOf(TypeError);
    expect(
      thrown(() => rated({ toJSON: () => ({ from: 'EUR', to: 'EUR', rate: '1' }) })),
    ).toBeInstanceOf(RangeError);
    expect(
      thrown(() =>
        rated({ toJSON: () => ({ from: 'EUR', to: 'USD', rate: '1.1', asOf: '2026-02-30' }) }),
      ),
    ).toBeInstanceOf(RangeError);
  });
});

// --- random rules and documents ----------------------------------------------------------------

const MODES: Mode[] = ['halfEven', 'halfExpand', 'halfTrunc', 'expand', 'trunc'];
const ANY_PERCENT = [
  '0',
  '5',
  '7.5',
  '8.1',
  '10',
  '12.5',
  '20',
  '25',
  '-5',
  '-12.5',
  '-25',
  '-33.3',
  '50',
  '100',
];
const INCLUSIVE_PERCENT = ['0', '5', '7.5', '8.1', '10', '12.5', '20', '25', '-5', '-12.5'];

interface RandomCase {
  readonly rule: LevyRule;
  readonly document: LevyDocument;
  readonly netMap: Readonly<Record<string, string>>;
}

const randomCaseArbitrary: fc.Arbitrary<RandomCase> = fc
  .record({
    code: fc.constantFrom('EUR', 'JPY'),
    prices: fc.constantFrom('exclusive', 'inclusive'),
    level: fc.constantFrom('line', 'rate', 'document'),
    mode: fc.constantFrom(...MODES),
    own: fc.option(
      fc.record({
        at: fc.integer({ min: 0, max: 3 }),
        level: fc.constantFrom('line', 'rate'),
        scale: fc.option(fc.constant(0), { nil: undefined }),
        mode: fc.constantFrom(...MODES),
      }),
      { nil: undefined },
    ),
    payable: fc.option(
      fc.record({
        increment: fc.constantFrom(1, 5, 10, 25),
        mode: fc.constantFrom(...MODES),
      }),
      { nil: undefined },
    ),
    two: fc.boolean(),
    rateIndex: fc.integer({ min: 0, max: 2 }),
    levies: fc.array(
      fc.record({
        percent: fc.integer({ min: 0, max: 13 }),
        picks: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
      }),
      { minLength: 1, maxLength: 4 },
    ),
    lines: fc.array(
      fc.record({
        values: fc.array(fc.integer({ min: -20_000, max: 20_000 }), { minLength: 2, maxLength: 2 }),
        foreign: fc.array(fc.boolean(), { minLength: 2, maxLength: 2 }),
        names: fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }),
        netRight: fc.boolean(),
      }),
      { minLength: 1, maxLength: 4 },
    ),
  })
  .map((raw): RandomCase => {
    const code = raw.code;
    const other = code === 'EUR' ? 'JPY' : 'EUR';
    const amounts =
      raw.prices === 'inclusive' ? ['price'] : raw.two ? ['price', 'freight'] : ['price'];
    const levyIds = raw.levies.map((_, index) => `v${index}`);
    const ownAt =
      raw.prices === 'exclusive' &&
      raw.level !== 'document' &&
      raw.own !== undefined &&
      raw.own.at < raw.levies.length
        ? raw.own.at
        : -1;
    const levels = raw.levies.map((_, index) => (index === ownAt ? raw.own!.level : raw.level));
    const percents = raw.prices === 'inclusive' ? INCLUSIVE_PERCENT : ANY_PERCENT;
    const ruleLevies = raw.levies.map((levy, index) => {
      const candidates = [
        ...amounts,
        ...levyIds.slice(0, index).filter((_, earlier) => levels[earlier] !== 'document'),
      ];
      let selected = candidates.filter((_, at) => levy.picks[at % 8]);
      if (raw.prices === 'inclusive' && !selected.includes('price')) {
        selected = ['price', ...selected];
      }
      if (selected.length === 0) {
        selected = [...amounts];
      }
      const item: Record<string, unknown> = {
        id: levyIds[index],
        rate: { percent: percents[levy.percent % percents.length] },
        base: selected,
      };
      if (index === ownAt) {
        item['rounding'] = {
          level: raw.own!.level,
          ...(raw.own!.scale === 0 ? { scale: 0 } : {}),
          mode: raw.own!.mode,
        };
      }
      return item;
    });
    const rule = levyRule({
      currency: code,
      prices: raw.prices,
      amounts,
      levies: ruleLevies,
      rounding: { level: raw.level, mode: raw.mode },
      ...(raw.payable === undefined
        ? {}
        : { payable: { increment: raw.payable.increment, mode: raw.payable.mode } }),
    } as unknown as LevyRule);

    const rateText =
      code === 'EUR'
        ? ['0.0062', '0.01', '0.006'][raw.rateIndex]!
        : ['160', '150', '1.5'][raw.rateIndex]!;
    const rate = exchangeRate(other, code, rateText);
    const lines = raw.lines.map((line, index) => {
      const lineAmounts: Record<string, Money> = {};
      for (const [at, name] of amounts.entries()) {
        const currency = line.foreign[at] ? other : code;
        lineAmounts[name] = fromMinor(BigInt(line.values[at]!), currency);
      }
      return {
        id: `line${index}`,
        amounts: lineAmounts,
        levies: index === 0 ? levyIds : levyIds.filter((_, at) => line.names[at]),
      };
    });
    return {
      rule,
      document: { lines, rates: [rate] },
      netMap: Object.fromEntries(
        raw.lines.map((line, index) => [`line${index}`, line.netRight ? 'income:a' : 'income:b']),
      ),
    };
  });

const zeroExact = (currency: string) => new ExactMoney(currency, 0n, 1n);
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonical).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

/** The design's text, applied to an assessment: legs, notes and rates, or nothing. */
function modelInvoice(a: Assessment, fields: InvoiceFields) {
  const seller = fields.as === 'seller';
  const nets: { account: string; amount: Money }[] = [];
  if (typeof fields.net === 'string') {
    let sum: Money | undefined;
    for (const line of a.lines) {
      sum = sum === undefined ? line.net : sum.add(line.net);
    }
    if (sum !== undefined && sum.minor !== 0) {
      nets.push({ account: fields.net, amount: sum });
    }
  } else {
    const sums = new Map<string, Money>();
    for (const line of a.lines) {
      const account = fields.net[line.id]!;
      const held = sums.get(account);
      sums.set(account, held === undefined ? line.net : held.add(line.net));
    }
    for (const [account, amount] of sums) {
      if (amount.minor !== 0) {
        nets.push({ account, amount });
      }
    }
  }
  const legs: { account: string; amount: Money }[] = [];
  const push = (account: string, amount: Money) => {
    const signed = seller ? amount : amount.negate();
    if (signed.minor !== 0) {
      legs.push({ account, amount: signed });
    }
  };
  push(fields.party, a.payable);
  for (const { account, amount } of nets) {
    push(account, amount.negate());
  }
  for (const total of a.totals) {
    push(fields.levies[total.id]!, total.amount.negate());
  }
  push(fields.rounding, a.adjustment.negate());
  const residuals: { on: string; account: string; amount: ExactMoney }[] = [];
  for (const total of a.totals) {
    if (!total.residual.isZero()) {
      residuals.push({
        on: fields.levies[total.id]!,
        account: fields.rounding,
        amount: seller ? total.residual.negate() : total.residual,
      });
    }
  }
  const seen = new Set<string>();
  const rates: unknown[] = [];
  for (const conversion of a.conversions) {
    const json = conversion.rate.toJSON();
    const text = canonical(json);
    if (!seen.has(text)) {
      seen.add(text);
      rates.push(json);
    }
  }
  if (legs.length === 0 && residuals.length === 0) {
    return undefined;
  }
  return { legs, residuals, rates: rates.length === 0 ? undefined : rates };
}

const showRates = (rates: readonly unknown[] | undefined) =>
  rates === undefined ? undefined : rates.map(canonical);
const showNotes = (
  notes: readonly { on: string; account: string; amount: ExactMoney }[] | undefined,
) =>
  (notes ?? []).map(
    (note) =>
      `${note.on} ${note.account} ${note.amount.num}/${note.amount.den} ${note.amount.currency}`,
  );
const showLegs = (legs: readonly { account: string; amount: Money }[] | undefined) =>
  legs?.map((leg) => `${leg.account} ${leg.amount}`);

function expectInvoice(
  actual: ReturnType<typeof invoice>,
  expected: ReturnType<typeof modelInvoice>,
) {
  if (expected === undefined) {
    expect(actual).toBeUndefined();
    return;
  }
  expect(actual).toBeDefined();
  expect(showLegs(actual!.legs)).toEqual(showLegs(expected.legs));
  expect(showNotes(actual!.residuals)).toEqual(showNotes(expected.residuals));
  expect(showRates(actual!.rates)).toEqual(showRates(expected.rates));
}

function legsBalance(entry: NonNullable<ReturnType<typeof invoice>>): boolean {
  const sums = new Map<string, ExactMoney>();
  for (const leg of entry.legs) {
    const held = sums.get(leg.amount.currency) ?? zeroExact(leg.amount.currency);
    sums.set(leg.amount.currency, held.add(leg.amount));
  }
  return [...sums.values()].every((sum) => sum.isZero());
}

function negateDocument(document: LevyDocument): LevyDocument {
  return {
    ...(document.rates === undefined ? {} : { rates: document.rates }),
    lines: document.lines.map((line) => ({
      ...line,
      amounts: Object.fromEntries(
        Object.entries(line.amounts).map(([name, amount]) => [name, amount.negate()]),
      ),
    })),
  };
}

describe('random rules and documents', () => {
  it('agree with the model, and keep the relations between their postings', () => {
    const counted = {
      legsZero: 0,
      mirror: 0,
      credit: 0,
      taxExact: 0,
      netSum: 0,
      notes: 0,
      rates: 0,
    };
    fc.assert(
      fc.property(randomCaseArbitrary, ({ rule, document, netMap }) => {
        const a = assess(rule, document);
        const accounts = (levies: Record<string, string>): InvoiceFields => ({
          as: 'seller',
          party: 'assets:party',
          net: 'income:all',
          levies,
          rounding: 'income:rounding',
          id: 'inv-1',
          effective: '2026-03-01',
        });
        const levyAccounts = Object.fromEntries(
          a.totals.map((total) => [total.id, `tax:${total.id}`]),
        );
        const seller = invoice(a, accounts(levyAccounts));
        const buyer = invoice(a, { ...accounts(levyAccounts), as: 'buyer' });
        const sellerMap = invoice(a, { ...accounts(levyAccounts), net: netMap });
        const buyerMap = invoice(a, { ...accounts(levyAccounts), as: 'buyer', net: netMap });

        expectInvoice(seller, modelInvoice(a, accounts(levyAccounts)));
        expectInvoice(buyer, modelInvoice(a, { ...accounts(levyAccounts), as: 'buyer' }));
        expectInvoice(sellerMap, modelInvoice(a, { ...accounts(levyAccounts), net: netMap }));
        expectInvoice(
          buyerMap,
          modelInvoice(a, { ...accounts(levyAccounts), as: 'buyer', net: netMap }),
        );

        if (seller !== undefined) {
          expect(legsBalance(seller)).toBe(true);
          counted.legsZero += 1;
          if ((seller.residuals ?? []).length > 0) {
            counted.notes += 1;
          }
          if ((seller.rates ?? []).length > 0) {
            counted.rates += 1;
          }
        }
        if (buyer !== undefined) {
          expect(legsBalance(buyer)).toBe(true);
          counted.legsZero += 1;
        }
        if (seller !== undefined || buyer !== undefined) {
          expect(showLegs(buyer?.legs)).toEqual(
            showLegs(
              seller?.legs.map((leg) => ({ account: leg.account, amount: leg.amount.negate() })),
            ),
          );
          expect(showNotes(buyer?.residuals)).toEqual(
            showNotes(
              seller?.residuals?.map((note) => ({
                on: note.on,
                account: note.account,
                amount: note.amount.negate(),
              })),
            ),
          );
          expect(showRates(buyer?.rates)).toEqual(showRates(seller?.rates));
          counted.mirror += 1;
        }

        const creditAssessment = assess(rule, negateDocument(document));
        const credit = invoice(creditAssessment, accounts(levyAccounts));
        if (seller !== undefined || credit !== undefined) {
          expect(credit === undefined).toBe(seller === undefined);
          expect(showLegs(credit?.legs)).toEqual(
            showLegs(
              seller?.legs.map((leg) => ({ account: leg.account, amount: leg.amount.negate() })),
            ),
          );
          expect(showNotes(credit?.residuals)).toEqual(
            showNotes(
              seller?.residuals?.map((note) => ({
                on: note.on,
                account: note.account,
                amount: note.amount.negate(),
              })),
            ),
          );
          expect(showRates(credit?.rates)).toEqual(showRates(seller?.rates));
          counted.credit += 1;
        }

        for (const [side, entry, sign] of [
          ['seller', seller, 1],
          ['buyer', buyer, -1],
        ] as const) {
          if (entry === undefined) {
            continue;
          }
          for (const total of a.totals) {
            const account = levyAccounts[total.id]!;
            let sum = zeroExact(total.exact.currency);
            for (const leg of entry.legs) {
              if (leg.account === account) {
                sum = sum.add(leg.amount);
              }
            }
            for (const note of entry.residuals ?? []) {
              if (note.on === account) {
                sum = sum.add(note.amount);
              }
            }
            const target = sign === 1 ? total.exact.negate() : total.exact;
            expect([side, sum.equals(target)]).toEqual([side, true]);
            counted.taxExact += 1;
          }
        }

        if (seller !== undefined || sellerMap !== undefined) {
          const netAccounts = new Set(Object.values(netMap));
          let fromMap = zeroExact(seller?.legs[0]?.amount.currency ?? 'EUR');
          if (sellerMap !== undefined) {
            fromMap = zeroExact(sellerMap.legs[0]?.amount.currency ?? 'EUR');
            for (const leg of sellerMap.legs) {
              if (netAccounts.has(leg.account)) {
                fromMap = fromMap.add(leg.amount);
              }
            }
          }
          let fromSingle = zeroExact(seller?.legs[0]?.amount.currency ?? 'EUR');
          for (const leg of seller?.legs ?? []) {
            if (leg.account === 'income:all') {
              fromSingle = fromSingle.add(leg.amount);
            }
          }
          expect(fromMap.equals(fromSingle)).toBe(true);
          counted.netSum += 1;
        }
      }),
      { seed: SEED, numRuns: runs(1000) },
    );
    for (const count of Object.values(counted)) {
      expect(count).toBeGreaterThan(runs(50));
    }
  });
});

describe('time', () => {
  const size = 100_000;
  const one = eur('1.00');
  const lines = () =>
    Array.from({ length: size }, (_, index) => ({ id: `l${index}`, net: one })) as never;
  const fields = (more: Partial<InvoiceFields>) =>
    ({
      as: 'seller',
      party: 'assets:party',
      net: 'income:all',
      levies: {},
      rounding: 'income:rounding',
      id: 'inv-1',
      effective: '2026-03-01',
      ...more,
    }) as InvoiceFields;

  it('is in proportion to the lines, the conversions and the levies', () => {
    const shapes: [string, () => ReturnType<typeof invoice>][] = [
      [
        '100,000 lines on one account',
        () =>
          invoice(
            assessment({
              lines: lines(),
              net: fromMinor(size * 100, 'EUR'),
              payable: fromMinor(size * 100, 'EUR'),
            }),
            fields({}),
          ),
      ],
      [
        '100,000 lines, an account each',
        () => {
          const map = Object.fromEntries(
            Array.from({ length: size }, (_, index) => [`l${index}`, `income:${index}`]),
          );
          return invoice(
            assessment({
              lines: lines(),
              net: fromMinor(size * 100, 'EUR'),
              payable: fromMinor(size * 100, 'EUR'),
            }),
            fields({ net: map }),
          );
        },
      ],
      [
        '100,000 conversions, one rate',
        () => {
          const rate = exchangeRate('EUR', 'USD', '1.08');
          return invoice(
            assessment({
              lines: [{ id: 'l1', net: eur('10.00') }] as never,
              net: eur('10.00'),
              payable: eur('10.00'),
              conversions: Array.from({ length: size }, () => ({ rate })) as never,
            }),
            fields({ net: 'income:all' }),
          );
        },
      ],
      [
        '100,000 conversions, a rate each',
        () => {
          const conversions = Array.from({ length: size }, (_, index) => ({
            rate: {
              toJSON: () => ({ from: 'EUR', to: 'USD', rate: String(index + 1) }),
            },
          }));
          return invoice(
            assessment({
              lines: [{ id: 'l1', net: eur('10.00') }] as never,
              net: eur('10.00'),
              payable: eur('10.00'),
              conversions: conversions as never,
            }),
            fields({ net: 'income:all' }),
          );
        },
      ],
      [
        '1,000 levies',
        () => {
          const totals = Array.from({ length: 1000 }, (_, index) =>
            handTotal(`v${index}`, '0.01', '0/1'),
          );
          const levies = Object.fromEntries(
            Array.from({ length: 1000 }, (_, index) => [`v${index}`, `liabilities:${index}`]),
          );
          return invoice(
            assessment({
              lines: [{ id: 'l1', net: eur('10.00') }] as never,
              totals: totals as never,
              net: eur('10.00'),
              payable: eur('20.00'),
            }),
            fields({ net: 'income:all', levies }),
          );
        },
      ],
    ];
    for (const [name, run] of shapes) {
      const start = performance.now();
      const result = run();
      const taken = performance.now() - start;
      expect([name, result === undefined]).toEqual([name, false]);
      expect(taken).toBeLessThan(20_000);
    }
  }, 120_000);
});
