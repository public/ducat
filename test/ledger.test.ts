// What @ducatjs/money/ledger builds and reads back.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  credit,
  debit,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  UnbalancedTransactionError,
  type Leg,
  type TransactionFields,
} from '../src/entries/ledger.js';
import { bag, exchangeRate, exact, format, fromMinor, money } from '../src/plugins/all.js';

const eur = (amount: string) => money(amount, 'EUR');
const fields = { id: 't1', effective: '2026-03-01' };
const legs = () => [debit('assets:bank', eur('1')), credit('income:sales', eur('1'))];

describe('a transaction', () => {
  it('has an unbalanced error that copies the sums it is given', () => {
    const given = [eur('1')];
    const error = new UnbalancedTransactionError(given);
    given.push(eur('2'));
    expect(error.imbalances).toHaveLength(1);
    expect(Object.isFrozen(given)).toBe(false);
  });

  it('keeps its legs, their scales and its fields', () => {
    const t = transaction(
      [
        debit('a', money('1.005', 'EUR', { scale: 3 })),
        credit('b', eur('1')),
        credit('b', money('0.005', 'EUR', { scale: 3 })),
      ],
      { ...fields, recorded: '2024-02-29T23:59:59.999Z', description: 'd', metadata: { k: '' } },
    );
    expect(t.legs.map((leg) => `${leg.account} ${leg.amount}`)).toEqual([
      'a 1.005 EUR',
      'b -1.00 EUR',
      'b -0.005 EUR',
    ]);
    expect(t).toMatchObject({ id: 't1', description: 'd', metadata: { k: '' } });
  });

  it('leaves out what is absent, undefined, or an empty description or metadata', () => {
    for (const extra of [
      {},
      { recorded: undefined, description: '', metadata: {} },
      { metadata: { a: undefined }, key: undefined, follows: undefined },
    ]) {
      const t = transaction(legs(), { ...fields, ...extra } as TransactionFields);
      expect(Object.keys(t).sort()).toEqual(['effective', 'id', 'legs']);
    }
  });

  it('is a copy, frozen at every depth', () => {
    const metadata = { a: 'b' };
    const amount = eur('1');
    const input = [
      { account: 'a', amount },
      { account: 'b', amount: eur('-1') },
    ];
    const given = { ...fields, metadata };
    const t = transaction(input, given);

    metadata.a = 'changed';
    given.id = 'changed';
    input[0]!.account = 'changed';
    (amount as unknown as { minor: number }).minor = 5;
    input.pop();
    expect(t.id).toBe('t1');
    expect(t.metadata).toEqual({ a: 'b' });
    expect(t.legs.map((leg) => `${leg.account} ${leg.amount}`)).toEqual([
      'a 1.00 EUR',
      'b -1.00 EUR',
    ]);

    for (const value of [t, t.legs, t.metadata, ...t.legs, ...t.legs.map((leg) => leg.amount)]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(Object.isFrozen(amount)).toBe(false);
    expect(Object.isFrozen(given)).toBe(false);
    expect(Object.isFrozen(input[0])).toBe(false);
  });

  it('has Money that every operation still works on', () => {
    const amount = transaction(legs(), fields).legs[0]!.amount;
    expect(String(amount.add(eur('2')).subtract(eur('1')).multiply('1.5').divide(2))).toBe(
      '1.50 EUR',
    );
    expect(String(amount.negate().abs().round('halfEven').toScale(3))).toBe('1.000 EUR');
    expect(amount.compare(eur('1'))).toBe(0);
    expect(amount.equals(eur('1'))).toBe(true);
    expect([amount.sign(), amount.toDecimal(), JSON.stringify(amount)]).toEqual([
      1,
      '1.00',
      '{"amount":"1.00","currency":"EUR"}',
    ]);
    expect(amount.allocate([1, 1]).map(String)).toEqual(['0.50 EUR', '0.50 EUR']);
    expect(amount.split(3).map(String)).toEqual(['0.34 EUR', '0.33 EUR', '0.33 EUR']);
    expect(String(amount.addTax('20').gross)).toBe('1.20 EUR');
    expect(String(amount.convert(exchangeRate('EUR', 'USD', '1.1')))).toBe('1.10 USD');
    expect(amount.format('en')).toBe(format(eur('1'), 'en'));
    expect(String(exact(amount).round())).toBe('1.00 EUR');
    expect(String(bag(amount, amount).get('EUR'))).toBe('2.00 EUR');
    expect(Object.isFrozen(amount)).toBe(true);
  });

  it('reads inherited fields and getters once each', () => {
    let reads = 0;
    const amounts = [eur('1'), eur('2')];
    class Row {
      get account() {
        return 'a';
      }
      get amount() {
        return amounts[reads++]!;
      }
    }
    const given = Object.create(fields) as TransactionFields;
    const t = transaction([new Row(), credit('b', eur('1'))], given);
    expect([t.id, reads, String(t.legs[0]!.amount)]).toEqual(['t1', 1, '1.00 EUR']);
  });

  it('is not put off by what a library adds to Object.prototype', () => {
    const polluted = Object.prototype as unknown as Record<string, unknown>;
    polluted.legacyHelper = () => 1;
    try {
      const t = transaction(legs(), fields);
      expect(transactionFromJSON(JSON.stringify(transactionToJSON(t)))).toEqual(t);
      for (const given of [
        { ...fields, legacyHelper: 1 },
        Object.create({ legacyHelper: 1 }, Object.getOwnPropertyDescriptors(fields)) as object,
      ]) {
        expect(() => transaction(legs(), given as TransactionFields)).toThrow(TypeError);
      }
    } finally {
      delete polluted.legacyHelper;
    }
  });

  it('takes objects from another realm, and metadata with no prototype', () => {
    const other = runInNewContext(
      `Object.prototype.legacyHelper = 1; ({ id: 't1', effective: '2026-03-01', metadata: { a: 'b' } })`,
    ) as TransactionFields;
    expect(transaction(legs(), other).metadata).toEqual({ a: 'b' });
    const bare = Object.assign(Object.create(null) as Record<string, string>, { a: 'b' });
    expect(transaction(legs(), { ...fields, metadata: bare }).metadata).toEqual({ a: 'b' });
  });

  it('allows white space inside a segment, and what trim leaves', () => {
    for (const account of ['a b', 'a:b c:d', 'a\nb', '\u0085a', 'a\u200b', 'EUR:é']) {
      expect(
        transaction([debit(account, eur('1')), credit('b', eur('1'))], fields).legs,
      ).toHaveLength(2);
    }
  });

  it.each(['__proto__', 'constructor', 'toString', 'hasOwnProperty'])(
    'takes %s as a metadata key and account name, through JSON too',
    (name) => {
      const metadata = JSON.parse(`{"${name}":"x"}`) as Record<string, string>;
      const t = transaction([debit(name, eur('1')), credit(`${name}:${name}`, eur('1'))], {
        ...fields,
        metadata,
      });
      const back = transactionFromJSON(JSON.stringify(transactionToJSON(t)));
      for (const result of [t, back]) {
        expect(result.legs[0]!.account).toBe(name);
        expect(Object.getOwnPropertyDescriptor(result.metadata, name)?.value).toBe('x');
        expect(Object.getPrototypeOf(result.metadata)).toBe(Object.prototype);
      }
      expect(Object.getPrototypeOf({})).toBe(Object.prototype);
    },
  );
});

describe('JSON', () => {
  it('hands out its own metadata, not the transaction’s', () => {
    const t = transaction(legs(), { ...fields, metadata: { a: 'b' } });
    const written = transactionToJSON(t).metadata as Record<string, string>;
    expect(Object.isFrozen(written)).toBe(false);
    written.a = 'changed';
    expect(t.metadata).toEqual({ a: 'b' });
  });

  // A file written by the first release with a ledger: every later one must read it. Never edit it.
  it('reads a stored version 1 file, and writes it back the same', () => {
    const stored = readFileSync(new URL('ledger-v1.json', import.meta.url), 'utf8');
    const t = transactionFromJSON(stored);
    expect(t.legs.map((l) => String(l.amount))).toEqual([
      '100.005 EUR',
      '-100.005 EUR',
      '123456789012345678901234567890 JPY',
      '-123456789012345678901234567890 JPY',
    ]);
    expect(transactionToJSON(t)).toEqual(JSON.parse(stored));
  });

  it('is version 1 with absent fields left out', () => {
    const t = transaction(legs(), fields);
    expect(transactionToJSON(t)).toEqual({
      version: 1,
      ...fields,
      legs: [
        { account: 'assets:bank', amount: { amount: '1.00', currency: 'EUR' } },
        { account: 'income:sales', amount: { amount: '-1.00', currency: 'EUR' } },
      ],
    });
  });

  it('takes the scale from the string, at least the currency’s', () => {
    const read = (amount: string, currency = 'EUR') =>
      transactionFromJSON({
        version: 1,
        ...fields,
        legs: [
          { account: 'a', amount: { amount, currency } },
          { account: 'b', amount: { amount: `-${amount}`, currency } },
        ],
      }).legs[0]!.amount;
    expect(String(read('1.005'))).toBe('1.005 EUR');
    expect(String(read('1.500'))).toBe('1.500 EUR');
    expect(String(read('1'))).toBe('1.00 EUR');
    expect(String(read('1005e-3'))).toBe('1.005 EUR');
    expect(String(read('1.5e3'))).toBe('1500.00 EUR');
    expect(String(read('5', 'JPY'))).toBe('5 JPY');
    // a leg coarser than the exponent reads back at the exponent
    const coarse = transaction(
      [debit('a', money('5', 'EUR', { scale: 0 })), credit('b', eur('5'))],
      fields,
    );
    const back = transactionFromJSON(transactionToJSON(coarse));
    expect(coarse.legs[0]!.amount.scale).toBe(0);
    expect(back.legs[0]!.amount.scale).toBe(2);
    expect(back.legs[0]!.amount.equals(coarse.legs[0]!.amount)).toBe(true);
  });
});

// Amounts as bigint units beyond 2^53, at scales from 0 to 6, in a few currencies.
const arbAmount = fc.record({
  currency: fc.constantFrom('EUR', 'USD', 'JPY', 'KWD'),
  scale: fc.integer({ min: 0, max: 6 }),
  units: fc.oneof(
    fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }),
    fc.integer({ min: -100, max: 100 }).map(BigInt),
  ),
});
const account = fc.constantFrom('assets:bank', 'income:sales', 'a b', '__proto__');
const arbLeg = fc.record({ account, amount: arbAmount });

