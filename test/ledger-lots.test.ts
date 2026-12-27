// buy(), sell(), oldestFirst() and newestFirst() (ducat-523.9). The amounts, dates and legs of a
// single call are in spec/vectors/ledger/lots.json; here is what a row can't say, what a journal
// does with them, and random purchases, sales and reversals against a queue of lots of its own.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { allocate } from '../src/allocate.js';
import { CurrencyMismatchError, money } from '../src/index.js';
import {
  debit,
  credit,
  journal,
  reversal,
  transaction,
  type Journal,
  type Output,
  type Transaction,
} from '../src/ledger.js';
import { buy, newestFirst, oldestFirst, output, outputsOf, sell, spend } from '../src/utxo.js';
import { runs, SEED } from './fc-config.js';

const SHARES = 'assets:shares';
const CASH = 'assets:bank';
const TRADE = 'equity:trading';
const GAINS = 'income:gains';
const CHART = { [SHARES]: { outputs: true } };
const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const books = () => journal({ book: 'EUR', chart: CHART });
const day = (n: number) =>
  new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
const on = (n: number) => ({ effective: day(n), recorded: `${day(n)}T09:00:00.000Z` });
const bought = (id: string, amount: string, cost: string, n: number, more = {}) =>
  buy({
    to: SHARES,
    from: CASH,
    trading: TRADE,
    amount: usd(amount),
    cost: eur(cost),
    id,
    ...on(n),
    ...more,
  });
const sold = (id: string, lots: readonly Output[], amount: string, price: string, n: number) =>
  sell({
    lots,
    amount: usd(amount),
    to: CASH,
    trading: TRADE,
    proceeds: eur(price),
    gain: GAINS,
    id,
    ...on(n),
  });
const shown = (lots: readonly Output[]) =>
  lots.map((lot) => `${lot.amount} at ${lot.book} of ${lot.metadata?.['acquired']}`);
const thrown = (call: () => unknown): Error => {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
};
const refused = (call: () => unknown): string => {
  const error = thrown(call) as Error & { reason?: string };
  return error.reason ?? error.constructor.name;
};
const carried = (j: Journal, account: string) => {
  const sums = j.carrying(account, 'USD')!;
  return `${sums.quantity} at ${sums.book}`;
};

