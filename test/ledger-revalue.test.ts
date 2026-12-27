// `revalue` and legs that revalue (ducat-523.12). The amounts and legs of single calls are in
// spec/vectors/ledger/revalue.json and journal.json; here is what a row can't say: messages, values
// read once, policies, stored files, and random books against a model of their own.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { convert, exchangeRate, type Rate } from '../src/convert.js';
import { fromMinor, money, type Money } from '../src/index.js';
import {
  averageCost,
  checkCommit,
  credit,
  debit,
  journal,
  reversal,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  type Leg,
  type Transaction,
} from '../src/ledger.js';
import { roundingPolicy } from '../src/policy.js';
import { revalue, type RevaluationFields } from '../src/revalue.js';
import { output } from '../src/utxo.js';
import { runs, SEED } from './fc-config.js';

const BANK = 'assets:bank:usd';
const LOAN = 'liabilities:loan:usd';
const CASH = 'assets:bank:eur';
const TRADE = 'equity:trading';
const FX = 'income:fx';
const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const day = (n: number) =>
  new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
const on = (n: number) => ({ effective: day(n), recorded: `${day(n)}T09:00:00.000Z` });
const rate = (value: string, from = 'USD') => exchangeRate(from, 'EUR', value);

const bought = (id: string, n = 0) =>
  transaction(
    [
      debit(BANK, usd('100'), eur('92')),
      credit(TRADE, usd('100'), eur('92')),
      debit(TRADE, eur('92')),
      credit(CASH, eur('92')),
    ],
    { id, ...on(n) },
  );
const gain: Leg = { account: BANK, amount: eur('3'), revalues: 'USD' };
const revaluation = transaction([gain, credit(FX, eur('3'))], { id: 'fx', ...on(30) });
const fields = (more: Partial<RevaluationFields> = {}): RevaluationFields => ({
  balances: [{ account: BANK, quantity: usd('100'), book: eur('92') }],
  rates: [rate('0.95')],
  gain: FX,
  id: 'fx',
  ...on(30),
  ...more,
});

function thrown(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
}

describe('a leg with revalues', () => {
  const made = (line: object) => () =>
    transaction([line as Leg, credit(FX, eur('3'))], { id: 'x', ...on(0) });

  it('says what is wrong with it', () => {
    const cases: [object, typeof Error, string][] = [
      [{ ...gain, revalues: 1 }, TypeError, 'revalues'],
      [{ ...gain, revalues: null }, TypeError, 'revalues'],
      [{ ...gain, revalues: 'EUR' }, RangeError, 'revalues the currency of its own amount'],
      [{ ...gain, book: usd('3') }, RangeError, 'has revalues beside a book'],
      [{ ...gain, output: {} }, RangeError, 'has revalues beside a book, an output or a spend'],
      [{ ...gain, spends: { id: 'a:0' } }, RangeError, 'has revalues beside a book'],
    ];
    for (const [line, kind, message] of cases) {
      const error = thrown(made(line));
      expect(error).toBeInstanceOf(kind);
      expect(error.message).toContain(message);
    }
    expect(() =>
      transaction([gain, credit(FX, eur('3'))], { id: 'x', ...on(0), pending: {} }),
    ).toThrow("A hold can't have a leg with revalues");
  });

  it('names the two currencies when it is not in that of the books', () => {
    const yen = (n: string) => money(n, 'JPY');
    const booked = [
      debit('assets:a', usd('1'), yen('150')),
      credit('assets:b', usd('1'), yen('150')),
    ];
    expect(() =>
      transaction([...booked, gain, credit(FX, eur('3'))], { id: 'x', ...on(0) }),
    ).toThrow('Books are in JPY and EUR');
  });

  it('is frozen and read once', () => {
    let reads = 0;
    const entry = transaction(
      [
        {
          account: BANK,
          amount: eur('3'),
          get revalues() {
            reads += 1;
            return reads === 1 ? 'USD' : 'XYZ';
          },
        },
        credit(FX, eur('3')),
      ],
      { id: 'x', ...on(0) },
    );
    expect(reads).toBe(1);
    expect(entry.legs[0]!.revalues).toBe('USD');
    expect(Object.isFrozen(entry.legs[0])).toBe(true);
  });

  it('is kept by reversal and by the JSON form', () => {
    expect(reversal(revaluation, { id: 'back', ...on(31) }).legs[0]).toMatchObject({
      revalues: 'USD',
      amount: eur('-3'),
    });
    expect(JSON.stringify(transactionToJSON(revaluation).legs[0])).toBe(
      '{"account":"assets:bank:usd","amount":{"amount":"3.00","currency":"EUR"},"revalues":"USD"}',
    );
    expect(transactionFromJSON(transactionToJSON(revaluation))).toEqual(revaluation);
  });

  it('makes no output', () => {
    expect(() => output(gain)).toThrow("A leg with revalues can't be an output");
  });

  it('cannot be captured, whatever the hold has', () => {
    const books = journal({ book: 'EUR' });
    const lines = [debit('assets:card', eur('5')), credit(CASH, eur('5'))];
    books.post(transaction(lines, { id: 'h', ...on(0), pending: {} }));
    const capture = transaction([lines[0]!, { ...lines[1]!, revalues: 'USD' }], {
      id: 'c',
      ...on(1),
      follows: { kind: 'captures', id: 'h' },
    });
    expect(() => books.post(capture)).toThrow(`A capture of "h" can't have a leg with revalues`);
  });

  it('is refused on an account that is no asset or liability, by name', () => {
    const books = journal({ book: 'EUR' });
    const entry = transaction([{ ...gain, account: 'income:other' }, credit(FX, eur('3'))], {
      id: 'x',
      ...on(0),
    });
    expect(() => books.post(entry)).toThrow(
      'Only an asset or a liability is revalued: income:other is income',
    );
  });

  it('moves no money: it is left out of available and floors', () => {
    const books = journal({
      book: 'EUR',
      chart: { [BANK]: { floor: [eur('0')] } },
    });
    books.post(bought('buy'));
    books.post(revaluation);
    expect(books.balance(BANK).get('EUR')).toEqual(eur('3'));
    expect(books.available(BANK).values()).toEqual([usd('100')]);
  });
});