/** Each currency's sum in units of 10^-9: the test's own arithmetic. */
function sums(of: readonly Leg[]): Map<string, bigint> {
  const result = new Map<string, bigint>();
  for (const { amount } of of) {
    const units = BigInt(amount.minor) * 10n ** BigInt(9 - amount.scale);
    result.set(amount.currency, (result.get(amount.currency) ?? 0n) + units);
  }
  return result;
}
const zero = (of: readonly Leg[]) => [...sums(of).values()].every((sum) => sum === 0n);
const toLegs = (
  of: readonly { account: string; amount: { currency: string; scale: number; units: bigint } }[],
) =>
  of.map((l) => ({
    account: l.account,
    amount: fromMinor(l.amount.units, l.amount.currency, l.amount.scale),
  }));

/** Random legs, then for each currency one that cancels its sum: a balanced transaction. */
const arbBalanced = fc
  .array(arbLeg, { minLength: 1, maxLength: 8 })
  .map((drawn) => {
    const free = toLegs(drawn.filter((l) => l.amount.units !== 0n));
    const closing = [...sums(free)]
      .filter(([, sum]) => sum !== 0n)
      .map(([currency, sum]) => ({ account: 'equity', amount: fromMinor(-sum, currency, 9) }));
    return [...free, ...closing];
  })
  .filter((built) => built.length > 0);