describe('oldestFirst and newestFirst', () => {
  it('are needed: unspent() keeps the order stored, in which the rest of an old lot is last', () => {
    const j = books();
    j.post(bought('old', '10', '100', 0));
    j.post(bought('new', '10', '200', 1));
    j.post(sold('first', oldestFirst(j.unspent(SHARES)), '4', '50', 2).transaction);
    expect(shown(j.unspent(SHARES))).toEqual([
      '10.00 USD at 200.00 EUR of 2026-01-02',
      '6.00 USD at 60.00 EUR of 2026-01-01',
    ]);
    const cost = (lots: readonly Output[]) => String(sold('s', lots, '6', '90', 3).cost);
    expect(cost(j.unspent(SHARES))).toBe('120.00 EUR'); // not FIFO
    expect(cost(oldestFirst(j.unspent(SHARES)))).toBe('60.00 EUR');
    expect(cost(newestFirst(j.unspent(SHARES)))).toBe('120.00 EUR');
  });

  it('keep ties as given, so lots of one day are taken in the order stored', () => {
    const j = books();
    j.post(bought('a', '10', '100', 0));
    j.post(bought('b', '10', '200', 0));
    j.post(sold('s', oldestFirst(j.unspent(SHARES)), '4', '50', 1).transaction);
    // a was bought first; its rest now stands after b
    expect(oldestFirst(j.unspent(SHARES)).map((lot) => lot.id)).toEqual(['b:0', 's:1']);
    expect(newestFirst(j.unspent(SHARES)).map((lot) => lot.id)).toEqual(['b:0', 's:1']);
  });

  it('give a new frozen array of frozen copies and leave the given one', () => {
    const lots = [...outputsOf(bought('b', '1', '1', 1)), ...outputsOf(bought('a', '1', '1', 0))];
    const sorted = oldestFirst(lots);
    expect(lots.map((lot) => lot.id)).toEqual(['b:0', 'a:0']);
    expect(sorted.map((lot) => lot.id)).toEqual(['a:0', 'b:0']);
    expect([sorted[0] === lots[1], sorted[1] === lots[0]]).toEqual([false, false]);
    for (const value of [sorted, ...sorted, ...sorted.map((lot) => lot.metadata)]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });
});

describe('sell', () => {
  it('returns frozen figures, and says which currency does not fit', () => {
    const lots = outputsOf(bought('a', '10', '100', 0));
    const sale = sold('s', lots, '4', '50', 1);
    for (const value of [sale, sale.transaction, sale.cost, sale.gain]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect([String(sale.cost), String(sale.gain)]).toEqual(['40.00 EUR', '10.00 EUR']);
    const error = thrown(() =>
      sell({
        lots,
        amount: usd('4'),
        to: CASH,
        trading: TRADE,
        proceeds: money('1', 'GBP'),
        gain: GAINS,
        id: 's',
        ...on(1),
      }),
    );
    expect(error).toBeInstanceOf(CurrencyMismatchError);
  });

  it('reads each value once, those of every lot too', () => {
    const reads = new Map<string, number>();
    const counted = <T extends object>(value: T, name: string): T =>
      new Proxy(value, {
        get(target, key) {
          if (typeof key === 'string') {
            const at = `${name}.${key}`;
            reads.set(at, (reads.get(at) ?? 0) + 1);
          }
          return Reflect.get(target, key) as unknown;
        },
      });
    const twice = () => [...reads].filter(([, count]) => count !== 1);
    const lots = ['a', 'b', 'c'].map((id) => outputsOf(bought(id, '10', '100', 0))[0]!);
    sell(
      counted(
        {
          lots: counted(
            lots.map((lot, index) => counted(lot, `lot${index}`)),
            'lots',
          ),
          amount: usd('14'),
          to: CASH,
          trading: TRADE,
          proceeds: eur('150'),
          gain: GAINS,
          id: 's',
          ...on(1),
          description: 'a sale',
        },
        'fields',
      ),
    );
    expect(reads.get('fields.lots')).toBe(1);
    expect(reads.get('lot2.book')).toBe(1);
    expect(twice()).toEqual([]);
    reads.clear();
    buy(
      counted(
        {
          to: SHARES,
          from: CASH,
          trading: TRADE,
          amount: usd('1'),
          cost: eur('1'),
          lotMetadata: counted({ price: '1' }, 'metadata'),
          id: 'b',
          ...on(0),
        },
        'fields',
      ),
    );
    expect(reads.get('fields.effective')).toBe(1);
    expect(twice()).toEqual([]);
  });

  it('names what is wrong where a later rule would refuse it less clearly', () => {
    const lots = outputsOf(bought('a', '10', '100', 0));
    for (const amount of ['0', '-4']) {
      expect(thrown(() => sold('s', lots, amount, '1', 1)).message).toBe(
        'The amount must be positive',
      );
    }
    for (const effective of ['2026-13-01', 7]) {
      expect(thrown(() => bought('b', '1', '1', 0, { effective })).message).toMatch(/^effective /);
    }
  });

  it('checks every lot, not only the first two', () => {
    const lots = ['a', 'b', 'c'].map((id) => outputsOf(bought(id, '10', '100', 0))[0]!);
    const third = (change: object) => [lots[0]!, lots[1]!, { ...lots[2]!, ...change } as Output];
    const why = (change: object) => thrown(() => sold('s', third(change), '4', '50', 1)).message;
    expect(why({ amount: money('10', 'GBP') })).toBe('Currency mismatch: USD vs GBP');
    expect(why({ account: 'assets:other' })).toBe('The lots are of different accounts');
    expect(why({ book: undefined })).toBe('A lot has no book');
    expect(why({ amount: usd('-10'), book: eur('-100') })).toBe("A position owed can't be sold");
    expect(why({ book: money('100', 'GBP') })).toBe('The lots are of different books');
    expect(why({ id: 'b:0' })).toBe('A lot is there twice');
    for (const order of [oldestFirst, newestFirst]) {
      expect(() => order(third({ metadata: { acquired: 'May' } }))).toThrow(/^acquired /);
    }
  });

  it('keeps a moved lot in its place only if it has a day', () => {
    const [made] = outputsOf(bought('a', '10', '100', 0));
    const hand: Output = { ...made!, metadata: {} };
    const move = (metadata: Record<string, string>) =>
      outputsOf(
        spend([hand], [output(debit('assets:other', hand.amount, hand.book), metadata)], {
          id: 'move',
          ...on(5),
        }),
      )[0]!;
    const newer = outputsOf(bought('b', '10', '100', 1))[0]!;
    const first = (moved: Output) => oldestFirst([newer, moved])[0]!.id;
    expect(first(move({ ...hand.metadata }))).toBe('b:0');
    expect(first(move({ acquired: hand.effective, ...hand.metadata }))).toBe('move:1');
  });

  it('names lotMetadata, not the metadata of the transaction', () => {
    for (const lotMetadata of [null, [], { price: 1 }]) {
      const error = thrown(() => bought('b', '1', '1', 0, { lotMetadata }));
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toMatch(/^lotMetadata /);
    }
  });

  it('passes the fields of a transaction on, and takes no other', () => {
    const fields = { description: 'd', metadata: { ref: '1' }, key: 'k', pending: {} };
    const entry = bought('a', '10', '100', 0, fields);
    expect(entry).toMatchObject(fields);
    expect(entry.legs[0]!.output!.metadata).toEqual({ acquired: '2026-01-01' });
    expect(refused(() => bought('a', '10', '100', 0, { legs: [] }))).toBe('TypeError');
    expect(refused(() => sell(undefined as never))).toBe('TypeError');
    expect(refused(() => buy(null as never))).toBe('TypeError');
  });

  it('splits a cost as allocate does, the remainder staying with the rest', () => {
    const counts = new Map<string, number>();
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 10 ** 6 }),
        fc.bigInt({ min: 0n, max: 10n ** 20n }),
        fc.integer({ min: 2, max: 8 }),
        fc.nat(),
        (quantity, units, scale, pick) => {
          const part = 1 + (pick % (quantity - 1));
          const digits = String(units).padStart(scale + 1, '0');
          const book = money(`${digits.slice(0, -scale)}.${digits.slice(-scale)}`, 'EUR', {
            scale,
          });
          const [lot] = outputsOf(
            transaction(
              [
                output(debit(SHARES, money(String(quantity), 'JPY'), book)),
                credit(TRADE, money(String(quantity), 'JPY'), book),
              ],
              { id: 'a', ...on(0) },
            ),
          );
          const sale = sell({
            lots: [lot!],
            amount: money(String(part), 'JPY'),
            to: CASH,
            trading: TRADE,
            proceeds: eur('0'),
            gain: GAINS,
            id: 's',
            ...on(1),
          });
          const [cost, kept] = allocate(book, [part, quantity - part], { remainder: 'last' });
          expect(sale.cost).toEqual(cost);
          expect(sale.transaction.legs[1]!.book).toEqual(kept);
          const exactly = (units * BigInt(part)) % BigInt(quantity) === 0n;
          counts.set(String(exactly), (counts.get(String(exactly)) ?? 0) + 1);
        },
      ),
      { numRuns: runs(500), seed: SEED, examples: [[3, 100n, 2, 0]] },
    );
    expect([...counts.keys()].sort()).toEqual(['false', 'true']);
  });
});