describe('carrying within bounds', () => {
  const books = journal({ book: 'EUR' });
  books.post(bought('buy'));
  books.post(revaluation);

  it('reads each bound once', () => {
    let reads = 0;
    const at = {
      get effective() {
        reads += 1;
        return reads === 1 ? day(29) : day(30);
      },
    };
    expect(books.carrying(BANK, 'USD', at)!.book).toEqual(eur('92'));
    expect(reads).toBe(1);
  });

  it('takes no bound as all of the history', () => {
    for (const at of [undefined, {}, { effective: undefined as never }]) {
      expect(books.carrying(BANK, 'USD', at)!.book).toEqual(eur('95'));
    }
  });
});

describe('a store', () => {
  it('is asked for the feature by name, after that of books', () => {
    expect(() => checkCommit(revaluation, { supports: ['book'], book: 'EUR' })).toThrow(
      "The store does not support 'revalues'",
    );
    expect(() => checkCommit(revaluation, {})).toThrow("The store does not support 'book'");
    expect(checkCommit(revaluation, { supports: ['book', 'revalues'], book: 'EUR' })).toBe('write');
    // the second leg alone revalues
    const second = transaction([credit(FX, eur('3')), gain], { id: 'fx2', ...on(30) });
    expect(() => checkCommit(second, { supports: ['book'], book: 'EUR' })).toThrow(
      "The store does not support 'revalues'",
    );
  });
});

