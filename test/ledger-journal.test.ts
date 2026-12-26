// The journal of @ducatjs/money/ledger: what it refuses, what it stores and what it reports. The
// shared vectors (spec/vectors/ledger) check the same rules against a model in Python; these cases
// are those only JavaScript can make, and random sequences against a model of their own.
import { runInNewContext } from 'node:vm';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  credit,
  debit,
  journal,
  LedgerConflictError,
  transaction,
  UnbalancedTransactionError,
  type AccountType,
  type Journal,
  type Transaction,
} from '../src/entries/ledger.js';
import { bag, money } from '../src/plugins/all.js';

const eur = (amount: string) => money(amount, 'EUR');
const at = '2026-03-01T09:00:00.000Z';

function move(id: string, to = 'assets:bank', from = 'income:sales', extra: object = {}) {
  return transaction([debit(to, eur('1.50')), credit(from, eur('1.50'))], {
    id,
    effective: '2026-03-01',
    recorded: at,
    ...extra,
  });
}

/** What a call throws: the class, or the reason of a conflict. */
function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof LedgerConflictError ? error.reason : (error as Error).constructor;
  }
  return undefined;
}

/** Everything a journal can be asked, as values that compare. */
function reports(books: Journal) {
  const trial = books.trialBalance();
  return {
    ids: books.transactions().map((entry) => entry.id),
    last: books.lastRecorded(),
    assets: String(books.balance('assets').values()),
    rows: trial.rows.map((row) => `${row.account} ${row.debit} ${row.credit}`),
    totals: trial.totals.map((total) => `${total.debit} ${total.credit}`),
  };
}

