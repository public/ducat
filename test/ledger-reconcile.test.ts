// reconcile() and settlement() (ducat-523.10). The pairs, derived amounts, legs and refusals of a
// single call are in spec/vectors/ledger/reconcile.json; here is what a row can't say (copies,
// reads, messages, time) and random lists against a model of the design's text.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { exchangeRate } from '../src/convert.js';
import { checkCommit, journal, transactionToJSON } from '../src/entries/ledger.js';
import {
  reconcile,
  settlement,
  type Entry,
  type ItemFields,
  type Reconciliation,
} from '../src/entries/reconcile.js';
import { money, type Money } from '../src/index.js';
import type { Rate } from '../src/rate.js';
import { runs, SEED } from './fc-config.js';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const rate = () => exchangeRate('USD', 'EUR', '0.92');
const charge = (more: Partial<Entry> = {}): Entry => ({
  id: 'ch_1',
  amount: usd('100'),
  settled: eur('92'),
  fee: eur('2.97'),
  ...more,
});
const fields = (more: Partial<ItemFields> = {}): ItemFields => ({
  theirs: charge(),
  from: 'assets:receivable',
  to: 'assets:processor',
  fees: 'expenses:fees',
  trading: 'equity:trading',
  id: 'txn_1',
  effective: '2026-03-05',
  recorded: '2026-03-05T09:00:00.000Z',
  ...more,
});
const thrown = (call: () => unknown): Error => {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
};
const legsOf = (entry: ReturnType<typeof settlement>) =>
  entry!.legs.map((leg) => `${leg.account} ${leg.amount}`);

/** An object whose values are counted as they are read. */
function counted<T extends object>(value: T, reads: Map<string, number>, where: string): T {
  const copy = {};
  for (const [name, item] of Object.entries(value)) {
    Object.defineProperty(copy, name, {
      enumerable: true,
      get: () => {
        reads.set(`${where}.${name}`, (reads.get(`${where}.${name}`) ?? 0) + 1);
        return item as unknown;
      },
    });
  }
  return copy as T;
}

/** Anything done to it throws. */
const untouchable = new Proxy(
  {},
  Object.fromEntries(
    ['get', 'set', 'has', 'ownKeys', 'getPrototypeOf', 'preventExtensions', 'defineProperty'].map(
      (trap) => [
        trap,
        () => {
          throw new Error(`data was touched: ${trap}`);
        },
      ],
    ),
  ),
);