describe('revalue', () => {
  it('returns a frozen transaction with the rates it used', () => {
    const entry = revalue(fields({ rates: [rate('150', 'JPY'), rate('0.95')] }))!;
    expect(Object.isFrozen(entry)).toBe(true);
    expect(Object.isFrozen(entry.legs)).toBe(true);
    expect(entry.legs.every(Object.isFrozen)).toBe(true);
    expect(entry.rates).toEqual([rate('0.95').toJSON()]);
  });

  it('says what is wrong', () => {
    const balance = fields().balances[0]!;
    const cases: [Partial<RevaluationFields>, typeof Error, string][] = [
      [{ rates: [] }, RangeError, 'No rate from USD to EUR'],
      [{ rates: [rate('1'), rate('2')] }, RangeError, 'Two rates from USD to EUR'],
      [{ rates: [{ from: 'USD' } as never] }, TypeError, 'rate must be a Rate'],
      [{ rates: [exchangeRate('EUR', 'EUR', '1')] }, RangeError, 'A rate from EUR to itself'],
      [{ balances: [] }, RangeError, 'A revaluation needs a balance'],
      [{ balances: [balance, balance] }, RangeError, 'assets:bank:usd is there twice in USD'],
      [
        { balances: [balance, { ...balance, account: LOAN }, { ...balance, account: LOAN }] },
        RangeError,
        'liabilities:loan:usd is there twice in USD',
      ],
      [
        { balances: [balance, { ...balance, account: LOAN, quantity: eur('0') }] },
        RangeError,
        "The quantity of liabilities:loan:usd is in EUR, the books' currency",
      ],
      [{ gain: BANK }, RangeError, 'The gain account assets:bank:usd is revalued'],
      [
        { balances: [{ account: BANK } as never] },
        TypeError,
        'Some of the legs of assets:bank:usd have no book',
      ],
      [
        { balances: [{ ...balance, quantity: eur('1') }] },
        RangeError,
        "The quantity of assets:bank:usd is in EUR, the books' currency",
      ],
      [
        { balances: [balance, { ...balance, account: LOAN, book: money('1', 'JPY') }] },
        RangeError,
        'Books are in EUR and JPY',
      ],
      [{ rounding: null as never }, TypeError, 'rounding must be a mode or a policy'],
    ];
    for (const [more, kind, message] of cases) {
      const error = thrown(() => revalue(fields(more)));
      expect(error).toBeInstanceOf(kind);
      expect(error.message).toContain(message);
    }
  });

  it('rounds by a policy, at its own scale and step', () => {
    const fine = revalue(
      fields({ rates: [rate('0.950123')], rounding: roundingPolicy({ scale: 4 }) }),
    )!;
    expect(String(fine.legs[0]!.amount)).toBe('3.0123 EUR');
    const coarse = revalue(
      fields({ rates: [rate('0.950123')], rounding: roundingPolicy({ increment: 5 }) }),
    )!;
    expect(String(coarse.legs[0]!.amount)).toBe('3.00 EUR');
  });

  it('reads each value it is given once', () => {
    const reads: Record<string, number> = {};
    const once = <T extends object>(name: string, value: T): T =>
      Object.defineProperties(
        {},
        Object.fromEntries(
          Object.entries(value).map(([key, field]) => [
            key,
            {
              enumerable: true,
              get: () => {
                reads[`${name}.${key}`] = (reads[`${name}.${key}`] ?? 0) + 1;
                return field as unknown;
              },
            },
          ]),
        ),
      ) as T;
    const given = rate('0.95');
    let written = 0;
    const counted = {
      toJSON: () => {
        written += 1;
        return given.toJSON();
      },
    } as unknown as Rate;
    const about = once('about', {
      ...fields({ rates: [counted], rounding: 'halfEven', key: 'k', description: 'd' }),
      balances: [once('balance', fields().balances[0]!)],
    });
    revalue(about);
    expect(written).toBe(1);
    expect(Object.values(reads).every((n) => n === 1)).toBe(true);
    expect(Object.keys(reads)).toHaveLength(12);
  });
});

describe('a stored file', () => {
  it('reads one with revaluations, and writes it back', () => {
    const stored = readFileSync(new URL('ledger-v1-revalues.json', import.meta.url), 'utf8');
    const written = JSON.parse(stored) as unknown[];
    const entries = written.map(transactionFromJSON);
    // compact, the same text: the fields are in their order
    expect(JSON.stringify(entries.map(transactionToJSON))).toBe(JSON.stringify(written));
    const books = journal({ book: 'EUR', history: entries });
    expect(books.carrying(BANK, 'USD')).toEqual({ quantity: usd('100'), book: eur('94') });
    expect(books.carrying(BANK, 'USD', { effective: day(30) })!.book).toEqual(eur('95'));
    expect(books.carrying(LOAN, 'USD', { effective: day(30) })!.book).toEqual(eur('-47.50'));
    expect(books.carrying(LOAN, 'USD')!.book).toEqual(eur('-46'));
  });
});

