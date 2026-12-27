// What @ducatjs/money/ledger refuses, on hand-built JavaScript values as much as typed ones: the
// design (docs/explanation/ledger-design.md) says which error, clause by clause.
import { describe, expect, it, vi } from 'vitest';
import { credit, debit, transaction, UnbalancedTransactionError } from '../src/entries/ledger.js';
import { transactionFromJSON, transactionToJSON } from '../src/entries/ledger.js';
import { exchange, settle } from '../src/entries/ledger.js';
import { revalue } from '../src/entries/revalue.js';
import { buy, output, sell } from '../src/entries/utxo.js';
import { money } from '../src/index.js';
import { exchangeRate } from '../src/convert.js';
import { exact } from '../src/exact.js';

// the functions as a JavaScript caller sees them
const build = transaction as (legs: unknown, fields: unknown) => unknown;
const dr = debit as (account: unknown, amount: unknown) => unknown;
const cr = credit as (account: unknown, amount: unknown) => unknown;
const read = transactionFromJSON as (json: unknown) => unknown;
const write = transactionToJSON as (t: unknown) => unknown;

const eur = (amount: string) => money(amount, 'EUR');
const legs = () => [debit('assets:bank', eur('1')), credit('income:sales', eur('1'))];
const fields = { id: 't1', effective: '2026-03-01' };

/**
 * The class of what `run` throws, exactly: an UnbalancedTransactionError is a RangeError and mustn't
 * pass as one.
 */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return (error as Error).constructor;
  }
  return undefined;
}

describe('debit and credit', () => {
  it('give one signed amount', () => {
    expect(String(debit('a', eur('2.50')).amount)).toBe('2.50 EUR');
    expect(String(credit('a', eur('2.50')).amount)).toBe('-2.50 EUR');
    expect(String(credit('a', money(2n ** 70n, 'EUR')).amount)).toBe(`-${2n ** 70n}.00 EUR`);
  });

  it.each([dr, cr])('refuse zero, a negative amount and a bad account (RangeError)', (side) => {
    expect(thrownBy(() => side('a', eur('0')))).toBe(RangeError);
    expect(thrownBy(() => side('a', eur('-1')))).toBe(RangeError);
    expect(thrownBy(() => side('a', eur('-0.00')))).toBe(RangeError);
    expect(thrownBy(() => side('a:', eur('1')))).toBe(RangeError);
  });

  it.each([dr, cr])('refuse what is not Money or not a string (TypeError)', (side) => {
    for (const amount of [undefined, null, 1, '1', {}, { currency: 'EUR', minor: 1, scale: 2 }]) {
      expect(thrownBy(() => side('a', amount))).toBe(TypeError);
    }
    for (const account of [undefined, null, 1, ['a'], new String('a')]) {
      expect(thrownBy(() => side(account, eur('1')))).toBe(TypeError);
    }
  });
});

