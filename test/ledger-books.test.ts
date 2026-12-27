// Book values: what a leg is carried at, `carrying` and `averageCost`, and what the shared vectors
// can't say: the errors' text, freezing, values read once, a database store. Every name, rate and
// figure is made up.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CurrencyMismatchError, money, type Money, type RoundingMode } from '../src/index.js';
import {
  averageCost,
  checkCommit,
  credit,
  debit,
  journal,
  LedgerConflictError,
  reversal,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  UnbalancedTransactionError,
  type ChartEntry,
  type Journal,
  type Leg,
  type Output,
  type Transaction,
} from '../src/ledger.js';
import { output, outputsOf, spend } from '../src/utxo.js';
import { runs, SEED } from './fc-config.js';

const eur = (amount: string) => money(amount, 'EUR');
const usd = (amount: string) => money(amount, 'USD');
const BANK = 'assets:bank:usd';
const TRADING = 'equity:trading';
const CASH = 'assets:bank:eur';
const day = '2026-03-01';
const on = (second = 0) => ({
  effective: day,
  recorded: new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString(),
});
/** USD bought for EUR. */
const purchase = (id: string, quantity: string, cost: string) =>
  transaction(
    [
      debit(BANK, usd(quantity), eur(cost)),
      credit(TRADING, usd(quantity), eur(cost)),
      debit(TRADING, eur(cost)),
      credit(CASH, eur(cost)),
    ],
    { id, ...on() },
  );

function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
}
const refusal = (run: () => unknown) => {
  const error = thrown(run);
  return error instanceof LedgerConflictError ? error.reason : error.constructor;
};