// random books: purchases and average cost sales of an asset and a liability, late postings and
// revaluations, some reversed. The model keeps cents of its own for every posted leg.
type Step =
  | { kind: 'buy'; loan: boolean; units: number; cost: number; late: number }
  | { kind: 'sell'; loan: boolean; part: number; price: number }
  | { kind: 'revalue'; rate: string; reverse: boolean; bank: boolean; loan: boolean };

const RATES = ['0.9', '0.95', '0.92005', '1', '1.2345'];
const step: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant('buy' as const),
    loan: fc.boolean(),
    units: fc.integer({ min: 1, max: 100_000 }),
    cost: fc.integer({ min: 0, max: 100_000 }),
    late: fc.integer({ min: 0, max: 5 }),
  }),
  fc.record({
    kind: fc.constant('sell' as const),
    loan: fc.boolean(),
    part: fc.integer({ min: 1, max: 4 }),
    price: fc.integer({ min: 1, max: 100_000 }),
  }),
  fc.record({
    kind: fc.constant('revalue' as const),
    rate: fc.constantFrom(...RATES),
    reverse: fc.boolean(),
    bank: fc.integer({ min: 0, max: 3 }).map((n) => n > 0),
    loan: fc.integer({ min: 0, max: 3 }).map((n) => n > 0),
  }),
);

interface Line {
  account: string;
  effective: number;
  quantity: bigint;
  book: bigint;
}

const cents = (amount: Money) => BigInt(amount.minor);
const euros = (n: bigint) => fromMinor(n, 'EUR');
/** Legs of either sign, which debit() and credit() don't take. */
const moved = (account: string, amount: Money, book?: Money): Leg =>
  book === undefined ? { account, amount } : { account, amount, book };
/** What a purchase or a borrowing posts: the currency at its cost, and the price paid. */
function exchanged(account: string, amount: Money, cost: Money): Leg[] {
  const units = [moved(account, amount, cost), moved(TRADE, amount.negate(), cost.negate())];
  return cost.isZero() ? units : [...units, moved(TRADE, cost), moved(CASH, cost.negate())];
}