describe('lots in a journal', () => {
  it('a hold locks the lots, and its capture has its legs', () => {
    const j = books();
    j.post(bought('a', '10', '100', 0));
    const hold = sell({
      lots: j.unspent(SHARES),
      amount: usd('4'),
      to: CASH,
      trading: TRADE,
      proceeds: eur('50'),
      gain: GAINS,
      pending: {},
      id: 'h',
      ...on(1),
    });
    const lots = outputsOf(bought('a', '10', '100', 0));
    j.post(hold.transaction);
    expect(j.unspent(SHARES)).toEqual([]);
    expect(carried(j, SHARES)).toBe('10.00 USD at 100.00 EUR');
    expect(refused(() => j.post(sold('s', lots, '1', '1', 1).transaction))).toBe('output');
    j.post(
      transaction(hold.transaction.legs, {
        id: 'c',
        follows: { kind: 'captures', id: 'h' },
        ...on(2),
      }),
    );
    expect(j.unspent(SHARES).map((lot) => [lot.id, lot.effective])).toEqual([['c:1', day(2)]]);
    expect(shown(j.unspent(SHARES))).toEqual(['6.00 USD at 60.00 EUR of 2026-01-01']);
    // in the normal sign of an income account: a gain
    expect(String(j.balance(GAINS).get('EUR'))).toBe('10.00 EUR');
  });

  it('a lot bought by a hold is acquired on the day of the hold', () => {
    const j = books();
    const hold = bought('h', '10', '100', 0, { pending: {} });
    j.post(hold);
    expect(j.unspent(SHARES)).toEqual([]);
    j.post(transaction(hold.legs, { id: 'c', follows: { kind: 'captures', id: 'h' }, ...on(5) }));
    expect(shown(j.unspent(SHARES))).toEqual(['10.00 USD at 100.00 EUR of 2026-01-01']);
  });

  it('a reversal of a sale restores the lot, dated by the reversal if it has no day', () => {
    const byHand = transaction(
      [output(debit(SHARES, usd('10'), eur('100'))), credit(TRADE, usd('10'), eur('100'))].concat(
        debit(TRADE, eur('100')),
        credit(CASH, eur('100')),
      ),
      { id: 'a', ...on(0) },
    );
    const j = books();
    j.post(byHand);
    const sale = sold('s', j.unspent(SHARES), '4', '50', 3);
    j.post(sale.transaction);
    // the rest says when the lot was acquired; the spend leg can't
    expect(shown(j.unspent(SHARES))).toEqual(['6.00 USD at 60.00 EUR of 2026-01-01']);
    expect(sale.transaction.legs[0]!.spends).toEqual({ id: 'a:0' });
    j.post(reversal(sale.transaction, { id: 'r', ...on(7) }));
    expect(shown(j.unspent(SHARES))).toEqual(['10.00 USD at 100.00 EUR of undefined']);
    expect(j.unspent(SHARES)[0]!.effective).toBe(day(7));
    expect(carried(j, SHARES)).toBe('10.00 USD at 100.00 EUR');
    expect(j.balance(GAINS).get('EUR')?.minor).toBe(0);
  });

  it('a lot moves with a spend that repeats its metadata and book', () => {
    const j = books();
    j.post(bought('a', '10', '100', 0, { lotMetadata: { price: '10' } }));
    const [lot] = j.unspent(SHARES);
    const other = `${SHARES}:broker`;
    j.post(
      spend([lot!], [output(debit(other, lot!.amount, lot!.book), lot!.metadata)], {
        id: 'move',
        ...on(1),
      }),
    );
    expect(shown(j.unspent(other))).toEqual(['10.00 USD at 100.00 EUR of 2026-01-01']);
    expect(carried(j, other)).toBe('10.00 USD at 100.00 EUR');
  });
});