describe('post', () => {
  it('applies a transaction’s rules to what it is given, and stores nothing', () => {
    const books = journal();
    books.post(move('a'));
    const before = reports(books);
    const good = { id: 'b', effective: '2026-03-01', recorded: at };
    const line = (account: unknown, amount: unknown) => ({ account, amount });
    const bad: [object, unknown][] = [
      [
        { ...good, legs: [line('assets', eur('1')), line('income', eur('-2'))] },
        UnbalancedTransactionError,
      ],
      [{ ...good, legs: [line('assets', eur('0')), line('income', eur('0'))] }, RangeError],
      [{ ...good, legs: [line('assets', 1), line('income', eur('-1'))] }, TypeError],
      [{ ...good, legs: [line('assets:', eur('1')), line('income', eur('-1'))] }, RangeError],
      [{ ...good, legs: [] }, RangeError],
      // what a later ducat adds is refused, not dropped
      [{ ...move('b'), key: 'order-7' }, TypeError],
      [{ ...move('b'), follows: { kind: 'reverses', id: 'a' } }, TypeError],
      // and so for a retry: the rules of a transaction come before idempotency
      [{ ...move('a'), recorded: 'yesterday' }, RangeError],
      [{ ...move('a'), pending: true }, TypeError],
    ];
    for (const [entry, expected] of bad) {
      expect(refusal(() => books.post(entry as Transaction))).toBe(expected);
    }
    expect(reports(books)).toEqual(before);
  });

  it('stores its own frozen copy', () => {
    const amount = eur('1');
    const given = {
      id: 'a',
      effective: '2026-03-01',
      recorded: at,
      metadata: { k: 'v' },
      legs: [
        { account: 'assets', amount },
        { account: 'income', amount: eur('-1') },
      ],
    };
    const books = journal();
    const posted = books.post(given);
    expect(posted.duplicate).toBe(false);
    expect(posted.transaction).not.toBe(given);
    expect(Object.isFrozen(posted.transaction)).toBe(true);
    expect(Object.isFrozen(posted.transaction.legs[0]!.amount)).toBe(true);

    given.id = 'changed';
    given.metadata.k = 'changed';
    given.legs[0]!.account = 'expenses';
    (amount as unknown as { minor: number }).minor = 999;
    expect(books.byId('a')).toBe(posted.transaction);
    expect(books.byId('a')!.metadata).toEqual({ k: 'v' });
    expect(String(books.balance('assets').get('EUR'))).toBe('1.00 EUR');
  });

  it('returns the stored transaction for a retry, whatever its recorded time', () => {
    const books = journal();
    const first = books.post(move('a', 'assets', 'income', { metadata: { x: '1', y: '2' } }));
    books.post(move('b', 'assets', 'income', { recorded: '2026-03-02T00:00:00.000Z' }));
    for (const recorded of [undefined, '2020-01-01T00:00:00.000Z', at]) {
      const again = books.post({
        id: 'a',
        effective: '2026-03-01',
        ...(recorded === undefined ? {} : { recorded }),
        description: '',
        metadata: { y: '2', x: '1' },
        legs: [
          { account: 'assets', amount: money('1.500', 'EUR', { scale: 3 }) },
          { account: 'income', amount: eur('-1.50') },
        ],
      });
      expect(again.duplicate).toBe(true);
      expect(again.transaction).toBe(first.transaction);
    }
    expect(books.transactions()).toHaveLength(2);
  });

  it.each<[string, object]>([
    ['another effective date', { effective: '2026-03-02' }],
    ['a description', { description: 'x' }],
    ['metadata of another value', { metadata: { x: '2' } }],
    ['metadata of another key', { metadata: { z: '1' } }],
    ['more metadata', { metadata: { x: '1', y: '1' } }],
    ['no metadata', { metadata: undefined }],
  ])('refuses the same id with %s (key)', (_, change) => {
    const books = journal();
    const first = move('a', 'assets', 'income', { metadata: { x: '1' } });
    books.post(first);
    expect(refusal(() => books.post({ ...first, ...change }))).toBe('key');
  });

  it('compares the metadata it holds, not what Object.prototype lends it', () => {
    const books = journal();
    const first = move('a', 'assets', 'income', { metadata: { extra: '1' } });
    books.post(first);
    const prototype = Object.prototype as unknown as Record<string, unknown>;
    prototype['extra'] = '1';
    try {
      expect(refusal(() => books.post({ ...first, metadata: { other: '1' } }))).toBe('key');
    } finally {
      delete prototype['extra'];
    }
  });

  it('compares legs in order, by account, currency and value', () => {
    const books = journal();
    const first = move('a', 'assets', 'income');
    books.post(first);
    const [one, two] = first.legs;
    const usd = money('1.50', 'USD');
    for (const legs of [
      [two!, one!],
      [one!, two!, one!, two!],
      [debit('expenses', eur('1.50')), two!],
      [debit('assets', eur('1.51')), credit('income', eur('1.51'))],
      [debit('assets', usd), credit('income', usd)],
    ]) {
      expect(refusal(() => books.post({ ...first, legs }))).toBe('key');
    }
  });

  it('checks the id, then recorded, then the accounts', () => {
    const books = journal();
    books.post(move('a'));
    const early = { recorded: '2026-03-01T08:59:59.999Z' };
    expect(refusal(() => books.post(move('a', 'nowhere', 'income', early)))).toBe('key');
    expect(refusal(() => books.post(move('b', 'nowhere', 'income', early)))).toBe('recorded');
    expect(refusal(() => books.post(move('b', 'nowhere', 'income', { recorded: undefined })))).toBe(
      RangeError,
    );
    expect(refusal(() => books.post(move('b', 'nowhere')))).toBe('account');
    expect(books.transactions()).toHaveLength(1);
    expect(books.lastRecorded()).toBe(at);
  });

  it('refuses with a LedgerConflictError that says why', () => {
    const books = journal();
    expect(() => books.post(move('a', 'bank'))).toThrow(
      expect.objectContaining({
        name: 'LedgerConflictError',
        reason: 'account',
        message: 'No prefix of the chart types bank',
      }),
    );
    const error = new LedgerConflictError('key', 'why');
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(RangeError);
    expect(String(error)).toBe('LedgerConflictError: why');
  });
});