describe('a leg with a book', () => {
  it('is what debit and credit make of a book positive or zero', () => {
    expect(debit(BANK, usd('100'), eur('92'))).toEqual({
      account: BANK,
      amount: usd('100'),
      book: eur('92'),
    });
    expect(credit(BANK, usd('100'), eur('92'))).toEqual({
      account: BANK,
      amount: usd('-100'),
      book: eur('-92'),
    });
    expect(credit(BANK, usd('1'), eur('0')).book).toEqual(eur('0'));
    expect('book' in debit(BANK, usd('1'))).toBe(false);
    expect('book' in credit(BANK, usd('1'), undefined)).toBe(false);
    for (const leg of [debit, credit]) {
      expect(thrown(() => leg(BANK, usd('1'), eur('-1'))).message).toBe(
        'A book is given positive or zero',
      );
      expect(refusal(() => leg(BANK, usd('-1'), eur('1')))).toBe(RangeError);
      expect(refusal(() => leg(BANK, usd('1'), usd('1')))).toBe(RangeError);
      for (const wrong of [null, '1', 1, { amount: '1', currency: 'EUR' }]) {
        const error = thrown(() => leg(BANK, usd('1'), wrong as never));
        expect([error.constructor, error.message]).toEqual([
          TypeError,
          'book must be Money (from this copy of ducat)',
        ]);
      }
    }
  });

  it('is copied and frozen, in a transaction and in what carrying gives', () => {
    const given = eur('92');
    const entry = purchase('a', '100', '92');
    const books = journal({ book: 'EUR', history: [entry] });
    const carried = books.carrying(BANK, 'USD')!;
    expect(debit(BANK, usd('100'), given).book).not.toBe(given);
    for (const value of [
      debit(BANK, usd('100'), given).book,
      entry.legs[0]!.book,
      carried,
      carried.quantity,
      carried.book,
      averageCost(carried, usd('1')),
      transactionFromJSON(transactionToJSON(entry)).legs[0]!.book,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    const marked = output(debit('assets:wallet', usd('1'), eur('1')));
    expect(Object.isFrozen(marked.book)).toBe(true);
  });

  it('has its book read once, wherever it is given', () => {
    let reads = 0;
    const counted = <T extends object>(value: T, name: string): T =>
      new Proxy(value, {
        get(target, key) {
          reads += Number(key === name);
          return Reflect.get(target, key) as unknown;
        },
      });
    const once = (run: () => unknown) => {
      reads = 0;
      run();
      expect(reads).toBe(1);
    };
    const line = debit('assets:wallet', usd('5'), eur('4'));
    const other = credit('equity:trading', usd('5'), eur('4'));
    once(() => transaction([counted(line, 'book'), other], { id: 'a', ...on() }));
    once(() => output(counted(line, 'book')));
    const made = transaction([output(line), other], { id: 'a', ...on() });
    const [made0] = outputsOf(made);
    once(() =>
      spend([counted(made0!, 'book')], [debit(BANK, usd('5'), eur('4'))], { id: 'b', ...on() }),
    );
    const chart = { 'assets:wallet': { outputs: true } };
    const books = journal({ chart, book: 'EUR', history: [made] });
    const of = books.carrying('assets:wallet', 'USD')!;
    for (const name of ['quantity', 'book']) {
      once(() => averageCost(counted(of, name), usd('1')));
    }
  });
});

describe('the rules of books', () => {
  const lines =
    (...legs: Leg[]) =>
    () =>
      transaction(legs, { id: 'a', ...on() });

  it('say what the books are out by', () => {
    const error = thrown(
      lines(debit(BANK, usd('100'), eur('93')), credit(TRADING, usd('100'), eur('92'))),
    ) as UnbalancedTransactionError;
    expect(error).toBeInstanceOf(UnbalancedTransactionError);
    expect(error.message).toBe('Unbalanced book values: EUR 1.00');
    expect(error.imbalances).toEqual([eur('1')]);
    expect(Object.isFrozen(error.imbalances[0])).toBe(true);
    // at the largest scale of the books
    const finer = thrown(
      lines(
        debit(BANK, usd('1'), money('0.0005', 'EUR', { scale: 4 })),
        credit(TRADING, usd('1'), eur('0')),
      ),
    );
    expect(finer.message).toBe('Unbalanced book values: EUR 0.0005');
  });

  it('are after the zero rule of the amounts', () => {
    const error = thrown(
      lines(debit(BANK, usd('100'), eur('93')), credit(TRADING, usd('99'), eur('92'))),
    );
    expect(error.message).toBe('Unbalanced transaction: USD 1.00');
  });

  it('refuse a book of the other sign than its amount', () => {
    // the books still sum to zero, so only the sign rule refuses it
    const error = thrown(
      lines(
        { account: BANK, amount: usd('100'), book: eur('92') },
        { account: TRADING, amount: usd('-100'), book: eur('92') },
        { account: CASH, amount: usd('-100'), book: eur('-184') },
        { account: CASH, amount: usd('100'), book: eur('0') },
      ),
    );
    expect([error.constructor, error.message]).toEqual([
      RangeError,
      `A leg of ${TRADING} has a book of the other sign`,
    ]);
  });

  it('hold whichever leg has the first book', () => {
    const [bought, paidIn, costIn, paid] = purchase('a', '100', '92').legs as [Leg, Leg, Leg, Leg];
    // the legs in the books' currency first
    const entry = transaction([costIn, paid, bought, paidIn], { id: 'a', ...on() });
    expect(refusal(() => journal().post(entry))).toBe('book');
    expect(refusal(lines(costIn, paid, bought, { account: TRADING, amount: usd('-100') }))).toBe(
      RangeError,
    );
  });

  it('name the leg without a book, and two currencies', () => {
    expect(thrown(lines(debit(BANK, usd('1'), eur('1')), credit(TRADING, usd('1')))).message).toBe(
      `A leg of ${TRADING} has no book`,
    );
    expect(
      thrown(lines(debit(BANK, usd('1'), eur('1')), credit(TRADING, usd('1'), money('1', 'GBP'))))
        .message,
    ).toBe('Books are in EUR and GBP');
  });
});

describe('a journal with a book currency', () => {
  it('takes a currency it knows, as a string', () => {
    expect(refusal(() => journal({ book: 'XYZ' }))).toBe(RangeError);
    expect(refusal(() => journal({ book: 1 as never }))).toBe(TypeError);
    expect(refusal(() => journal({ book: null as never }))).toBe(TypeError);
    expect(journal({ book: undefined as never }).transactions()).toEqual([]);
  });

  it('refuses books of another currency, in a replay too', () => {
    const entry = purchase('a', '100', '92');
    for (const options of [{}, { book: 'GBP' }]) {
      expect(refusal(() => journal(options).post(entry))).toBe('book');
      expect(refusal(() => journal({ ...options, history: [entry] }))).toBe('book');
    }
    expect(thrown(() => journal().post(entry)).message).toBe(
      'The books are in no currency, not EUR',
    );
    expect(thrown(() => journal({ book: 'GBP' }).post(entry)).message).toBe(
      'The books are in GBP, not EUR',
    );
  });

  it('compares every book of a retry', () => {
    const books = journal({ book: 'EUR' });
    const both = (second: string) =>
      transaction(
        [
          ...purchase('a', '100', '92').legs,
          // only the books differ between two of these: every amount is the same
          debit(BANK, usd('10'), eur(second)),
          credit(TRADING, usd('10'), eur(second)),
        ],
        { id: 'a', ...on() },
      );
    books.post(both('9'));
    expect(refusal(() => books.post(both('8')))).toBe('key');
    expect(books.post(both('9')).duplicate).toBe(true);
  });

  it('keeps nothing of a refused transaction in what it carries', () => {
    const books = journal({ book: 'EUR' });
    books.post(purchase('a', '100', '92'));
    expect(refusal(() => books.post(purchase('a', '100', '93')))).toBe('key');
    books.post(purchase('a', '100', '92'));
    expect(String(books.carrying(BANK, 'USD')!.quantity)).toBe('100.00 USD');
  });

  it('refuses a question about what carries nothing', () => {
    const books = journal({ book: 'EUR' });
    expect(refusal(() => journal().carrying(BANK, 'USD'))).toBe(RangeError);
    expect(refusal(() => books.carrying(BANK, 'EUR'))).toBe(RangeError);
    expect(refusal(() => books.carrying(BANK, 'XYZ'))).toBe(RangeError);
    expect(refusal(() => books.carrying('bank', 'USD'))).toBe(RangeError);
    expect(refusal(() => books.carrying('assets::a', 'USD'))).toBe(RangeError);
    expect(refusal(() => books.carrying(BANK, 1 as never))).toBe(TypeError);
    expect(refusal(() => books.carrying(1 as never, 'USD'))).toBe(TypeError);
  });
});

describe('averageCost', () => {
  const of = { quantity: usd('68'), book: eur('60') };

  it('takes a mode and no policy', () => {
    expect(String(averageCost(of, usd('14')))).toBe('12.35 EUR');
    expect(String(averageCost(of, usd('14'), 'floor'))).toBe('12.35 EUR');
    expect(String(averageCost(of, usd('14'), 'ceil'))).toBe('12.36 EUR');
    expect(averageCost(of, usd('14'), null as never)).toEqual(averageCost(of, usd('14')));
    for (const wrong of [5, {}, (() => 0) as never]) {
      expect(refusal(() => averageCost(of, usd('14'), wrong as never))).toBe(TypeError);
    }
    // as everywhere, an unknown mode is met when there is something to round
    expect(refusal(() => averageCost(of, usd('14'), 'up' as never))).toBe(RangeError);
  });

  it('rounds halfExpand with no mode given', () => {
    expect(String(averageCost({ quantity: usd('2'), book: eur('0.01') }, usd('1')))).toBe(
      '0.01 EUR',
    );
  });

  it('rounds the magnitude, for a liability as for an asset', () => {
    const owed = { quantity: usd('-68'), book: eur('-60') };
    expect(String(averageCost(owed, usd('14'), 'floor'))).toBe('12.35 EUR');
    expect(String(averageCost(owed, usd('68')))).toBe('60.00 EUR');
  });

  it('refuses another currency, and what is not the two of carrying', () => {
    const error = thrown(() => averageCost(of, eur('14')));
    expect(error).toBeInstanceOf(CurrencyMismatchError);
    expect(refusal(() => averageCost({ ...of, cost: eur('1') } as never, usd('1')))).toBe(
      TypeError,
    );
    expect(refusal(() => averageCost(undefined as never, usd('1')))).toBe(TypeError);
    expect(refusal(() => averageCost({ book: eur('1') } as never, usd('1')))).toBe(TypeError);
    expect(refusal(() => averageCost(of, undefined as never))).toBe(TypeError);
  });

  it('is what bigint arithmetic gives, and no more than the book', () => {
    const amount = fc.integer({ min: 1, max: 10 ** 6 });
    const counts = new Map<string, number>();
    fc.assert(
      fc.property(
        amount,
        fc.bigInt({ min: 0n, max: 10n ** 24n }),
        fc.integer({ min: 0, max: 6 }),
        amount,
        fc.constantFrom<RoundingMode>('trunc', 'expand', 'halfExpand', 'halfEven'),
        fc.boolean(),
        (quantity, units, scale, pick, mode, owed) => {
          const sign = owed ? -1 : 1;
          const carried = {
            quantity: money(String(sign * quantity), 'JPY'),
            book: money(decimal(owed ? -units : units, scale), 'EUR', { scale }),
          };
          const sold = 1 + (pick % quantity);
          const cost = averageCost(carried, money(String(sold), 'JPY'), mode);
          const at = Math.max(2, scale);
          const top = units * 10n ** BigInt(at - scale) * BigInt(sold);
          const bottom = BigInt(quantity);
          const low = top / bottom;
          const twice = 2n * (top % bottom);
          const up = {
            trunc: false,
            expand: twice > 0n,
            halfExpand: twice >= bottom,
            halfEven: twice > bottom || (twice === bottom && low % 2n === 1n),
          }[mode as 'trunc'];
          expect([cost.scale, BigInt(cost.minor)]).toEqual([at, up ? low + 1n : low]);
          expect(BigInt(cost.minor) <= units * 10n ** BigInt(at - scale)).toBe(true);
          if (sold === quantity) {
            expect(BigInt(cost.minor)).toBe(units * 10n ** BigInt(at - scale));
          }
          const name = sold === quantity ? 'whole' : twice === 0n ? 'exact' : 'rounded';
          counts.set(name, (counts.get(name) ?? 0) + 1);
        },
      ),
      { numRuns: runs(2000), seed: SEED, examples: [[4, 100n, 2, 3, 'trunc', false]] },
    );
    for (const name of ['whole', 'exact', 'rounded']) {
      expect([name, counts.get(name) ?? 0]).not.toEqual([name, 0]);
    }
  });
});

function decimal(units: bigint, scale: number): string {
  const sign = units < 0n ? '-' : '';
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  const cut = digits.length - scale;
  return sign + digits.slice(0, cut) + (scale === 0 ? '' : `.${digits.slice(cut)}`);
}

describe('outputs with books', () => {
  const WALLET = 'assets:wallet';
  const chart: Record<string, ChartEntry> = { [WALLET]: { outputs: true } };
  const made = transaction(
    [output(debit(WALLET, usd('68'), eur('60'))), credit(TRADING, usd('68'), eur('60'))],
    { id: 'a', ...on() },
  );
  const inputs = outputsOf(made);

  it('keep the book, and share it between what is spent and the change', () => {
    expect(inputs[0]!.book).toEqual(eur('60'));
    const books = journal({ chart, book: 'EUR', history: [made] });
    expect(books.unspent(WALLET)).toEqual(inputs);
    const sold = averageCost({ quantity: inputs[0]!.amount, book: inputs[0]!.book! }, usd('14'));
    const rest = inputs[0]!.book!.subtract(sold);
    const sale = spend(
      inputs,
      [output(debit(WALLET, usd('54'), rest)), debit(TRADING, usd('14'), sold)],
      { id: 'b', ...on(1) },
    );
    expect(sale.legs[0]!.book).toEqual(eur('-60'));
    books.post(sale);
    expect(books.unspent(WALLET).map((o) => String(o.book))).toEqual(['47.65 EUR']);
    books.post(reversal(sale, { id: 'c', ...on(2) }));
    expect(books.unspent(WALLET).map((o) => String(o.book))).toEqual(['60.00 EUR']);
    expect(String(books.carrying(WALLET, 'USD')!.book)).toBe('60.00 EUR');
  });

  it('are each negated by a spend', () => {
    const two = transaction(
      [
        output(debit(WALLET, usd('68'), eur('60'))),
        output(debit(WALLET, usd('10'), eur('9'))),
        credit(TRADING, usd('78'), eur('69')),
      ],
      { id: 'two', ...on() },
    );
    const sale = spend(outputsOf(two), [debit(TRADING, usd('78'), eur('69'))], {
      id: 'b',
      ...on(1),
    });
    expect(sale.legs.slice(0, 2).map((line) => line.book)).toEqual([eur('-60'), eur('-9')]);
    journal({ chart, book: 'EUR', history: [two, sale] });
  });

  it('need the feature book, whichever of the outputs found has one', () => {
    const two = transaction(
      [
        output(debit(WALLET, eur('1'))),
        output(debit(WALLET, usd('10'), eur('9'))),
        credit(CASH, eur('1')),
        credit(TRADING, usd('10'), eur('9')),
      ],
      { id: 'two', ...on() },
    );
    const [plainOne, bookedOne] = outputsOf(two);
    // a spend without books, which leaves only the found output to ask for the feature
    const sale = transaction(
      [plainOne!, bookedOne!].flatMap(({ id, account, amount }) => [
        { account, amount: amount.negate(), spends: { id } },
        { account: TRADING, amount },
      ]),
      { id: 'b', ...on(1) },
    );
    const found = {
      supports: ['outputs'] as const,
      outputs: [{ output: plainOne! }, { output: bookedOne! }],
      lastRecorded: two.recorded,
    };
    expect(thrown(() => checkCommit(sale, found, chart)).message).toBe(
      "The store does not support 'book': list it in found.supports once it does",
    );
  });

  it('are spent with their book or not at all', () => {
    const books = journal({ chart, book: 'EUR', history: [made] });
    const other: Output = { ...inputs[0]!, book: eur('59') };
    const spent = spend([other], [debit(TRADING, usd('68'), eur('59'))], { id: 'b', ...on(1) });
    expect(thrown(() => books.post(spent)).message).toBe(
      'Can\'t spend output "a:0": it is of another book value than the leg has',
    );
  });

  it('are stored by a store that lists book, and its books currency read once', () => {
    const sale = spend(inputs, [debit(TRADING, usd('68'), eur('60'))], { id: 'b', ...on(1) });
    let reads = 0;
    const found = {
      supports: ['outputs', 'book'] as const,
      outputs: [{ output: inputs[0]! }],
      lastRecorded: made.recorded,
      get book() {
        reads++;
        return 'EUR';
      },
    };
    expect(checkCommit(sale, found, chart)).toBe('write');
    expect(reads).toBe(1);
    expect(thrown(() => checkCommit(sale, { supports: ['outputs'] }, chart)).message).toBe(
      "The store does not support 'book': list it in found.supports once it does",
    );
  });
});

describe('JSON', () => {
  it('reads a file with books, and writes it back', () => {
    const stored = readFileSync(new URL('ledger-v1-books.json', import.meta.url), 'utf8');
    const written = JSON.parse(stored) as unknown[];
    const entries = written.map(transactionFromJSON);
    // compact, the same text: the fields are in their order
    expect(JSON.stringify(entries.map(transactionToJSON))).toBe(JSON.stringify(written));
    const books = journal({
      book: 'EUR',
      chart: { 'assets:wallet': { outputs: true } },
      history: entries,
    });
    const held = (account: string) => {
      const carried = books.carrying(account, 'USD')!;
      return `${carried.quantity} at ${carried.book}`;
    };
    expect([held(BANK), held('assets:wallet')]).toEqual([
      '86.00 USD at 79.65 EUR',
      '20.00 USD at 18.00 EUR',
    ]);
  });

  it('reads a book as an amount is read', () => {
    const json = transactionToJSON(purchase('a', '100', '92'));
    const withBook = (book: unknown) => ({
      ...json,
      legs: [{ ...json.legs[0], book }, ...json.legs.slice(1)],
    });
    expect(refusal(() => transactionFromJSON(withBook(null)))).toBe(TypeError);
    expect(refusal(() => transactionFromJSON(withBook({ amount: 92, currency: 'EUR' })))).toBe(
      TypeError,
    );
    expect(refusal(() => transactionFromJSON(withBook({ amount: '92', currency: 'XYZ' })))).toBe(
      RangeError,
    );
  });
});

describe('random books', () => {
  const PAIRS = [
    [BANK, 'USD'],
    ['liabilities:loan', 'USD'],
    ['assets:bank:gbp', 'GBP'],
    [TRADING, 'USD'],
    [TRADING, 'GBP'],
  ] as const;
  const step = fc.record({
    kind: fc.constantFrom(
      ...(['buy', 'buy', 'buy', 'sell', 'sell', 'sell', 'hold'] as const),
      ...(['capture', 'void', 'reverse', 'reverse', 'unbooked'] as const),
    ),
    pair: fc.nat(2),
    quantity: fc.integer({ min: 1, max: 10_000 }),
    // far apart, so that selling at an average and then reversing a purchase crosses zero
    cost: fc.oneof(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 9_000, max: 10_000 })),
    decimals: fc.constantFrom(2, 2, 3, 5),
    pick: fc.nat(),
  });
  const cents = (units: number, currency: string, scale = 2) =>
    money(decimal(BigInt(units), scale), currency, { scale });

  /** The legs of `quantity` coming to the account, going if negative, carried at `book`. */
  function moved(account: string, quantity: Money, book: Money): Leg[] {
    const [to, from] = quantity.minor > 0 ? [account, TRADING] : [TRADING, account];
    const amount = quantity.minor > 0 ? quantity : quantity.negate();
    const lines = [debit(to, amount, book), credit(from, amount, book)];
    if (book.minor !== 0) {
      const own = quantity.minor > 0 ? [TRADING, CASH] : [CASH, TRADING];
      lines.push(debit(own[0]!, book), credit(own[1]!, book));
    }
    return lines;
  }

  const summed = (books: Journal, account: string, currency: string) => {
    let quantity: Money = money('0', currency);
    let book: Money = eur('0');
    let known = true;
    for (const entry of books.transactions()) {
      for (const line of entry.pending ? [] : entry.legs) {
        if (line.account === account && line.amount.currency === currency) {
          quantity = quantity.add(line.amount);
          known &&= line.book !== undefined;
          book = book.add(line.book ?? eur('0'));
        }
      }
    }
    return known ? { quantity, book } : undefined;
  };
  const shown = (of: { quantity: Money; book: Money } | undefined) =>
    of && [of.quantity.toJSON(), of.book.toJSON()];

  it('carry what their legs sum to, and the books of all accounts sum to zero', () => {
    const counts = new Map<string, number>();
    const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
        const books = journal({ book: 'EUR' });
        const holds: Transaction[] = [];
        steps.forEach((s, index) => {
          const about = { id: `t${index}`, ...on(index) };
          const [account, currency] = PAIRS[s.pair]!;
          const sign = account.startsWith('liabilities') ? -1 : 1;
          if (s.kind === 'buy') {
            const quantity = cents(sign * s.quantity, currency);
            const cost = cents(s.cost, 'EUR', s.decimals);
            books.post(transaction(moved(account, quantity, cost), about));
          } else if (s.kind === 'sell' || s.kind === 'hold') {
            const of = books.carrying(account, currency);
            if (!of || of.quantity.minor == 0) {
              return count('nothing to sell');
            }
            const all = Math.abs(Number(of.quantity.minor));
            if (of.book.minor != 0 && of.book.minor > 0 !== of.quantity.minor > 0) {
              expect(refusal(() => averageCost(of, cents(1, currency)))).toBe(RangeError);
              return count('signs differ');
            }
            const sold = cents(1 + (s.pick % all), currency);
            const cost = averageCost(of, sold);
            const quantity = of.quantity.minor > 0 ? sold.negate() : sold;
            const entry = transaction(moved(account, quantity, cost), {
              ...about,
              ...(s.kind === 'hold' ? { pending: {} } : {}),
            });
            books.post(entry);
            if (s.kind === 'hold') {
              holds.push(entry);
            }
          } else if (s.kind === 'capture' || s.kind === 'void') {
            const [hold] = holds.splice(s.pick % Math.max(holds.length, 1), 1);
            if (!hold) {
              return count('no hold');
            }
            // a capture's books are its own: here each is halved
            const legs = hold.legs.map(({ account: name, amount, book }) => ({
              account: name,
              amount,
              ...(book && { book: book.divide(2, 'trunc') }),
            }));
            const follows = { kind: `${s.kind}s` as 'captures' | 'voids', id: hold.id };
            const halves = s.kind === 'void' ? [] : legs;
            try {
              books.post(transaction(halves, { ...about, follows }));
            } catch (error) {
              // halved legs in the books' currency can round to nothing or out of balance
              expect(error).toBeInstanceOf(RangeError);
              return count('capture refused');
            }
          } else if (s.kind === 'reverse') {
            const posted = books.transactions().filter((entry) => !entry.pending);
            const target = posted[s.pick % Math.max(posted.length, 1)];
            try {
              if (!target) {
                return count('nothing to reverse');
              }
              books.post(reversal(target, about));
            } catch (error) {
              expect(error).toBeInstanceOf(Error);
              return count('reversal refused');
            }
          } else {
            const amount = cents(s.quantity, currency);
            books.post(transaction([debit(account, amount), credit(TRADING, amount)], about));
          }
          return count(s.kind);
        });

        let total: Money = eur('0');
        for (const entry of books.transactions()) {
          if (!entry.pending && entry.legs.some((line) => line.book)) {
            for (const { amount, book } of entry.legs) {
              total = total.add(book ?? (amount as Money));
            }
          }
        }
        expect(total.minor == 0).toBe(true);
        const history = books
          .transactions()
          .map((entry) => transactionFromJSON(JSON.stringify(transactionToJSON(entry))));
        const replayed = journal({ book: 'EUR', history });
        for (const [account, currency] of PAIRS) {
          const carried = books.carrying(account, currency);
          const want = summed(books, account, currency);
          count(carried ? 'known' : 'unknown');
          expect(carried === undefined).toBe(want === undefined);
          if (carried) {
            expect(carried.quantity.equals(want!.quantity)).toBe(true);
            expect(carried.book.equals(want!.book)).toBe(true);
          }
          expect(shown(replayed.carrying(account, currency))).toEqual(shown(carried));
        }
      }),
      {
        numRuns: runs(400),
        seed: SEED,
        // a sale at the average, then the dear purchase reversed: units left, on a book below zero
        examples: [
          [
            [
              { kind: 'buy', pair: 0, quantity: 1400, cost: 9500, decimals: 2, pick: 0 },
              { kind: 'buy', pair: 0, quantity: 5400, cost: 0, decimals: 2, pick: 0 },
              { kind: 'sell', pair: 0, quantity: 1, cost: 0, decimals: 2, pick: 3999 },
              { kind: 'reverse', pair: 0, quantity: 1, cost: 0, decimals: 2, pick: 0 },
              { kind: 'sell', pair: 0, quantity: 1, cost: 0, decimals: 2, pick: 0 },
            ],
          ],
        ],
      },
    );
    for (const name of ['buy', 'sell', 'hold', 'capture', 'void', 'reverse', 'unbooked']) {
      expect([name, counts.get(name) ?? 0]).not.toEqual([name, 0]);
    }
    for (const name of ['known', 'unknown', 'signs differ']) {
      expect([name, counts.get(name) ?? 0]).not.toEqual([name, 0]);
    }
  });
});