// A queue of lots in thousandths and cents, in the order a journal stores their outputs.
interface Lot {
  id: string;
  units: bigint;
  cents: bigint;
  acquired: number;
}
interface Done {
  entry: Transaction;
  gone: Lot[];
  made: Lot[];
  reversed: boolean;
}
const decimal = (value: bigint, scale: number) => {
  const digits = String(value).padStart(scale + 1, '0');
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
};
const step = fc.record({
  kind: fc.constantFrom('buy', 'buy', 'buy', 'oldest', 'oldest', 'newest', 'newest', 'reverse'),
  units: fc.integer({ min: 1, max: 20_000 }),
  cents: fc.integer({ min: 0, max: 100_000 }),
  back: fc.nat(5),
  pick: fc.nat(),
  all: fc.nat(9),
});

describe('random purchases, sales and reversals', () => {
  it('agree with a queue of lots', () => {
    const counts = new Map<string, number>();
    const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
        const j = books();
        let held: Lot[] = [];
        const done: Done[] = [];
        steps.forEach((each, number) => {
          const n = number + 10;
          const id = `t${number}`;
          if (each.kind === 'buy') {
            // acquired before the day of the books, so that order stored and age differ
            const acquired = n - each.back;
            const entry = bought(id, '1', '0', n, {
              amount: money(decimal(BigInt(each.units), 3), 'USD', { scale: 3 }),
              cost: money(decimal(BigInt(each.cents), 2), 'EUR'),
              lotMetadata: { acquired: day(acquired) },
            });
            j.post(entry);
            const lot = {
              id: `${id}:0`,
              units: BigInt(each.units),
              cents: BigInt(each.cents),
              acquired,
            };
            held.push(lot);
            done.push({ entry, gone: [], made: [lot], reversed: false });
          } else if (each.kind === 'reverse') {
            const open = done.filter(
              (one) => !one.reversed && one.made.every((lot) => held.includes(lot)),
            );
            const one = open[each.pick % Math.max(open.length, 1)];
            if (one === undefined) {
              return;
            }
            const entry = reversal(one.entry, { id, ...on(n) });
            j.post(entry);
            one.reversed = true;
            held = held.filter((lot) => !one.made.includes(lot));
            // what comes back is a new output, at the leg that reverses its spend
            const back = one.gone.map((lot, index) => ({ ...lot, id: `${id}:${index}` }));
            held.push(...back);
            count(one.gone.length === 0 ? 'purchase reversed' : 'sale reversed');
          } else {
            const total = held.reduce((sum, lot) => sum + lot.units, 0n);
            if (total === 0n) {
              return;
            }
            const amount = each.all === 0 ? total : 1n + (BigInt(each.units) % total);
            const oldest = each.kind === 'oldest';
            const queue = held
              .map((lot, at) => ({ lot, at }))
              .sort((a, b) => (oldest ? 1 : -1) * (a.lot.acquired - b.lot.acquired) || a.at - b.at);
            const order = (oldest ? oldestFirst : newestFirst)(j.unspent(SHARES));
            const sale = sell({
              lots: order,
              amount: money(decimal(amount, 3), 'USD', { scale: 3 }),
              to: CASH,
              trading: TRADE,
              proceeds: money(decimal(BigInt(each.cents), 2), 'EUR'),
              gain: GAINS,
              id,
              ...on(n),
            });
            let left = amount;
            let cost = 0n;
            const gone: Lot[] = [];
            const made: Lot[] = [];
            for (const { lot } of queue) {
              if (left === 0n) {
                break;
              }
              const taken = left < lot.units ? left : lot.units;
              const spent = (lot.cents * taken) / lot.units;
              left -= taken;
              cost += spent;
              gone.push(lot);
              if (taken < lot.units) {
                made.push({
                  ...lot,
                  id: `${id}:${gone.length}`,
                  units: lot.units - taken,
                  cents: lot.cents - spent,
                });
              }
            }
            expect(sale.cost.minor).toBe(Number(cost));
            expect(sale.gain.minor).toBe(each.cents - Number(cost));
            j.post(sale.transaction);
            held = [...held.filter((lot) => !gone.includes(lot)), ...made];
            done.push({ entry: sale.transaction, gone, made, reversed: false });
            count(oldest ? 'oldest first' : 'newest first');
            count(made.length === 0 ? 'no rest' : 'a rest');
            if (gone.length > 1) {
              count('several lots');
            }
          }
          const stored = j.unspent(SHARES);
          expect(
            stored.map((lot) => [lot.id, lot.amount.minor, lot.book!.minor, lot.metadata]),
          ).toEqual(
            held.map((lot) => [
              lot.id,
              Number(lot.units),
              Number(lot.cents),
              { acquired: day(lot.acquired) },
            ]),
          );
          const units = held.reduce((sum, lot) => sum + lot.units, 0n);
          const cents = held.reduce((sum, lot) => sum + lot.cents, 0n);
          const sums = j.carrying(SHARES, 'USD')!;
          expect(sums.quantity.minor).toBe(Number(units));
          expect(j.balance(SHARES).get('USD')).toEqual(sums.quantity);
          expect(sums.book.minor).toBe(Number(cents));
          // the trading account: its books and its amounts in the books' currency
          let trading = 0n;
          for (const { legs } of j.transactions()) {
            for (const { account, amount, book } of legs) {
              if (account === TRADE) {
                trading += BigInt((book ?? amount).minor);
              }
            }
          }
          expect(trading).toBe(0n);
        });
      }),
      { numRuns: runs(300), seed: SEED },
    );
    for (const name of [
      'oldest first',
      'newest first',
      'a rest',
      'no rest',
      'several lots',
      'sale reversed',
      'purchase reversed',
    ]) {
      expect([name, (counts.get(name) ?? 0) > 20]).toEqual([name, true]);
    }
  });
});