describe('transaction() refuses the legs', () => {
  it('when there are none (RangeError) or they are no array (TypeError)', () => {
    expect(thrownBy(() => build([], fields))).toBe(RangeError);
    for (const bad of [undefined, null, {}, 'legs', new Set(legs()), { length: 0 }]) {
      expect(thrownBy(() => build(bad, fields))).toBe(TypeError);
    }
  });

  it('reads the length and each index once, never the iterator', () => {
    class Hidden extends Array<unknown> {
      override *[Symbol.iterator](): ArrayIterator<unknown> {}
    }
    const hidden = Hidden.from({ length: 2 }, (_, index) => legs()[index]);
    expect((build(hidden, fields) as { legs: unknown[] }).legs).toHaveLength(2);

    // the length grows after the first read, or drops to nothing
    for (const [first, later, count] of [
      [2, 0, 2],
      [0, 2, 0],
    ] as const) {
      let reads = 0;
      const shifting = new Proxy(legs(), {
        get: (target, name) =>
          name === 'length' ? (reads++ === 0 ? first : later) : Reflect.get(target, name),
      });
      if (count === 0) {
        expect(thrownBy(() => build(shifting, fields))).toBe(RangeError);
      } else {
        expect((build(shifting, fields) as { legs: unknown[] }).legs).toHaveLength(count);
      }
      expect(reads).toBe(1);
    }
  });

  it('when there is no index to read (RangeError)', () => {
    const empty = new Proxy(legs(), {
      get: (target, name) => (name === 'length' ? 'many' : Reflect.get(target, name)),
    });
    expect(thrownBy(() => build(empty, fields))).toBe(RangeError);
  });

  it('when a leg is no object (TypeError), a hole included', () => {
    const [a, b] = legs();
    const array = Object.assign([], a);
    const callable = Object.assign(() => 0, a);
    for (const bad of [undefined, null, 1, 'leg', [], () => a, array, callable]) {
      expect(thrownBy(() => build([a, b, bad], fields))).toBe(TypeError);
    }
    const holed = [a, b];
    holed.length = 3;
    expect(thrownBy(() => build(holed, fields))).toBe(TypeError);
  });

  it('when an amount is not Money (TypeError)', () => {
    for (const amount of [undefined, null, 1, '1.00', eur('1').toJSON()]) {
      expect(thrownBy(() => build([{ account: 'a', amount }], fields))).toBe(TypeError);
    }
  });

  // bun test has no resetModules
  it.skipIf(typeof vi.resetModules !== 'function')(
    'the Money of a second copy of ducat (TypeError)',
    async () => {
      vi.resetModules();
      const copy = await import('../src/index.js');
      vi.resetModules();
      const amount = copy.fromMinor(100, 'EUR');
      expect(amount.constructor).not.toBe(eur('1').constructor);
      expect(thrownBy(() => build([{ account: 'a', amount }], fields))).toBe(TypeError);
      expect(thrownBy(() => dr('a', amount))).toBe(TypeError);
    },
  );

  it('when an amount is zero (RangeError)', () => {
    const zero = { account: 'a', amount: eur('0') };
    expect(thrownBy(() => build([...legs(), zero], fields))).toBe(RangeError);
  });

  it('when a JavaScript caller has broken a Money', () => {
    const broken = eur('1') as unknown as Record<string, unknown>;
    broken.minor = 1.5;
    expect(thrownBy(() => build([{ account: 'a', amount: broken }], fields))).toBe(RangeError);
    broken.minor = '100';
    expect(thrownBy(() => build([{ account: 'a', amount: broken }], fields))).toBe(TypeError);
    broken.minor = 100;
    broken.currency = 'XQZ';
    expect(thrownBy(() => build([{ account: 'a', amount: broken }], fields))).toBe(RangeError);
  });

  it.each([
    '',
    ':',
    'a:',
    ':a',
    'a::b',
    ' a',
    'a ',
    'a: b',
    'a :b',
    'a\n:b',
    '\u00a0a',
    'a:\ufeff',
  ])('when the account name is %j (RangeError)', (account) => {
    expect(thrownBy(() => build([{ account, amount: eur('1') }], fields))).toBe(RangeError);
  });

  it('when the account is not a string (TypeError)', () => {
    for (const account of [undefined, null, 7, ['a'], new String('a')]) {
      expect(thrownBy(() => build([{ account, amount: eur('1') }], fields))).toBe(TypeError);
    }
  });

  it('when a leg has an unknown field (TypeError), own or inherited', () => {
    const [a, b] = legs();
    for (const extra of ['output', 'book', 'pending', '__proto__']) {
      const leg = { ...a };
      Object.defineProperty(leg, extra, { value: 1, enumerable: true });
      expect(thrownBy(() => build([leg, b], fields))).toBe(TypeError);
    }
    const inherited = Object.assign(Object.create({ spends: 'x' }) as object, a);
    expect(thrownBy(() => build([inherited, b], fields))).toBe(TypeError);
  });
});