describe('the chart', () => {
  const typed = (books: Journal, account: string) =>
    refusal(() => books.balance(account)) === undefined;

  it('refuses an entry, a type or a name that isn’t one', () => {
    const cases: [unknown, unknown][] = [
      [{ bank: {} }, TypeError],
      [{ bank: { type: 'asset', floor: 0 } }, TypeError],
      [{ bank: Object.create({ outputs: true }, { type: { value: 'asset' } }) }, TypeError],
      [{ bank: null }, TypeError],
      [{ bank: 'asset' }, TypeError],
      [{ bank: { type: 1 } }, TypeError],
      [{ bank: { type: 'assets' } }, RangeError],
      [{ bank: { type: '' } }, RangeError],
      [{ 'bank:': { type: 'asset' } }, RangeError],
      [{ ' bank': { type: 'asset' } }, RangeError],
      [new Map([['bank', { type: 'asset' }]]), TypeError],
      [[], TypeError],
      [null, TypeError],
      ['chart', TypeError],
    ];
    for (const [chart, expected] of cases) {
      expect(refusal(() => journal({ chart: chart as never }))).toBe(expected);
    }
  });

  it('takes an entry set to undefined as absent, and an object of another realm', () => {
    const books = journal({ chart: { assets: undefined as never } });
    expect(typed(books, 'assets')).toBe(true);
    const other = runInNewContext('({ bank: { type: "asset" } })') as never;
    expect(typed(journal({ chart: other }), 'bank')).toBe(true);
  });

  it('does not mind what a library adds to Object.prototype', () => {
    const prototype = Object.prototype as unknown as Record<string, unknown>;
    prototype['extra'] = 1;
    try {
      const books = journal({ chart: { bank: { type: 'asset' } } });
      books.post(move('a', 'bank'));
      expect(String(books.balance('bank', {}).get('EUR'))).toBe('1.50 EUR');
    } finally {
      delete prototype['extra'];
    }
  });

  it('is copied, and each value read once', () => {
    let reads = 0;
    const entry = {
      get type(): AccountType {
        return reads++ === 0 ? 'asset' : ('nonsense' as AccountType);
      },
    };
    const chart: Record<string, { type: AccountType }> = { bank: entry };
    const books = journal({ chart });
    chart['till'] = { type: 'asset' };
    delete chart['bank'];
    expect(reads).toBe(1);
    expect(typed(books, 'bank')).toBe(true);
    expect(typed(books, 'till')).toBe(false);
  });
});

describe('the longest prefix of a long name', () => {
  const chart = {
    'assets:bank': { type: 'liability' },
    'a:b:c': { type: 'expense' },
  } as const;

  /** The balance of `account` after one debit to it: its sign shows the type. */
  function signed(account: string): string {
    const books = journal({ chart });
    books.post(move('a', account));
    return String(books.balance(account).get('EUR'));
  }

  it.each([
    // shorter than the chart's longest name, exactly as long, and longer
    ['assets', '1.50 EUR'],
    ['assets:bank', '-1.50 EUR'],
    ['assets:bank:eur', '-1.50 EUR'],
    // a ':' just where the longest name ends, and a name that ends inside a segment
    ['assets:bank:x', '-1.50 EUR'],
    ['assets:banking', '1.50 EUR'],
    ['assets:banking:x', '1.50 EUR'],
    ['assets:ban', '1.50 EUR'],
    ['a:b:c', '1.50 EUR'],
    ['a:b:c:d:e', '1.50 EUR'],
  ])('types %s by whole segments', (account, balance) => {
    expect(signed(account)).toBe(balance);
  });

  it.each(['a', 'a:b', 'a:bc', 'a:b:cd', 'x:assets'])('types %s by none', (account) => {
    expect(refusal(() => signed(account))).toBe('account');
  });

  // a lookup that reads each prefix takes minutes here, far over the time limit
  it('takes time in proportion to the name', () => {
    const account = `assets${':a'.repeat(100_000)}`;
    expect(signed(account)).toBe('1.50 EUR');
  });
});

describe('the options', () => {
  it('are refused when they aren’t the two there are', () => {
    for (const bad of [null, 1, [], { store: {} }, { history: {} }, { history: null }]) {
      expect(refusal(() => journal(bad as never))).toBe(TypeError);
    }
    const none = { chart: undefined, history: [] } as never;
    expect(journal(none).transactions()).toEqual([]);
  });

  it('load history by the rules of post', () => {
    const a = move('a');
    expect(journal({ history: [a, a] }).transactions()).toHaveLength(1);
    const early = move('b', 'assets', 'income', { recorded: '2020-01-01T00:00:00.000Z' });
    expect(refusal(() => journal({ history: [a, early] }))).toBe('recorded');
    expect(refusal(() => journal({ history: [move('c', 'bank')] }))).toBe('account');
    expect(refusal(() => journal({ history: [a, { ...a, description: 'x' }] }))).toBe('key');
    // a hole is no transaction
    // oxlint-disable-next-line unicorn/no-new-array
    expect(refusal(() => journal({ history: new Array<Transaction>(1) }))).toBe(TypeError);
  });

  it('read history by its length and indexes, not its iterator', () => {
    class Hidden extends Array<Transaction> {
      override *[Symbol.iterator](): ArrayIterator<Transaction> {}
    }
    const history = Hidden.from({ length: 1 }, () => move('a'));
    expect(journal({ history }).transactions()).toHaveLength(1);
  });
});