describe('what reconcile returns', () => {
  const data = { row: 1 };
  const exact = rate();
  const ours = [charge({ fee: eur('2'), data, rate: exact, date: 'x' }), charge({ id: 'a' })];
  const theirs = [charge({ data: untouchable }), charge({ id: 'b', fee: undefined })];
  const result = reconcile(ours, [charge({ id: 'a' }), ...theirs]);

  it('is frozen, its Money copied and frozen', () => {
    const pair = result.differences[0]!;
    const all = [
      result,
      result.matched,
      result.matched[0],
      result.matched[0]!.ours,
      result.matched[0]!.theirs,
      result.matched[0]!.ours.amount,
      result.differences,
      pair,
      pair.fields,
      pair.fields[0],
      pair.fields[0]!.ours,
      pair.fields[0]!.theirs,
      pair.fields[0]!.difference,
      result.onlyOurs,
      result.onlyTheirs,
      result.onlyTheirs[0],
      result.onlyTheirs[0]!.settled,
      result.totals,
    ];
    expect(all.map((item) => Object.isFrozen(item))).toEqual(all.map(() => true));
    expect(pair.ours.amount).not.toBe(ours[0]!.amount);
  });

  it('freezes the derived amounts that a difference shows', () => {
    const given = (fee: string, net: string) => ({
      id: 'a',
      amount: usd('100'),
      fee: eur(fee),
      net: eur(net),
    });
    const [pair] = reconcile([given('2', '90')], [given('3', '90')]).differences;
    expect(pair!.fields.map((field) => field.field)).toEqual(['settled', 'fee']);
    const [settled] = pair!.fields;
    expect([settled!.ours, settled!.theirs].every(Object.isFrozen)).toBe(true);
    const derived = reconcile(
      [{ id: 'a', amount: usd('100'), settled: eur('92'), fee: eur('2') }],
      [{ id: 'a', amount: usd('100'), settled: eur('92'), fee: eur('3') }],
    ).differences[0]!.fields;
    expect(derived.map((field) => field.field)).toEqual(['fee', 'net']);
    expect(derived.every((f) => Object.isFrozen(f.ours) && Object.isFrozen(f.theirs))).toBe(true);
    const fees = reconcile(
      [{ id: 'a', amount: usd('100'), settled: eur('92'), net: eur('90') }],
      [{ id: 'a', amount: usd('100'), settled: eur('92'), net: eur('89') }],
    ).differences[0]!.fields;
    expect(fees.every((f) => Object.isFrozen(f.ours) && Object.isFrozen(f.theirs))).toBe(true);
  });

  it('holds each entry as it was given, without the derived amounts', () => {
    const { ours: mine, theirs: other } = result.differences[0]!;
    expect(Object.keys(mine)).toEqual(['id', 'amount', 'settled', 'fee', 'rate', 'date', 'data']);
    expect(mine.data).toBe(data);
    expect(mine.rate).toBe(exact);
    expect(Object.isFrozen(data)).toBe(false);
    expect(other.data).toBe(untouchable);
    expect(Object.keys(result.onlyTheirs[0]!)).toEqual(['id', 'amount', 'settled']);
  });

  it('can be reconciled again with the same answer', () => {
    const books = [{ id: 'x', amount: eur('5') }];
    const report = [{ id: 'x', amount: eur('5'), fee: eur('1') }];
    const first = reconcile(books, []);
    expect(reconcile(first.onlyOurs, report).matched).toHaveLength(1);
  });

  it('keeps totals that sum to zero, as balance() does', () => {
    const { totals } = reconcile(
      [],
      [
        { id: 'a', amount: eur('5') },
        { id: 'b', amount: eur('-5') },
      ],
    );
    expect(totals.net.values()).toEqual([eur('0')]);
    expect(reconcile([], []).totals.net.values()).toEqual([]);
  });
});

describe('what is read', () => {
  it('reads each value of the lists, the entries and the fields once', () => {
    const reads = new Map<string, number>();
    const listed = <T>(items: T[], where: string): T[] =>
      new Proxy(items, {
        get: (target, name) => {
          reads.set(`${where}[${String(name)}]`, (reads.get(`${where}[${String(name)}]`) ?? 0) + 1);
          return Reflect.get(target, name) as unknown;
        },
      });
    const counting = () => {
      const given = rate();
      return {
        toJSON: () => {
          reads.set('toJSON', (reads.get('toJSON') ?? 0) + 1);
          return given.toJSON();
        },
      } as Rate;
    };
    const entry = (where: string) =>
      counted(charge({ net: eur('89.03'), rate: counting(), date: 'd', data: 1 }), reads, where);
    reconcile(listed([entry('ours')], 'ours'), listed([entry('theirs')], 'theirs'));
    expect([...reads].filter(([, count]) => count !== 1)).toEqual([['toJSON', 2]]);
    reads.delete('toJSON');
    const parts = listed(
      [counted({ account: 'expenses:fees', amount: eur('2.97') }, reads, 'part')],
      'fees',
    );
    settlement(
      counted(
        fields({
          theirs: entry('item'),
          ours: counted(charge({ settled: eur('93') }), reads, 'expected'),
          difference: 'income:fx',
          trading: undefined,
          fees: parts,
          description: 'd',
        }),
        reads,
        'fields',
      ),
    );
    expect([...reads].filter(([, count]) => count !== 1)).toEqual([]);
    expect(reads.get('toJSON')).toBe(1);
  });
});

describe('a getter on a field settlement refuses', () => {
  it('is read once', () => {
    for (const [field, later] of [
      ['follows', { kind: 'reverses', id: 'x' }],
      ['pending', {}],
    ] as const) {
      let reads = 0;
      const given = Object.defineProperty(fields(), field, {
        enumerable: true,
        get: () => (reads++ === 0 ? undefined : later),
      });
      expect(settlement(given)).not.toHaveProperty(field);
      expect(reads).toBe(1);
    }
  });
});