describe('transaction() refuses the fields', () => {
  it('when they are no object (TypeError), even with every field', () => {
    const array = Object.assign([], fields);
    const callable = Object.assign(() => 0, fields);
    for (const bad of [undefined, null, 'id', 1, [], () => fields, array, callable]) {
      expect(thrownBy(() => build(legs(), bad))).toBe(TypeError);
    }
  });

  it.each(['supports', 'Key', 'pending', 'legs', 'Id'])(
    'when %s is there: an unknown field (TypeError)',
    (name) => {
      expect(thrownBy(() => build(legs(), { ...fields, [name]: 'x' }))).toBe(TypeError);
      expect(
        thrownBy(() => build(legs(), Object.assign(Object.create({ [name]: 'x' }), fields))),
      ).toBe(TypeError);
    },
  );

  it('when an unknown one is inherited from an object with no prototype (TypeError)', () => {
    const base = Object.assign(Object.create(null) as object, { pending: true });
    const given = Object.assign(Object.create(base) as object, fields);
    expect(thrownBy(() => build(legs(), given))).toBe(TypeError);
  });

  it('when an unknown one is inherited from a base that has its own hasOwnProperty (TypeError)', () => {
    const base = { pending: true, hasOwnProperty: () => false };
    const given = Object.assign(Object.create(base) as object, fields);
    expect(thrownBy(() => build(legs(), given))).toBe(TypeError);
  });

  it.each(['id', 'effective'])('when %s is missing or no string (TypeError)', (name) => {
    for (const bad of [undefined, null, 1, {}, new Date()]) {
      expect(thrownBy(() => build(legs(), { ...fields, [name]: bad }))).toBe(TypeError);
    }
  });

  it('when recorded, description or metadata has the wrong type (TypeError)', () => {
    for (const bad of [null, 1, {}, new Date()]) {
      expect(thrownBy(() => build(legs(), { ...fields, recorded: bad }))).toBe(TypeError);
      if (typeof bad !== 'object' || bad === null) {
        expect(thrownBy(() => build(legs(), { ...fields, description: bad }))).toBe(TypeError);
      }
    }
    for (const bad of [
      null,
      1,
      'a=b',
      [],
      new Map([['a', 'b']]),
      new Date(),
      new (class Row {
        a = 'b';
      })(),
    ]) {
      expect(thrownBy(() => build(legs(), { ...fields, metadata: bad }))).toBe(TypeError);
    }
    for (const bad of [null, 1, {}, ['x']]) {
      expect(thrownBy(() => build(legs(), { ...fields, metadata: { a: bad } }))).toBe(TypeError);
    }
  });

  it('when the id is empty (RangeError)', () => {
    expect(thrownBy(() => build(legs(), { ...fields, id: '' }))).toBe(RangeError);
  });

  it.each([
    '',
    '2026-3-01',
    '2026-03-01 ',
    '2026-03-01T00:00:00.000Z',
    '2026-02-30',
    '2026-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-04-31',
    '+002026-03-01',
    '+010000-01-01',
    '20260301',
  ])('when the effective date is %j (RangeError)', (effective) => {
    expect(thrownBy(() => build(legs(), { ...fields, effective }))).toBe(RangeError);
  });

  it.each([
    '',
    '2026-03-01',
    '2026-03-01T09:30:00Z',
    '2026-03-01T09:30:00.000',
    '2026-03-01T09:30:00.000+00:00',
    '2026-03-01t09:30:00.000z',
    '2026-03-01T24:00:00.000Z',
    '2026-03-01T09:60:00.000Z',
    '2026-03-01T23:59:60.000Z',
    '2026-02-30T09:30:00.000Z',
    '+010000-01-01T00:00:00.000Z',
  ])('when the recorded time is %j (RangeError)', (recorded) => {
    expect(thrownBy(() => build(legs(), { ...fields, recorded }))).toBe(RangeError);
  });
});