describe('reports', () => {
  it('refuse a date bound that isn’t one', () => {
    const books = journal();
    books.post(move('a'));
    const cases: [unknown, unknown][] = [
      [null, TypeError],
      [[], TypeError],
      ['2026-03-01', TypeError],
      [{ asOf: '2026-03-01' }, TypeError],
      [{ effective: 1 }, TypeError],
      [{ effective: null }, TypeError],
      [{ effective: new Date(0) }, TypeError],
      [{ recorded: 1 }, TypeError],
      [{ effective: '2026-02-30' }, RangeError],
      [{ effective: at }, RangeError],
      [{ recorded: '2026-03-01' }, RangeError],
      [{ effective: '2026-03-01', recorded: '' }, RangeError],
    ];
    for (const [bounds, expected] of cases) {
      expect(refusal(() => books.balance('assets', bounds as never))).toBe(expected);
      expect(refusal(() => books.trialBalance(bounds as never))).toBe(expected);
    }
    const none = { effective: undefined, recorded: undefined } as never;
    expect(String(books.balance('assets', none).get('EUR'))).toBe('1.50 EUR');
  });

  it('read each bound once', () => {
    const books = journal();
    books.post(move('a'));
    let reads = 0;
    const bounds = {
      get effective() {
        return reads++ === 0 ? '2026-02-01' : '2026-04-01';
      },
    };
    expect(books.balance('assets', bounds).values()).toEqual([]);
    expect(reads).toBe(1);
  });

  it('give a MoneyBag, empty for a typed account without legs', () => {
    const books = journal();
    books.post(move('a'));
    books.post(move('b', 'income:sales', 'assets:bank'));
    expect(books.balance('expenses').values()).toEqual([]);
    expect(books.balance('assets')).toBeInstanceOf(bag().constructor);
    expect(String(books.balance('assets').get('EUR'))).toBe('0.00 EUR');
    expect(refusal(() => books.balance('bank'))).toBe(RangeError);
    expect(refusal(() => books.balance('assets:'))).toBe(RangeError);
    expect(refusal(() => books.balance(1 as never))).toBe(TypeError);
  });

  it('look transactions up by id, and hand out a list that can’t change the books', () => {
    const books = journal();
    const { transaction: stored } = books.post(move('a'));
    expect(books.get('a')).toBe(stored);
    expect(books.byId('a')).toBe(stored);
    expect(books.get('b')).toBeUndefined();
    expect(books.byId('')).toBeUndefined();
    expect(refusal(() => books.get(undefined as never))).toBe(TypeError);
    expect(refusal(() => books.byId(1 as never))).toBe(TypeError);
    const list = books.transactions();
    expect(Object.isFrozen(list)).toBe(true);
    books.post(move('b'));
    expect(list).toHaveLength(1);
    expect(journal().lastRecorded()).toBeUndefined();
  });
});

// --- random sequences against a model that shares no code ----------------------------------------

const ACCOUNTS = [
  'assets',
  'assets:bank',
  'assets:bank:eur',
  'assets:banking',
  'assets:fees',
  'assets:fees:card',
  'liabilities:tax',
  'income',
  'expenses:rent',
  '__proto__:constructor',
  'other',
];
const DATES = ['2025-12-31', '2026-02-28', '2026-03-01', '2026-03-02'];
const EXPONENT: Record<string, number> = { EUR: 2, JPY: 0, KWD: 3 };
const CHART: Record<string, AccountType> = {
  assets: 'asset',
  liabilities: 'liability',
  equity: 'equity',
  income: 'income',
  expenses: 'expense',
  'assets:fees': 'income',
  ['__proto__']: 'asset',
};

interface Line {
  account: string;
  currency: string;
  /** in units of 10^-scale */
  units: bigint;
  scale: number;
}
interface Entry {
  id: string;
  effective: string;
  recorded: string | undefined;
  lines: Line[];
}

const instant = (second: number) => new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString();

const pair = fc.record({
  from: fc.constantFrom(...ACCOUNTS),
  to: fc.constantFrom(...ACCOUNTS),
  currency: fc.constantFrom('EUR', 'JPY', 'KWD'),
  finer: fc.constantFrom(0, 0, 1),
  units: fc.oneof(fc.bigInt(1n, 500n), fc.constant(2n ** 60n)),
});