describe('random books', () => {
  const seen = {
    sold: 0,
    loanSold: 0,
    late: 0,
    revalued: 0,
    nothing: 0,
    reversed: 0,
    two: 0,
    closed: 0,
  };

  it('agree with a model, and come to the same gain reversed or not', () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 25 }), (steps) => {
        const books = journal({ book: 'EUR' });
        const model: Line[] = [];
        let now = 10;
        let count = 0;
        const post = (entry: Transaction) => {
          books.post(entry);
          for (const { account, amount, book, revalues } of entry.legs) {
            const foreign = amount.currency === 'USD';
            model.push({
              account,
              effective: Date.parse(entry.effective),
              quantity: foreign ? cents(amount) : 0n,
              book: foreign ? cents(book!) : revalues === undefined ? 0n : cents(amount),
            });
          }
        };
        const next = () => ({ id: `t${count++}`, ...on(now) });
        const sums = (account: string, at?: number) =>
          model
            .filter((line) => line.account === account)
            .filter((line) => at === undefined || line.effective <= Date.parse(day(at)))
            .reduce(
              (sum, line) => ({
                quantity: sum.quantity + line.quantity,
                book: sum.book + line.book,
              }),
              { quantity: 0n, book: 0n },
            );
        const held = (account: string, at?: number) => {
          const found = books.carrying(
            account,
            'USD',
            at === undefined ? {} : { effective: day(at) },
          )!;
          const own = sums(account, at);
          expect([cents(found.quantity), cents(found.book)]).toEqual([own.quantity, own.book]);
          return found;
        };
        const sell = (account: string, part: number, price: number) => {
          const found = held(account);
          const whole = cents(found.quantity);
          const sign = account === BANK ? 1n : -1n;
          if (whole * sign <= 0n || cents(found.book) * sign < 0n) {
            return;
          }
          const units = fromMinor((whole * sign) / BigInt(part) || whole * sign, 'USD');
          const taken = averageCost(
            sign > 0n ? found : { quantity: found.quantity.negate(), book: found.book.negate() },
            units,
          );
          const amount = sign > 0n ? units : units.negate();
          const cost = sign > 0n ? taken : taken.negate();
          const proceeds = euros(sign * BigInt(price));
          post(
            transaction(
              [
                moved(account, amount.negate(), cost.negate()),
                moved(TRADE, amount, cost),
                moved(CASH, proceeds),
                moved(TRADE, proceeds.negate()),
              ],
              next(),
            ),
          );
          const realised = proceeds.subtract(cost);
          if (!realised.isZero()) {
            post(transaction([moved(TRADE, realised), moved(FX, realised.negate())], next()));
          }
          seen.sold += 1;
          seen.loanSold += account === LOAN ? 1 : 0;
        };
        const close = (value: string, reverse: boolean, accounts: string[]) => {
          const balances = accounts.map((account) => ({ account, ...held(account, now) }));
          const about = { balances, rates: [rate(value)], gain: FX };
          const entry = revalue({ ...about, ...next() });
          if (entry === undefined) {
            seen.nothing += 1;
            return;
          }
          post(entry);
          seen.revalued += 1;
          seen.two += entry.legs.length === 4 ? 1 : 0;
          const carried = accounts.map((account) => ({ account, ...held(account, now) }));
          for (const { quantity, book } of carried) {
            expect(book).toEqual(convert(quantity, rate(value)));
          }
          expect(revalue({ ...about, balances: carried, ...next() })).toBeUndefined();
          if (reverse) {
            post(reversal(entry, next()));
            seen.reversed += 1;
          }
        };

        for (const one of steps) {
          now += 2;
          if (one.kind === 'buy') {
            const account = one.loan ? LOAN : BANK;
            const sign = one.loan ? -1n : 1n;
            const units = fromMinor(sign * BigInt(one.units), 'USD');
            const cost = euros(sign * BigInt(one.cost));
            const dated = { ...next(), effective: day(now - one.late) };
            seen.late += one.late > 0 ? 1 : 0;
            post(transaction(exchanged(account, units, cost), dated));
          } else if (one.kind === 'sell') {
            sell(one.loan ? LOAN : BANK, one.part, one.price);
          } else {
            const accounts = [...(one.bank ? [BANK] : []), ...(one.loan ? [LOAN] : [])];
            if (accounts.length > 0) {
              close(one.rate, one.reverse, accounts);
            }
          }
        }

        // all sold, and what is left on no units taken off: the gain is what the cash says
        now += 2;
        sell(BANK, 1, 5000);
        sell(LOAN, 1, 5000);
        const left = [BANK, LOAN].map((account) => ({ account, ...held(account) }));
        const empty = left.filter(({ quantity }) => quantity.isZero());
        if (empty.length > 0) {
          const done = revalue({ balances: empty, rates: [], gain: FX, ...next() });
          if (done !== undefined) {
            post(done);
          }
        }
        const zero = [BANK, LOAN].map((account) => held(account));
        if (zero.every(({ quantity }) => quantity.isZero())) {
          expect(zero.map(({ book }) => cents(book))).toEqual([0n, 0n]);
          const net = (account: string) => books.balance(account).get('EUR') ?? eur('0');
          expect(net(FX).minor).toBe(net(CASH).minor);
          seen.closed += 1;
        }

        // the books of all accounts sum to zero
        const inBooks = books
          .transactions()
          .flatMap((entry) => entry.legs)
          .reduce((sum, line) => sum.add(line.book ?? line.amount), eur('0'));
        expect(inBooks.isZero()).toBe(true);

        // replay and the JSON form change nothing
        const again = journal({
          book: 'EUR',
          history: books
            .transactions()
            .map((entry) =>
              transactionFromJSON(JSON.parse(JSON.stringify(transactionToJSON(entry)))),
            ),
        });
        for (const account of [BANK, LOAN, TRADE]) {
          expect(again.carrying(account, 'USD')).toEqual(books.carrying(account, 'USD'));
        }
        expect(again.trialBalance()).toEqual(books.trialBalance());
      }),
      { numRuns: runs(300), seed: SEED },
    );
    for (const [kind, times] of Object.entries(seen)) {
      expect({ kind, often: times > 5 }).toEqual({ kind, often: true });
    }
  });
});