describe('properties', () => {
  it('balanced legs build and survive the JSON round trip', () => {
    fc.assert(
      fc.property(arbBalanced, (given) => {
        const t = transaction(given, fields);
        const back = transactionFromJSON(JSON.stringify(transactionToJSON(t)));
        // equal in value, at the leg's scale or the currency's exponent, whichever is more
        const exponent = (code: string) => fromMinor(0, code).scale;
        expect(back.legs.map((l) => [l.account, l.amount.toString()])).toEqual(
          t.legs.map((l) => [
            l.account,
            l.amount.toScale(Math.max(l.amount.scale, exponent(l.amount.currency))).toString(),
          ]),
        );
        t.legs.forEach((l, i) => expect(l.amount.identical(given[i]!.amount)).toBe(true));
      }),
    );
  });

  it('changing any one leg’s amount or currency throws', () => {
    fc.assert(
      fc.property(
        arbBalanced,
        fc.nat(),
        fc.bigInt({ min: 1n, max: 10n ** 20n }),
        fc.boolean(),
        (given, at, by, currency) => {
          const i = at % given.length;
          const { amount } = given[i]!;
          const changed = currency
            ? fromMinor(
                BigInt(amount.minor),
                amount.currency === 'EUR' ? 'USD' : 'EUR',
                amount.scale,
              )
            : fromMinor(BigInt(amount.minor) + by, amount.currency, amount.scale);
          fc.pre(changed.sign() !== 0);
          const bad = given.with(i, { account: given[i]!.account, amount: changed });
          expect(() => transaction(bad, fields)).toThrow(UnbalancedTransactionError);
        },
      ),
    );
  });

  it('whatever it accepts sums to zero, and it accepts whatever sums to zero', () => {
    const few = fc.record({
      account,
      amount: fc.record({
        currency: fc.constantFrom('EUR', 'USD'),
        scale: fc.constantFrom(0, 2),
        units: fc.constantFrom(-200n, -100n, -2n, -1n, 1n, 2n, 100n, 200n, 2n ** 60n, -(2n ** 60n)),
      }),
    });
    fc.assert(
      fc.property(fc.array(few, { minLength: 1, maxLength: 4 }), (drawn) => {
        const given = toLegs(drawn);
        let accepted = true;
        try {
          transaction(given, fields);
        } catch (error) {
          expect(error).toBeInstanceOf(UnbalancedTransactionError);
          accepted = false;
        }
        expect(accepted).toBe(zero(given));
      }),
    );
  });
});