const step = fc.record({
  id: fc.nat(8),
  effective: fc.constantFrom(...DATES),
  // the clock can step back, stand still or be left out
  tick: fc.option(fc.integer({ min: -2, max: 5 }), { nil: undefined, freq: 8 }),
  pairs: fc.array(pair, { minLength: 1, maxLength: 3 }),
  /** post an earlier step's transaction again */
  again: fc.option(fc.nat(20), { nil: undefined, freq: 3 }),
  /** and, when posting it again, what to change in it */
  change: fc.constantFrom('nothing', 'nothing', 'amounts', 'account', 'order'),
});

function entries(steps: readonly (typeof step extends fc.Arbitrary<infer T> ? T : never)[]) {
  const made: Entry[] = [];
  let second = 0;
  for (const { id, effective, tick, pairs, again, change } of steps) {
    second += Math.max(tick ?? 0, 0);
    const earlier = again === undefined ? undefined : made[again % (made.length || 1)];
    const recorded = tick === undefined ? undefined : instant(second + Math.min(tick, 0));
    made.push(
      earlier !== undefined
        ? { ...earlier, recorded, lines: changed(earlier.lines, change) }
        : {
            id: `t${id}`,
            effective,
            recorded,
            lines: pairs.flatMap(({ from, to, currency, finer, units }) => {
              const scale = EXPONENT[currency]! + finer;
              return [
                { account: to, currency, units, scale },
                { account: from, currency, units: -units, scale },
              ];
            }),
          },
    );
  }
  return made;
}

/** The lines of a retry that isn't one, still balanced; or the same lines. */
function changed(lines: Line[], change: string): Line[] {
  if (change === 'amounts') {
    return lines.map((line) => ({ ...line, units: line.units * 2n }));
  }
  if (change === 'account') {
    const account = lines[0]!.account === 'income' ? 'assets' : 'income';
    return [{ ...lines[0]!, account }, ...lines.slice(1)];
  }
  return change === 'order' ? lines.toReversed() : lines;
}

const toTransaction = ({ id, effective, recorded, lines }: Entry): Transaction => ({
  id,
  effective,
  ...(recorded === undefined ? {} : { recorded }),
  legs: lines.map(({ account, currency, units, scale }) => ({
    account,
    amount: money(decimal(units, scale), currency, { scale }),
  })),
});

function decimal(units: bigint, scale: number): string {
  const digits = String(units < 0n ? -units : units).padStart(scale + 1, '0');
  const point = digits.length - scale;
  const fraction = scale === 0 ? '' : `.${digits.slice(point)}`;
  return `${units < 0n ? '-' : ''}${digits.slice(0, point)}${fraction}`;
}

const typeInModel = (account: string): AccountType | undefined =>
  Object.entries(CHART)
    .filter(([prefix]) => `${account}:`.startsWith(`${prefix}:`))
    .sort(([a], [b]) => b.length - a.length)[0]?.[1];

/** The outcome of posting `entry` to a model that holds `stored`, which it adds it to. */
function postToModel(stored: Entry[], entry: Entry): string {
  const before = stored.find((other) => other.id === entry.id);
  const content = (of: Entry) =>
    JSON.stringify([
      of.effective,
      // by value: in thousandths of a unit finer than any scale here
      of.lines.map((line) => [
        line.account,
        line.currency,
        String(line.units * 10n ** BigInt(8 - line.scale)),
      ]),
    ]);
  if (before !== undefined) {
    return content(before) === content(entry) ? 'duplicate' : 'key';
  }
  if (entry.recorded === undefined) {
    return 'range';
  }
  if (stored.some((other) => other.recorded! > entry.recorded!)) {
    return 'recorded';
  }
  if (entry.lines.some((line) => typeInModel(line.account) === undefined)) {
    return 'account';
  }
  stored.push(entry);
  return 'stored';
}

/** Sums by key: units and the largest scale, keys in the order first seen. */
function sum(lines: readonly Line[], key: (line: Line) => string) {
  const sums = new Map<string, { units: bigint; scale: number }>();
  for (const line of lines) {
    const before = sums.get(key(line)) ?? { units: 0n, scale: 0 };
    const scale = Math.max(before.scale, line.scale);
    const units =
      before.units * 10n ** BigInt(scale - before.scale) +
      line.units * 10n ** BigInt(scale - line.scale);
    sums.set(key(line), { units, scale });
  }
  return sums;
}