describe('what is refused', () => {
  it('names the side, the place and the id', () => {
    const bad = charge({ id: 'ch_2', net: eur('1') });
    const error = thrown(() => reconcile([], [charge(), bad]));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe('theirs[1] (id "ch_2"): settled - fee isn\'t net');
    expect(thrown(() => reconcile([bad], [])).message).toContain('ours[0] (id "ch_2")');
    expect(thrown(() => settlement(fields({ theirs: bad }))).message).toContain(
      'theirs (id "ch_2")',
    );
  });

  it('refuses another currency with a RangeError, not a CurrencyMismatchError', () => {
    for (const more of [{ net: usd('1') }, { fee: usd('1') }]) {
      expect(thrown(() => reconcile([charge(more)], []))).toBeInstanceOf(RangeError);
    }
    const parts = [{ account: 'expenses:fees', amount: usd('2.97') }];
    const error = thrown(() => settlement(fields({ fees: parts })));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toBe('A fee in EUR has a part in USD');
  });

  it('refuses what JSON has no row for', () => {
    const cases: [() => unknown, string][] = [
      [() => reconcile(undefined as never, []), 'ours must be an array'],
      [() => reconcile([], undefined as never), 'theirs must be an array'],
      [() => reconcile([null as never], []), 'ours[0] must be an object'],
      [() => reconcile([charge({ rate: null as never })], []), 'rate must be a Rate'],
      [() => reconcile([charge({ rate: rate().toJSON() as never })], []), 'rate must be a Rate'],
      [() => reconcile([charge({ settled: null as never })], []), 'settled must be Money'],
      [() => reconcile([charge({ date: null as never })], []), 'date must be a string'],
      [() => reconcile([charge({ id: 1 as never })], []), 'id must be a string'],
      [
        () => settlement(fields({ ours: null as never, difference: 'x', trading: undefined })),
        'ours must be',
      ],
      [() => settlement(fields({ trading: null as never })), 'account must be a string'],
      [() => settlement(null as never), 'the fields must be an object'],
    ];
    for (const [call, message] of cases) {
      const error = thrown(call);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toContain(message);
    }
  });

  it.each(['from', 'to', 'trading'] as const)('refuses %s as the second fee account', (name) => {
    const second = { account: fields()[name]!, amount: eur('0') };
    const parts = [{ account: 'expenses:fees', amount: eur('2.97') }, second];
    const error = thrown(() => settlement(fields({ fees: parts })));
    expect(error).toBeInstanceOf(RangeError);
    expect(error.message).toContain(second.account);
  });

  it('says what the parts of a fee add up to', () => {
    const parts = [
      { account: 'expenses:fees', amount: eur('2') },
      { account: 'assets:vat', amount: eur('0.90') },
    ];
    expect(() => settlement(fields({ fees: parts }))).toThrow(
      'The parts of the fee are 2.90 EUR, not 2.97 EUR',
    );
  });

  it('says what to give for two currencies', () => {
    expect(() => settlement(fields({ trading: undefined }))).toThrow(
      'USD settled in EUR: give trading, or ours with difference',
    );
  });
});

describe('the transaction of settlement', () => {
  it('is frozen, keeps the rate, and a store needs rates', () => {
    const entry = settlement(fields({ theirs: charge({ rate: rate() }) }))!;
    expect(Object.isFrozen(entry)).toBe(true);
    expect(entry.legs.every(Object.isFrozen)).toBe(true);
    expect(entry.rates).toEqual([rate().toJSON()]);
    expect(() => checkCommit(entry, {})).toThrow("'rates'");
    expect(checkCommit(entry, { supports: ['rates'] })).toBe('write');
    expect(legsOf(entry)).toEqual([
      'assets:receivable -100.00 USD',
      'equity:trading 100.00 USD',
      'equity:trading -92.00 EUR',
      'expenses:fees 2.97 EUR',
      'assets:processor 89.03 EUR',
    ]);
  });

  it('is stored once for one row, and twice for two equal refunds of one charge', () => {
    const refund = { id: 'ch_1', amount: eur('-5') };
    const books = journal();
    const post = (row: string, key: string) =>
      books.post(settlement(fields({ theirs: refund, trading: undefined, id: row, key }))!)
        .duplicate;
    expect([post('txn_2', 'txn_2'), post('txn_3', 'txn_3'), post('txn_2', 'txn_2')]).toEqual([
      false,
      false,
      true,
    ]);
    // with the shared id as the key, the second refund is taken for the first
    expect([post('txn_4', 'ch_1'), post('txn_5', 'ch_1')]).toEqual([false, true]);
  });

  it('leaves carrying unknown, as a leg of another currency without a book does', () => {
    const books = journal({ book: 'EUR' });
    books.post(settlement(fields())!);
    expect(books.carrying('assets:receivable', 'USD')).toBeUndefined();
  });
});