describe('a builder that writes follows and pending itself', () => {
  const inEur = (n: string) => money(n, 'EUR');
  const usd = (n: string) => money(n, 'USD');
  const head = { id: 't', effective: '2026-03-02' };
  const lot = output(debit('assets:shares', usd('10'), inEur('9')));
  const builders: [string, object, (about: never) => unknown][] = [
    [
      'exchange',
      {
        from: 'a:eur',
        to: 'a:usd',
        trading: 'equity:trading',
        account: 'income:rounding',
        amount: inEur('10'),
        rate: exchangeRate('EUR', 'USD', '1.1'),
        ...head,
      },
      exchange,
    ],
    [
      'settle',
      {
        carried: exact(usd('2')),
        on: 'assets:bank',
        account: 'income:rounding',
        ...head,
      },
      (about) => settle(about)!.transaction,
    ],
    [
      'revalue',
      {
        balances: [{ account: 'assets:bank:usd', quantity: usd('100'), book: inEur('92') }],
        rates: [exchangeRate('USD', 'EUR', '0.95')],
        gain: 'income:fx',
        ...head,
      },
      revalue,
    ],
    [
      'buy',
      {
        to: 'assets:shares',
        from: 'assets:bank',
        trading: 'equity:trading',
        amount: usd('10'),
        cost: inEur('9'),
        ...head,
      },
      buy,
    ],
    [
      'sell',
      {
        lots: [{ ...lot, output: undefined, id: 'b:0', effective: '2026-03-01' }],
        amount: usd('10'),
        to: 'assets:bank',
        trading: 'equity:trading',
        proceeds: inEur('10'),
        gain: 'income:gains',
        ...head,
      },
      sell,
    ],
  ];

  it.each(builders)('%s() reads a refused field once', (_name, about, builder) => {
    for (const [field, later] of [
      ['follows', { kind: 'reverses', id: 'x' }],
      ['pending', {}],
    ] as const) {
      let reads = 0;
      const given = Object.defineProperty({ ...about }, field, {
        enumerable: true,
        get: () => (reads++ === 0 ? undefined : later),
      });
      expect(builder(given as never)).not.toHaveProperty(field);
      expect(reads).toBe(1);
    }
  });
});

describe('an unbalanced transaction', () => {
  it('names every non-zero sum in the order the currencies first appear', () => {
    const run = () =>
      transaction(
        [
          debit('a', money('2', 'USD')),
          debit('a', eur('1')),
          debit('a', money('5', 'JPY')),
          credit('b', money('2.5', 'USD', { scale: 3 })),
          credit('b', money('5', 'JPY')),
        ],
        fields,
      );
    expect(run).toThrow(UnbalancedTransactionError);
    expect(run).toThrow(RangeError);
    expect(run).toThrow('Unbalanced transaction: USD -0.500, EUR 1.00');
    try {
      run();
    } catch (error) {
      const { imbalances, name } = error as UnbalancedTransactionError;
      expect(name).toBe('UnbalancedTransactionError');
      expect(imbalances.map(String)).toEqual(['-0.500 USD', '1.00 EUR']);
      expect(Object.isFrozen(imbalances)).toBe(true);
      expect(Object.isFrozen(imbalances[0])).toBe(true);
    }
  });
});

const json = () => ({
  version: 1,
  ...fields,
  legs: [
    { account: 'a', amount: { amount: '1.00', currency: 'EUR' } },
    { account: 'b', amount: { amount: '-1.00', currency: 'EUR' } },
  ],
});
const withAmount = (amount: unknown) => {
  const value = json();
  return { ...value, legs: [{ account: 'a', amount }, value.legs[1]] };
};