const within = (stored: readonly Entry[], upTo?: string, known?: string) =>
  stored
    .filter((entry) => upTo === undefined || entry.effective <= upTo)
    .filter((entry) => known === undefined || entry.recorded! <= known)
    .flatMap((entry) => entry.lines);

function modelBalance(lines: readonly Line[], account: string): string[] {
  const sign = ['asset', 'expense'].includes(typeInModel(account)!) ? 1n : -1n;
  const under = lines.filter((line) => `${line.account}:`.startsWith(`${account}:`));
  return [...sum(under, (line) => line.currency)].map(
    ([currency, { units, scale }]) => `${decimal(sign * units, scale)} ${currency}`,
  );
}

function modelTrialBalance(lines: readonly Line[]) {
  // NUL sorts before every character of these names, so joined keys sort as the pairs do
  const rows = [...sum(lines, (line) => `${line.account}\0${line.currency}`)].sort(([a], [b]) =>
    a < b ? -1 : 1,
  );
  const totals = [...sum(lines, (line) => line.currency)].sort(([a], [b]) => (a < b ? -1 : 1));
  return {
    rows: rows.map(([key, { units, scale }]) => {
      const [account, currency] = key.split('\0');
      const debitUnits = units > 0n ? units : 0n;
      const creditUnits = units < 0n ? -units : 0n;
      return `${account} ${currency} ${decimal(debitUnits, scale)} ${decimal(creditUnits, scale)}`;
    }),
    totals: totals.map(([currency, { scale }]) => {
      const debits = rows
        .filter(([key, row]) => key.endsWith(`\0${currency}`) && row.units > 0n)
        .reduce((all, [, row]) => all + row.units * 10n ** BigInt(scale - row.scale), 0n);
      return `${currency} ${decimal(debits, scale)} ${decimal(debits, scale)}`;
    }),
  };
}

const chart = {
  'assets:fees': { type: 'income' },
  ['__proto__']: { type: 'asset' },
} as const;

function expectModel(books: Journal, stored: readonly Entry[], upTo?: string, known?: string) {
  // a bound set to undefined is absent
  const bounds = { effective: upTo, recorded: known } as { effective?: string };
  const lines = within(stored, upTo, known);
  for (const account of ACCOUNTS.filter((name) => typeInModel(name) !== undefined)) {
    const values = books.balance(account, bounds).values();
    expect(values.map((value) => `${value.toJSON().amount} ${value.currency}`)).toEqual(
      modelBalance(lines, account),
    );
  }
  const trial = books.trialBalance(bounds);
  const text = (value: { toJSON(): { amount: string } }) => value.toJSON().amount;
  expect({
    rows: trial.rows.map(
      (row) => `${row.account} ${row.currency} ${text(row.debit)} ${text(row.credit)}`,
    ),
    totals: trial.totals.map(
      (total) => `${total.currency} ${text(total.debit)} ${text(total.credit)}`,
    ),
  }).toEqual(modelTrialBalance(lines));
}

describe('a journal of random posts', () => {
  const steps = fc.array(step, { maxLength: 25 });
  const date = fc.option(fc.constantFrom(...DATES), { nil: undefined });
  const time = fc.option(fc.integer({ min: -2, max: 60 }).map(instant), { nil: undefined });

  it('answers as the model does, and so does its replay', () => {
    fc.assert(
      fc.property(steps, date, time, (made, upTo, known) => {
        const books = journal({ chart });
        const stored: Entry[] = [];
        for (const entry of entries(made)) {
          const expected = postToModel(stored, entry);
          const before = books.transactions().length;
          const outcome = refusal(() => {
            const posted = books.post(toTransaction(entry));
            expect(posted.duplicate).toBe(expected === 'duplicate');
            expect(posted.transaction).toBe(books.byId(entry.id));
          });
          expect(outcome).toBe(
            expected === 'stored' || expected === 'duplicate'
              ? undefined
              : expected === 'range'
                ? RangeError
                : expected,
          );
          expect(books.transactions()).toHaveLength(before + (expected === 'stored' ? 1 : 0));
        }
        const replayed = journal({ chart, history: books.transactions() });
        expect(replayed.transactions()).toEqual(books.transactions());
        expect(replayed.lastRecorded()).toBe(books.lastRecorded());
        for (const each of [books, replayed]) {
          expectModel(each, stored);
          expectModel(each, stored, upTo, known);
        }
      }),
      { numRuns: 200 },
    );
  });
});