// A model from the design's text, in cents of one currency pair: an entry states a subset.
type Name = 'settled' | 'fee' | 'net';
interface Row {
  readonly id: string;
  readonly converted: boolean;
  readonly amount: number;
  readonly settled: number;
  readonly fee: number;
  readonly given: readonly Name[];
}

const cents = (units: number, currency: string): Money => money((units / 100).toFixed(2), currency);
const unitsOf = (value: Money) => Number(value.minor);

const rowArbitrary: fc.Arbitrary<Row> = fc
  .record({
    id: fc.constantFrom('a', 'b', '__proto__', 'constructor'),
    converted: fc.boolean(),
    amount: fc.integer({ min: -3, max: 3 }).map((n) => n * 100),
    fee: fc.constantFrom(0, 0, 3, -30),
    given: fc.subarray<Name>(['settled', 'fee', 'net']),
  })
  .map((row) => {
    const settled = row.converted ? (row.amount * 9) / 10 : row.amount;
    let { given } = row;
    // two currencies need settled, or two amounts that give it
    if (row.converted && !given.includes('settled') && given.length < 2) {
      given = ['settled', ...given];
    }
    // a fee that isn't given or derived is zero
    const fee = given.includes('fee') || given.includes('net') ? row.fee : 0;
    return { ...row, given, settled, fee };
  });

function built(row: Row): Entry {
  const currency = row.converted ? 'EUR' : 'USD';
  const values = { settled: row.settled, fee: row.fee, net: row.settled - row.fee };
  return {
    id: row.id,
    amount: cents(row.amount, 'USD'),
    ...Object.fromEntries(row.given.map((name) => [name, cents(values[name], currency)])),
  };
}

function states(row: Row, field: Name): boolean {
  const has = (name: Name) => row.given.includes(name);
  return field === 'settled'
    ? has('settled') || (has('fee') && has('net'))
    : has('fee') || has('net');
}

function model(ours: readonly Row[], theirs: readonly Row[]) {
  const left: (Row | undefined)[] = [...ours];
  const partner: (number | undefined)[] = theirs.map(() => undefined);
  for (const sameAmount of [true, false]) {
    theirs.forEach((row, index) => {
      if (partner[index] !== undefined) {
        return;
      }
      const found = left.findIndex(
        (other) =>
          other !== undefined &&
          other.id === row.id &&
          (!sameAmount || other.amount === row.amount),
      );
      if (found >= 0) {
        partner[index] = found;
        left[found] = undefined;
      }
    });
  }
  const pairs = theirs.flatMap((row, index) => {
    const at = partner[index];
    if (at === undefined) {
      return [];
    }
    const other = ours[at]!;
    const value = (of: Row, name: Name) =>
      name === 'net' ? of.settled - of.fee : of[name as 'settled' | 'fee'];
    const fieldsOf = [
      ...(other.amount === row.amount ? [] : ['amount']),
      ...(['settled', 'fee', 'net'] as const).filter(
        (name) =>
          states(other, name) &&
          states(row, name) &&
          (other.converted !== row.converted || value(other, name) !== value(row, name)),
      ),
    ];
    return [{ ours: at, theirs: index, fields: fieldsOf }];
  });
  return {
    pairs,
    onlyOurs: left.flatMap((row, index) => (row === undefined ? [] : [index])),
    onlyTheirs: theirs.flatMap((_, index) => (partner[index] === undefined ? [index] : [])),
  };
}

const lists = fc.tuple(
  fc.array(rowArbitrary, { maxLength: 8 }),
  fc.array(rowArbitrary, { maxLength: 8 }),
);

/** The sums of a field of the entries, in each currency, in cents. */
function sums(entries: readonly Entry[], sign: number, into: Map<string, number>): void {
  for (const { amount } of entries) {
    into.set(amount.currency, (into.get(amount.currency) ?? 0) + sign * unitsOf(amount));
  }
}