describe('transactionFromJSON refuses', () => {
  it('reads the unchanged value', () => {
    expect(() => read(json())).not.toThrow();
    expect(() => read(JSON.stringify(json()))).not.toThrow();
  });

  it('an array or a function with every field (TypeError)', () => {
    for (const bad of [Object.assign([], json()), Object.assign(() => 0, json())]) {
      expect(thrownBy(() => read(bad))).toBe(TypeError);
    }
    const amount = Object.assign([], json().legs[0]!.amount);
    expect(thrownBy(() => read(withAmount(amount)))).toBe(TypeError);
  });

  it('what is not JSON (SyntaxError) and what is no object (TypeError)', () => {
    expect(thrownBy(() => read('{'))).toBe(SyntaxError);
    for (const bad of [
      undefined,
      null,
      1,
      [],
      '"x"',
      'null',
      '[]',
      JSON.stringify(JSON.stringify(json())),
    ]) {
      expect(thrownBy(() => read(bad))).toBe(TypeError);
    }
  });

  it('another version (RangeError), before anything else in the value', () => {
    for (const version of [0, 2, 1.5, -1]) {
      expect(thrownBy(() => read({ ...json(), version }))).toBe(RangeError);
      expect(thrownBy(() => read({ version, entries: [] }))).toBe(RangeError);
    }
    for (const version of [undefined, null, '1', true]) {
      expect(thrownBy(() => read({ ...json(), version }))).toBe(TypeError);
    }
  });

  it('an unknown field at any level (TypeError)', () => {
    const value = json();
    const [a, b] = value.legs;
    expect(thrownBy(() => read({ ...value, pending: true }))).toBe(TypeError);
    expect(
      thrownBy(() => read({ ...value, follows: { kind: 'reverses', id: 'x', note: 'n' } })),
    ).toBe(TypeError);
    expect(thrownBy(() => read({ ...value, legs: [{ ...a, book: null }, b] }))).toBe(TypeError);
    expect(thrownBy(() => read(withAmount({ ...a!.amount, scale: 2 })))).toBe(TypeError);
    expect(thrownBy(() => read(JSON.stringify(value).replace('{', '{"__proto__":1,')))).toBe(
      TypeError,
    );
  });

  it('a wrong type or shape (TypeError), null included', () => {
    for (const name of ['id', 'effective', 'recorded', 'description', 'metadata', 'legs']) {
      expect(thrownBy(() => read({ ...json(), [name]: null }))).toBe(TypeError);
    }
    for (const amount of [
      null,
      '1.00 EUR',
      1,
      [],
      {},
      { amount: 1, currency: 'EUR' },
      { amount: '1' },
    ]) {
      expect(thrownBy(() => read(withAmount(amount)))).toBe(TypeError);
    }
    expect(thrownBy(() => read(withAmount(eur('1'))))).toBe(TypeError);
  });

  it('a bad value (RangeError), and amount text that money() refuses', () => {
    expect(thrownBy(() => read({ ...json(), id: '' }))).toBe(RangeError);
    expect(thrownBy(() => read({ ...json(), effective: '2026-02-30' }))).toBe(RangeError);
    expect(thrownBy(() => read({ ...json(), legs: [] }))).toBe(RangeError);
    expect(thrownBy(() => read(withAmount({ amount: '0.00', currency: 'EUR' })))).toBe(RangeError);
    expect(thrownBy(() => read(withAmount({ amount: '1.00', currency: 'XQZ' })))).toBe(RangeError);
    expect(thrownBy(() => read(withAmount({ amount: '1e-2000', currency: 'EUR' })))).toBe(
      RangeError,
    );
    expect(thrownBy(() => read(withAmount({ amount: '2', currency: 'EUR' })))).toBe(
      UnbalancedTransactionError,
    );
    for (const amount of ['', 'x', '1,00', ' 1', '.5']) {
      expect(thrownBy(() => read(withAmount({ amount, currency: 'EUR' })))).toBe(SyntaxError);
    }
  });
});

describe('transactionToJSON applies the rules to what it is given', () => {
  it('refuses a hand-built value that breaks one', () => {
    const t = transaction(legs(), fields);
    expect(() => write(t)).not.toThrow();
    expect(thrownBy(() => write({ ...t, pending: true }))).toBe(TypeError);
    expect(thrownBy(() => write({ ...t, legs: [t.legs[0]] }))).toBe(UnbalancedTransactionError);
    expect(thrownBy(() => write({ ...t, id: '' }))).toBe(RangeError);
    expect(thrownBy(() => write(null))).toBe(TypeError);
  });
});