describe('random lists', () => {
  it('agree with the model', () => {
    const seen = { matched: 0, differences: 0, onlyOurs: 0, onlyTheirs: 0 };
    fc.assert(
      fc.property(lists, ([ours, theirs]) => {
        // data is the place in the list
        const marked = (rows: Row[]) => rows.map((row, data) => ({ ...built(row), data }));
        const result = reconcile(marked(ours), marked(theirs));
        const expected = model(ours, theirs);
        const pairsOf = (list: Reconciliation<number, number>['matched']) =>
          list.map((pair) => [pair.ours.data, pair.theirs.data]);
        expect(pairsOf(result.matched)).toEqual(
          expected.pairs.filter((p) => p.fields.length === 0).map((p) => [p.ours, p.theirs]),
        );
        expect(
          result.differences.map((pair) => ({
            ours: pair.ours.data,
            theirs: pair.theirs.data,
            fields: pair.fields.map((field) => field.field),
          })),
        ).toEqual(expected.pairs.filter((p) => p.fields.length > 0));
        expect(result.onlyOurs.map((entry) => entry.data)).toEqual(expected.onlyOurs);
        expect(result.onlyTheirs.map((entry) => entry.data)).toEqual(expected.onlyTheirs);
        // every entry is in exactly one list, and no id is left on both sides
        const pairs = [...result.matched, ...result.differences];
        expect(pairs.length + result.onlyOurs.length).toBe(ours.length);
        expect(pairs.length + result.onlyTheirs.length).toBe(theirs.length);
        const ids = new Set(result.onlyOurs.map((entry) => entry.id));
        expect(result.onlyTheirs.filter((entry) => ids.has(entry.id))).toEqual([]);
        seen.matched += result.matched.length;
        seen.differences += result.differences.length;
        seen.onlyOurs += result.onlyOurs.length;
        seen.onlyTheirs += result.onlyTheirs.length;
      }),
      { seed: SEED, numRuns: runs(1000) },
    );
    for (const count of Object.values(seen)) {
      expect(count).toBeGreaterThan(runs(100));
    }
  });

  it('sums of theirs - ours are the differences, onlyTheirs and less onlyOurs', () => {
    let differed = 0;
    fc.assert(
      fc.property(lists, ([ours, theirs]) => {
        const result = reconcile(ours.map(built), theirs.map(built));
        const all = new Map<string, number>();
        sums(theirs.map(built), 1, all);
        sums(ours.map(built), -1, all);
        const parts = new Map<string, number>();
        sums(result.onlyTheirs, 1, parts);
        sums(result.onlyOurs, -1, parts);
        for (const { fields: found } of result.differences) {
          for (const { field, difference } of found) {
            if (field === 'amount') {
              sums([{ id: '', amount: difference! }], 1, parts);
              differed += 1;
            }
          }
        }
        for (const currency of new Set([...all.keys(), ...parts.keys()])) {
          expect(parts.get(currency) ?? 0).toBe(all.get(currency) ?? 0);
        }
      }),
      { seed: SEED, numRuns: runs(500) },
    );
    expect(differed).toBeGreaterThan(runs(50));
  });

  it('swapping the sides negates the differences', () => {
    let negated = 0;
    // ids that don't repeat: a repeated one can pair differently from the other side
    const once = fc.uniqueArray(rowArbitrary, { maxLength: 4, selector: (row) => row.id });
    fc.assert(
      fc.property(once, once, (ours, theirs) => {
        const show = (result: Reconciliation, sign: 1 | -1) =>
          result.differences
            .flatMap((pair) =>
              pair.fields.map(
                (f) =>
                  `${pair.ours.id} ${f.field} ${f.difference && (sign < 0 ? f.difference.negate() : f.difference)}`,
              ),
            )
            .sort();
        const one = reconcile(ours.map(built), theirs.map(built));
        const other = reconcile(theirs.map(built), ours.map(built));
        expect(show(other, -1)).toEqual(show(one, 1));
        expect(other.onlyOurs).toEqual(one.onlyTheirs);
        expect(other.matched).toHaveLength(one.matched.length);
        negated += one.differences.length;
      }),
      { seed: SEED, numRuns: runs(500) },
    );
    expect(negated).toBeGreaterThan(runs(50));
  });

  it('settlement of a negated entry is the leg-for-leg negation', () => {
    const accepted = { one: 0, two: 0, nothing: 0 };
    fc.assert(
      fc.property(rowArbitrary, fc.boolean(), (row, split) => {
        const fees = (of: Row) => {
          const part = states(of, 'fee') ? of.fee : 0;
          const currency = of.converted ? 'EUR' : 'USD';
          return split
            ? [
                { account: 'expenses:a', amount: cents(part - 1, currency) },
                { account: 'expenses:b', amount: cents(1, currency) },
              ]
            : 'expenses:fees';
        };
        const negative = { ...row, amount: -row.amount, settled: -row.settled, fee: -row.fee };
        // the parts of the negation are negated
        const given = fees(row);
        const back =
          typeof given === 'string'
            ? given
            : given.map((part) => ({ ...part, amount: part.amount.negate() }));
        const one = settlement(fields({ theirs: built(row), fees: given }));
        const other = settlement(fields({ theirs: built(negative), fees: back }));
        const show = (entry: typeof one, sign: 1 | -1) =>
          entry?.legs.map((leg) => `${leg.account} ${sign < 0 ? leg.amount.negate() : leg.amount}`);
        expect(show(other, -1)).toEqual(show(one, 1));
        accepted[one === undefined ? 'nothing' : row.converted ? 'two' : 'one'] += 1;
      }),
      { seed: SEED, numRuns: runs(500) },
    );
    for (const count of Object.values(accepted)) {
      expect(count).toBeGreaterThan(runs(5));
    }
  });

  it('booking every item of a payout grows `to` by exactly totals.net', () => {
    let booked = 0;
    fc.assert(
      fc.property(fc.array(rowArbitrary, { maxLength: 10 }), (rows) => {
        const theirs = rows.map(built);
        const books = journal();
        theirs.forEach((item, index) => {
          const entry = settlement(fields({ theirs: item, id: `txn_${index}` }));
          if (entry !== undefined) {
            books.post(entry);
            booked += 1;
          }
        });
        const { net } = reconcile([], theirs).totals;
        const grown = books.balance('assets:processor');
        for (const currency of ['EUR', 'USD']) {
          expect(unitsOf(grown.get(currency) ?? money('0', currency))).toBe(
            unitsOf(net.get(currency) ?? money('0', currency)),
          );
        }
      }),
      { seed: SEED, numRuns: runs(300) },
    );
    expect(booked).toBeGreaterThan(runs(300));
  });
});

describe('time', () => {
  const size = 100_000;
  const of = (make: (index: number) => Entry) => Array.from({ length: size }, (_, i) => make(i));
  const one = eur('1');
  const amounts = Array.from({ length: size }, (_, i) => eur(String(i)));

  it('is in proportion to the entries, also when all share one id', () => {
    const shapes: [string, Entry[], Entry[], number][] = [
      [
        'all match',
        of((i) => ({ id: `i${i}`, amount: one })),
        of((i) => ({ id: `i${i}`, amount: one })),
        size,
      ],
      [
        'none match',
        of((i) => ({ id: `a${i}`, amount: one })),
        of((i) => ({ id: `b${i}`, amount: one })),
        0,
      ],
      [
        'one id, one amount',
        of(() => ({ id: 'x', amount: one })),
        of(() => ({ id: 'x', amount: one })),
        size,
      ],
      [
        'one id, different amounts, the other way round',
        of((i) => ({ id: 'x', amount: amounts[i]! })),
        of((i) => ({ id: 'x', amount: amounts[size - 1 - i]! })),
        size,
      ],
    ];
    for (const [name, ours, theirs, matched] of shapes) {
      const start = performance.now();
      const result = reconcile(ours, theirs);
      const taken = performance.now() - start;
      expect([name, result.matched.length]).toEqual([name, matched]);
      // far above what it takes; a scan of one side for each entry of the other takes minutes
      expect(taken).toBeLessThan(20_000);
    }
  }, 120_000);
});

describe('the JSON of a settlement', () => {
  it('is that of any transaction', () => {
    expect(transactionToJSON(settlement(fields())!).version).toBe(1);
  });
});
