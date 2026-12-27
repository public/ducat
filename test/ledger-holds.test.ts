// Holds, captures, voids, expiries, `available` and floors (@ducatjs/money/ledger). The shared
// vectors (spec/vectors/ledger) check these rules against a model in Python; these cases are those
// only JavaScript can make, a store written as the reference page says, and properties.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  checkCommit,
  credit,
  debit,
  journal,
  LedgerConflictError,
  reversal,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  type ChartEntry,
  type Journal,
  type LedgerStore,
  type Leg,
  type Transaction,
  type TransactionFields,
} from '../src/entries/ledger.js';
import { exact } from '../src/exact.js';
import { fromMinor, money, type Money } from '../src/plugins/all.js';

const eur = (amount: string) => money(amount, 'EUR');
const usd = (amount: string) => money(amount, 'USD');
const NINE = '2026-03-01T09:00:00.000Z';
const TEN = '2026-03-01T10:00:00.000Z';
const day = { effective: '2026-03-01', recorded: NINE };

const move = (id: string, to: string, from: string, amount: Money, more = {}) =>
  transaction([debit(to, amount), credit(from, amount)], { id, ...day, ...more });
const hold = (id: string, amount: string, more: Partial<TransactionFields> = {}) =>
  move(id, 'liabilities:card', 'assets:bank', eur(amount), { pending: {}, ...more });
const paid = move('paid', 'assets:bank', 'income:sales', eur('100'));

const capture = (id: string, of: Transaction, legs: readonly Leg[] = of.legs, more = {}) =>
  transaction(legs, { id, ...day, follows: { kind: 'captures', id: of.id }, ...more });
const resolve = (id: string, kind: 'voids' | 'expires', of: Transaction, more = {}) =>
  transaction([], { id, ...day, follows: { kind, id: of.id }, ...more });
const part = (amount: string) => [
  debit('liabilities:card', eur(amount)),
  credit('assets:bank', eur(amount)),
];

/** What a call throws. */
function thrown(call: () => unknown): Error {
  try {
    call();
  } catch (error) {
    return error as Error;
  }
  throw new Error('nothing was thrown');
}

/** The books after `entries`, each stored. */
function books(entries: readonly Transaction[], chart?: Record<string, ChartEntry>): Journal {
  const made = journal(chart === undefined ? {} : { chart });
  for (const entry of entries) {
    expect(made.post(entry).duplicate).toBe(false);
  }
  return made;
}

const shown = (amounts: { values(): Money[] }) => amounts.values().map(String);
const ids = (entries: readonly Transaction[]) => entries.map((entry) => entry.id);

describe('a hold', () => {
  const authorised = hold('h', '30', { pending: { expires: TEN } });

  it('is stored, not posted, and lowers what is available until it is resolved', () => {
    const made = books([paid, authorised]);
    expect(shown(made.balance('assets:bank'))).toEqual(['100.00 EUR']);
    expect(shown(made.available('assets:bank'))).toEqual(['70.00 EUR']);
    // a debit lowers a liability, so there it counts too
    expect(shown(made.available('liabilities:card'))).toEqual(['-30.00 EUR']);
    // and what a hold would raise doesn't count
    expect(shown(made.available('income'))).toEqual(['100.00 EUR']);
    expect(ids(made.transactions())).toEqual(['paid', 'h']);
    expect(made.trialBalance().rows.map((row) => row.account)).toEqual([
      'assets:bank',
      'income:sales',
    ]);
    made.post(capture('c', authorised, part('25')));
    expect(shown(made.available('assets:bank'))).toEqual(['75.00 EUR']);
    expect(shown(made.available('liabilities:card'))).toEqual(['-25.00 EUR']);
    expect(made.holds()).toEqual([]);
  });

  it('takes no date, and keeps reserving after it expires', () => {
    const made = books([
      paid,
      authorised,
      move('later', 'assets:bank', 'income:sales', eur('1'), {
        effective: '2027-01-01',
        recorded: '2027-01-01T00:00:00.000Z',
      }),
    ]);
    expect(shown(made.available('assets:bank'))).toEqual(['71.00 EUR']);
    expect(ids(made.holds())).toEqual(['h']);
  });

  it('is listed at the bounds that include it and not what resolved it', () => {
    const voided = resolve('v', 'voids', authorised, { effective: '2026-03-05', recorded: TEN });
    const made = books([paid, authorised, voided]);
    expect(ids(made.holds({ effective: '2026-02-28' }))).toEqual([]);
    expect(ids(made.holds({ effective: '2026-03-04' }))).toEqual(['h']);
    expect(ids(made.holds({ effective: '2026-03-05' }))).toEqual([]);
    expect(ids(made.holds({ recorded: NINE }))).toEqual(['h']);
    expect(ids(made.holds({ recorded: NINE, effective: '2026-03-05' }))).toEqual(['h']);
    expect(ids(made.holds({}))).toEqual([]);
    expect(thrown(() => made.holds({ effective: 'now' }))).toBeInstanceOf(RangeError);
    expect(thrown(() => made.holds({ at: '2026-03-01' } as never))).toBeInstanceOf(TypeError);
    expect(thrown(() => made.holds(null as never))).toBeInstanceOf(TypeError);
  });

  it('asks available for an account as balance does', () => {
    const made = books([paid]);
    expect(thrown(() => made.available('cash'))).toBeInstanceOf(RangeError);
    expect(thrown(() => made.available('assets:'))).toBeInstanceOf(RangeError);
    expect(thrown(() => made.available(5 as never))).toBeInstanceOf(TypeError);
  });

  it('refuses a pending that would be read as one that never expires', () => {
    class Pending {
      expires = TEN;
    }
    for (const pending of [new Date(TEN), new Map([['expires', TEN]]), new Pending(), null, 1]) {
      expect(thrown(() => hold('h', '1', { pending: pending as never }))).toBeInstanceOf(TypeError);
    }
    expect(hold('h', '1', { pending: {} }).pending).toStrictEqual({});
    expect(hold('h', '1', { pending: { expires: undefined } as never }).pending).toStrictEqual({});
    const none = Object.assign(Object.create(null) as object, { expires: TEN });
    expect(hold('h', '1', { pending: none }).pending).toStrictEqual({ expires: TEN });
  });

  it('keeps a frozen copy, and reads expires once', () => {
    let reads = 0;
    const pending = {
      get expires() {
        reads += 1;
        return TEN;
      },
    };
    const held = hold('h', '1', { pending });
    expect(reads).toBe(1);
    expect(held.pending).not.toBe(pending);
    expect(Object.isFrozen(held.pending)).toBe(true);
    const made = books([paid, held]);
    expect(Object.isFrozen(made.byId('h')!.pending)).toBe(true);
    expect(Object.isFrozen(made.holds())).toBe(true);
    expect(Object.isFrozen(made.holds({ recorded: NINE }))).toBe(true);
    expect(made.holds()).not.toBe(made.holds());
    const resolved = resolve('v', 'voids', held);
    expect(Object.isFrozen(resolved.follows)).toBe(true);
    expect(Object.isFrozen(resolved.legs)).toBe(true);
    const written = transactionToJSON(held);
    expect(written.pending).toStrictEqual({ expires: TEN });
    expect(written.pending).not.toBe(held.pending);
  });

  it('is not reversed, and neither is a void or an expiry; a capture is', () => {
    for (const entry of [
      authorised,
      resolve('v', 'voids', authorised),
      resolve('x', 'expires', authorised, { recorded: TEN }),
    ]) {
      const error = thrown(() => reversal(entry, { id: 'r', ...day }));
      expect(error).toBeInstanceOf(RangeError);
      expect(error.message).toBe("A hold, void or expiry can't be reversed");
    }
    const taken = capture('c', authorised);
    const back = reversal(taken, { id: 'r', ...day });
    expect(back.legs.map((line) => String(line.amount))).toEqual(['-30.00 EUR', '30.00 EUR']);
    expect('pending' in back).toBe(false);
  });

  it('is not made by the builders of other transactions', () => {
    const fields = { id: 'r', ...day, pending: {} };
    expect(thrown(() => reversal(paid, fields as never))).toBeInstanceOf(TypeError);
  });
});

describe('a refusal of what follows says why', () => {
  const held = hold('h', '30', { pending: { expires: TEN } });
  const forever = hold('f', '1');
  const voided = resolve('v', 'voids', held);
  const taken = capture('c', held);
  const expired = resolve('x', 'expires', held, { recorded: TEN });
  const back = (of: string) =>
    transaction(part('1'), { id: 'r', ...day, follows: { kind: 'reverses', id: of } });

  it.each([
    [[], voided, 'No transaction "h" is stored'],
    [[], capture('c2', paid, part('1')), 'Transaction "paid" is not a hold'],
    [[held, voided], capture('c2', held), 'Transaction "h" already has a void'],
    [[held, taken], resolve('v2', 'voids', held), 'Transaction "h" already has a capture'],
    [[held, expired], resolve('v2', 'voids', held, { recorded: TEN }), 'already has an expiry'],
    [
      [held],
      capture('c', held, held.legs, { effective: '2026-02-28' }),
      'Transaction "h" can\'t have a capture effective before 2026-03-01',
    ],
    [[held], capture('c', held, part('31')), 'The capture takes more than "h" holds'],
    [[held], capture('c', held, held.legs, { recorded: TEN }), `"h" expired at ${TEN}`],
    [[forever], resolve('x', 'expires', forever), '"f" doesn\'t expire'],
    [[held], resolve('x', 'expires', held), `"h" doesn't expire by ${NINE}`],
    [[held], back('h'), 'A hold, void or expiry can\'t be reversed: "h"'],
    [[held, voided], back('v'), 'A hold, void or expiry can\'t be reversed: "v"'],
    [[held, taken], back('h'), 'A hold, void or expiry can\'t be reversed: "h"'],
  ])('after %#', (before, entry, message) => {
    const made = books([paid, ...before]);
    const error = thrown(() => made.post(entry)) as LedgerConflictError;
    expect(error.reason).toBe('follows');
    expect(error.message).toContain(message);
  });
});

describe('a floor', () => {
  const chart = { assets: { floor: [] }, 'assets:bank': { floor: [eur('-50')] } };

  it('names the account, what would be available and itself', () => {
    const made = books([paid], chart);
    const error = thrown(() => made.post(hold('h', '150.01'))) as LedgerConflictError;
    expect(error.reason).toBe('floor');
    expect(error.message).toBe(
      'assets:bank would have -50.01 EUR available, below its floor of -50.00 EUR',
    );
    expect(made.holds()).toEqual([]);
    expect(thrown(() => made.post(move('t', 'expenses:x', 'assets:till', usd('1')))).message).toBe(
      'assets:till would have -1.00 USD available, below its floor of 0.00 USD',
    );
  });

  it('is copied from the chart, each amount read once', () => {
    const reads: string[] = [];
    const counted = <T extends object>(name: string, value: T) =>
      new Proxy(value, {
        get(target, key) {
          reads.push(`${name}.${String(key)}`);
          return Reflect.get(target, key) as unknown;
        },
      });
    const amounts = [counted('a', eur('-50')), counted('b', usd('-1'))];
    const entry = counted('entry', { floor: counted('floor', amounts) });
    const made = journal({ chart: { 'assets:bank': entry } });
    for (const name of ['entry.floor', 'floor.length', 'floor.0', 'floor.1']) {
      expect(reads.filter((read) => read === name)).toHaveLength(1);
    }
    for (const name of ['a', 'b']) {
      for (const field of ['minor', 'currency', 'scale']) {
        expect(reads.filter((read) => read === `${name}.${field}`)).toHaveLength(1);
      }
    }
    // the caller's list and Money are not the journal's
    amounts.length = 0;
    expect(made.post(move('t', 'expenses:x', 'assets:bank', eur('50'))).duplicate).toBe(false);
    const own = eur('-1');
    const list: Money[] = [own];
    const other = journal({ chart: { 'assets:bank': { floor: list } } });
    Object.assign(own, { minor: -100_000 });
    list.push(usd('-1000'));
    expect(
      thrown(() => other.post(move('t', 'expenses:x', 'assets:bank', eur('2')))),
    ).toBeInstanceOf(LedgerConflictError);
    expect(
      thrown(() => other.post(move('u', 'expenses:x', 'assets:bank', usd('2')))),
    ).toBeInstanceOf(LedgerConflictError);
  });

  it.each([
    [{}, TypeError],
    [{ floor: undefined, type: undefined }, TypeError],
    [{ floor: null }, TypeError],
    [{ floor: eur('1') }, TypeError],
    [{ floor: [undefined] }, TypeError],
    [{ floor: [{ amount: '1', currency: 'EUR' }] }, TypeError],
    [{ floor: [eur('1'), eur('2')] }, RangeError],
  ])('of an entry %j is refused', (entry, error) => {
    const options = { chart: { x: entry as ChartEntry } };
    expect(thrown(() => journal(options))).toBeInstanceOf(error);
    expect(thrown(() => checkCommit(paid, {}, options.chart))).toBeInstanceOf(error);
  });

  it('is asked of a settlement, as of any plain posting', () => {
    const made = books([], { assets: { floor: [] } });
    const note = { on: 'assets:bank', account: 'income:rounding' };
    const owed = transaction([], {
      id: 'n',
      ...day,
      residuals: [{ ...note, amount: exact(eur('-1')) }],
    });
    made.post(owed);
    const settled = transaction(
      [credit('assets:bank', eur('1')), debit('income:rounding', eur('1'))],
      {
        id: 's',
        ...day,
      },
    );
    expect((thrown(() => made.post(settled)) as LedgerConflictError).reason).toBe('floor');
  });
});

describe('checkCommit and holds', () => {
  const held = hold('h', '30', { key: 'kh' });
  const supports = ['pending' as const];
  const found = { lastRecorded: NINE };
  const plain = move('p', 'assets:bank', 'income:sales', eur('1'), { key: 'kp' });
  const back = (of: string) =>
    transaction(part('1'), { id: 'r', ...day, follows: { kind: 'reverses', id: of } });

  it.each([
    ['t', held, {}],
    ['t, a void', resolve('v', 'voids', paid), {}],
    ['byId', plain, { byId: hold('p', '1', { key: 'other' }) }],
    ['byKey', plain, { byKey: hold('q', '1', { key: 'kp' }) }],
    ['target', back('h'), { target: held }],
    [
      'targetFollowedBy',
      back('paid'),
      { target: paid, targetFollowedBy: resolve('v', 'voids', paid) },
    ],
  ])('asks for pending when %s needs it', (_, entry, more) => {
    const given = { ...found, ...more };
    expect(thrown(() => checkCommit(entry, given)).message).toMatch(/does not support 'pending'/);
    expect(thrown(() => checkCommit(entry, given, undefined, undefined)).message).toMatch(
      /does not support 'pending'/,
    );
    // listed, it is decided by the rules
    const decided = () => checkCommit(entry, { ...given, supports });
    try {
      expect(decided()).toBe('write');
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerConflictError);
    }
  });

  it('reads each entry of available once', () => {
    const reads: string[] = [];
    const counted = <T extends object>(name: string, value: T) =>
      new Proxy(value, {
        get(target, key) {
          reads.push(`${name}.${String(key)}`);
          return Reflect.get(target, key) as unknown;
        },
      });
    const available = counted('list', [
      counted('one', { account: 'assets:bank', amount: eur('30') }),
      counted('two', { account: 'liabilities:card', amount: eur('0') }),
    ]);
    const chart = { assets: { floor: [] } };
    const given = { supports: ['pending', 'floors'] as ('pending' | 'floors')[], available };
    expect(checkCommit(held, given, chart)).toBe('write');
    for (const name of ['list.length', 'list.0', 'list.1', 'one.account', 'one.amount']) {
      expect(reads.filter((read) => read === name)).toHaveLength(1);
    }
  });
});

describe('JSON', () => {
  it('reads a file with a hold, a partial capture, a void and an expiry', () => {
    const stored = readFileSync(new URL('ledger-v1-pending.json', import.meta.url), 'utf8');
    const written = JSON.parse(stored) as unknown[];
    const entries = written.map(transactionFromJSON);
    expect(
      entries.map((entry) => entry.follows?.kind ?? (entry.pending ? 'hold' : 'plain')),
    ).toEqual(['plain', 'hold', 'captures', 'hold', 'voids', 'hold', 'expires', 'hold']);
    expect(entries.map(transactionToJSON)).toEqual(written);
    // compact, the same text: the fields are in their order
    expect(JSON.stringify(entries.map(transactionToJSON))).toBe(JSON.stringify(written));
    const made = journal({ history: entries });
    expect(shown(made.balance('assets:bank'))).toEqual(['75.00 EUR']);
    expect(shown(made.available('assets:bank'))).toEqual(['70.00 EUR']);
    expect(ids(made.holds())).toEqual(['auth-4']);
  });
});

// --- a store written as the reference page says --------------------------------------------------

/** The page's tables and their two queries, in memory. */
function holdStore(chart: Record<string, ChartEntry>) {
  interface Row {
    readonly body: string;
    readonly id: string;
    readonly follows: string | undefined;
    readonly pending: boolean;
  }
  const rows: Row[] = [];
  const legs: { row: Row; account: string; currency: string; amount: bigint }[] = [];
  let lastRecorded: string | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  const order: Transaction[] = [];
  const pause = () => Promise.resolve();
  const read = (row: Row | undefined) =>
    row === undefined ? undefined : transactionFromJSON(row.body);
  const resolved = ({ id }: Row) => rows.some((other) => other.follows === id);

  async function openHolds(): Promise<Transaction[]> {
    await pause();
    return rows.filter((row) => row.pending && !resolved(row)).map((row) => read(row)!);
  }

  /** In cents; `sign` is 1 for a debit-normal account and -1 for a credit-normal one. */
  async function standing(account: string, currency: string, sign: bigint) {
    await pause();
    let sum = 0n;
    for (const leg of legs) {
      if (
        leg.account === account &&
        leg.currency === currency &&
        (!leg.row.pending || (leg.amount * sign < 0n && !resolved(leg.row)))
      ) {
        sum += leg.amount;
      }
    }
    return { account, amount: fromMinor(sign * sum, currency) };
  }

  const store: LedgerStore = {
    commit(entry) {
      const body = JSON.stringify(transactionToJSON(entry));
      const given = transactionFromJSON(body);
      const done = lock.then(async () => {
        order.push(given);
        const key = given.key ?? given.id;
        const followed = given.follows?.id;
        const byKey = rows.find((row) => (read(row)!.key ?? row.id) === key);
        const found = {
          byKey: read(byKey),
          byId: read(rows.find((row) => row.id === given.id)),
          target: read(rows.find((row) => row.id === followed)),
          targetFollowedBy:
            followed === undefined ? undefined : read(rows.find((row) => row.follows === followed)),
          lastRecorded,
          supports: ['pending' as const, 'floors' as const],
          available: await Promise.all(
            Array.from(
              new Map(
                given.legs.map(({ account, amount }) => [
                  `${account} ${amount.currency}`,
                  { account, currency: amount.currency },
                ]),
              ).values(),
              ({ account, currency }) =>
                standing(account, currency, /^(assets|expenses)/.test(account) ? 1n : -1n),
            ),
          ),
        };
        if (checkCommit(given, found, chart) === 'duplicate') {
          return { transaction: found.byKey!, duplicate: true };
        }
        await pause();
        if (
          rows.some(
            (row) => row.id === given.id || (followed !== undefined && row.follows === followed),
          )
        ) {
          throw new Error('unique constraint');
        }
        const row = { body, id: given.id, follows: followed, pending: given.pending !== undefined };
        rows.push(row);
        for (const { account, amount } of given.legs) {
          legs.push({ row, account, currency: amount.currency, amount: BigInt(amount.minor) });
        }
        lastRecorded = given.recorded;
        return { transaction: given, duplicate: false };
      });
      lock = done.catch(() => undefined);
      return done;
    },
  };
  return { store, order, openHolds };
}

const settled = (commit: Promise<{ duplicate: boolean }>) =>
  commit.then(
    ({ duplicate }) => (duplicate ? 'duplicate' : 'stored'),
    (error: LedgerConflictError) => error.reason ?? String(error),
  );

describe('a store written as the page says, with holds', () => {
  const chart = { 'assets:bank': { floor: [] } };
  const held = hold('h', '30');

  it('stores one of two captures of a hold, and a retry of it is a duplicate', async () => {
    const { store } = holdStore(chart);
    await store.commit(paid);
    await store.commit(held);
    const first = capture('c1', held, part('20'));
    const results = await Promise.all(
      [first, capture('c2', held, part('10')), first].map((entry) => settled(store.commit(entry))),
    );
    expect(results).toEqual(['stored', 'follows', 'duplicate']);
  });

  it('stores a capture or a void, not both', async () => {
    const { store, openHolds } = holdStore(chart);
    await store.commit(paid);
    await store.commit(held);
    expect(ids(await openHolds())).toEqual(['h']);
    const results = await Promise.all(
      [capture('c', held), resolve('v', 'voids', held)].map((entry) =>
        settled(store.commit(entry)),
      ),
    );
    expect(results).toEqual(['stored', 'follows']);
    expect(await openHolds()).toEqual([]);
  });

  it('stores one of two holds that together pass a floor', async () => {
    const { store } = holdStore(chart);
    await store.commit(paid);
    const results = await Promise.all(
      [hold('a', '60'), hold('b', '60')].map((entry) => settled(store.commit(entry))),
    );
    expect(results).toEqual(['stored', 'floor']);
  });
});

// --- properties -----------------------------------------------------------------------------------

const ACCOUNTS = [
  'assets:bank',
  'assets:bank:eur',
  'assets:card',
  'liabilities:due',
  'income:sales',
];
const FLOORS = {
  'assets:bank': { floor: [eur('-50')] },
  'assets:card': { floor: [] },
  'liabilities:due': { floor: [eur('-10'), usd('2')] },
};

const line = fc.record({
  account: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }),
  cents: fc.integer({ min: -4000, max: 4000 }).filter((n) => n !== 0),
});
const posting = fc.record({
  currency: fc.constantFrom('EUR', 'EUR', 'USD'),
  lines: fc.array(line, { minLength: 1, maxLength: 3 }),
  last: fc.integer({ min: 0, max: ACCOUNTS.length - 1 }),
});
const step = fc.record({
  kind: fc.constantFrom(
    'plain',
    'hold',
    'hold',
    'captures',
    'captures',
    'part',
    'voids',
    'expires',
    'reverses',
  ),
  posting,
  pick: fc.nat(),
  expires: fc.option(fc.integer({ min: 1, max: 5 })),
  later: fc.integer({ min: 0, max: 2 }),
});
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

const instant = (second: number) => new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString();

function legsOf({ currency, lines, last }: Step['posting']): Leg[] {
  const legs = lines.map(({ account, cents }) => ({
    account: ACCOUNTS[account]!,
    amount: fromMinor(cents, currency),
  }));
  const rest = -lines.reduce((sum, { cents }) => sum + cents, 0);
  return rest === 0
    ? legs
    : [...legs, { account: ACCOUNTS[last]!, amount: fromMinor(rest, currency) }];
}

/** Half of each leg of a two-sided posting: `n` of the smaller of each pair. */
function partOf(of: Transaction): Leg[] {
  const debits = of.legs.filter((leg) => leg.amount.minor > 0);
  const credits = of.legs.filter((leg) => leg.amount.minor < 0);
  const cents = Math.min(Number(debits[0]!.amount.minor), -Number(credits[0]!.amount.minor));
  const taken = Math.ceil(cents / 2);
  return [
    { account: debits[0]!.account, amount: fromMinor(taken, debits[0]!.amount.currency) },
    { account: credits[0]!.account, amount: fromMinor(-taken, credits[0]!.amount.currency) },
  ];
}

const sign = (account: string) => (/^(assets|expenses)/.test(account) ? 1 : -1);
const under = (name: string, account: string) => name === account || name.startsWith(`${account}:`);

/** What is available, in cents, recounted from the stored transactions alone. */
function recount(
  stored: readonly Transaction[],
  account: string,
  currency: string,
  byName = false,
): number {
  const gone = new Set(
    stored
      .filter((t) => t.follows !== undefined && t.follows.kind !== 'reverses')
      .map((t) => t.follows!.id),
  );
  let sum = 0;
  for (const t of stored) {
    for (const { account: name, amount } of t.legs) {
      const counts = byName ? name === account : under(name, account);
      if (
        counts &&
        amount.currency === currency &&
        (!t.pending || (!gone.has(t.id) && sign(account) * Number(amount.minor) < 0))
      ) {
        sum += sign(account) * Number(amount.minor);
      }
    }
  }
  return sum;
}

const cents = (made: Journal, account: string, currency: string) =>
  Number(made.available(account).get(currency as 'EUR')?.minor ?? 0);

const floorOf = (account: string, currency: string): number | undefined => {
  const entry = FLOORS[account as keyof typeof FLOORS] as { floor: Money[] } | undefined;
  return entry && Number(entry.floor.find((m) => m.currency === currency)?.minor ?? 0);
};

/** Posts what the steps say into books and a store, and checks each step. */
function run(list: readonly Step[], reversals: boolean, tally: Map<string, number>) {
  const made = journal({ chart: FLOORS });
  const sent: Transaction[] = [];
  const outcomes: string[] = [];
  let second = 0;
  for (const [index, s] of list.entries()) {
    second += s.later;
    const id = `t${index}`;
    const more = { id, effective: '2026-03-01', recorded: instant(second) };
    const stored = made.transactions();
    const holds = stored.filter((t) => t.pending);
    const open = made.holds();
    // mostly an open hold, now and then one that is resolved
    const pool = s.pick % 8 === 0 || open.length === 0 ? holds : open;
    const of = pool[s.pick % Math.max(pool.length, 1)];
    let entry: Transaction;
    if (s.kind === 'hold' || (s.kind !== 'plain' && s.kind !== 'reverses' && of === undefined)) {
      const pending = s.expires === null ? {} : { expires: instant(second + s.expires) };
      entry = transaction(legsOf(s.posting), { ...more, pending });
    } else if (s.kind === 'captures') {
      entry = transaction(of!.legs, { ...more, follows: { kind: 'captures', id: of!.id } });
    } else if (s.kind === 'part') {
      entry = transaction(partOf(of!), { ...more, follows: { kind: 'captures', id: of!.id } });
    } else if (s.kind === 'voids' || s.kind === 'expires') {
      entry = transaction([], { ...more, follows: { kind: s.kind, id: of!.id } });
    } else if (s.kind === 'reverses' && reversals) {
      const posted = stored.filter((t) => !t.pending && t.legs.length > 0);
      if (posted.length === 0) {
        continue;
      }
      entry = reversal(posted[s.pick % posted.length]!, more);
    } else {
      entry = transaction(legsOf(s.posting), more);
    }
    const before = ACCOUNTS.flatMap((account) =>
      ['EUR', 'USD'].map((currency) => [
        cents(made, account, currency),
        recount(stored, account, currency, true),
      ]),
    );
    sent.push(entry);
    let outcome = 'stored';
    try {
      made.post(entry);
    } catch (error) {
      outcome = (error as LedgerConflictError).reason;
    }
    outcomes.push(outcome);
    const kind = entry.pending ? 'hold' : (entry.follows?.kind ?? 'plain');
    tally.set(`${kind} ${outcome}`, (tally.get(`${kind} ${outcome}`) ?? 0) + 1);

    const after = made.transactions();
    let at = 0;
    for (const account of ACCOUNTS) {
      for (const currency of ['EUR', 'USD']) {
        const [rolled, alone] = before[at++]!;
        const now = cents(made, account, currency);
        expect(now).toBe(recount(after, account, currency));
        if (outcome === 'stored' && entry.follows && entry.follows.kind !== 'reverses') {
          expect(now).toBeGreaterThanOrEqual(rolled!);
        }
        const floor = floorOf(account, currency);
        if (floor !== undefined && !reversals) {
          // at or above it, or not lowered
          const own = recount(after, account, currency, true);
          expect(own >= floor || own >= alone!).toBe(true);
        }
      }
    }
  }
  return { made, sent, outcomes };
}

const steps = fc.array(step, { minLength: 1, maxLength: 30 });

describe('properties of holds', () => {
  it.each([false, true])(
    'keeps available a recount, and floors unless reversed (reversals: %s)',
    (reversals) => {
      const tally = new Map<string, number>();
      fc.assert(
        fc.property(steps, (list) => {
          const { made } = run(list, reversals, tally);
          const stored = made.transactions();
          const resolutions = stored.flatMap((t) =>
            t.follows && t.follows.kind !== 'reverses' ? [t.follows.id] : [],
          );
          expect(new Set(resolutions).size).toBe(resolutions.length);
          expect(ids(made.holds())).toEqual(
            ids(stored.filter((t) => t.pending && !resolutions.includes(t.id))),
          );
          for (const { debit: dr, credit: cr } of made.trialBalance().totals) {
            expect(dr.equals(cr)).toBe(true);
          }
          // the same books without their holds, voids and expiries
          const bare = journal();
          for (const t of stored) {
            if (!t.pending && t.legs.length > 0) {
              const { follows: _, ...plain } = transactionToJSON(t);
              bare.post(transactionFromJSON(plain));
            }
          }
          expect(made.trialBalance()).toEqual(bare.trialBalance());
          const replayed = journal({ chart: FLOORS, history: stored });
          for (const account of [...ACCOUNTS, 'assets']) {
            expect(shown(replayed.balance(account))).toEqual(shown(made.balance(account)));
            expect(shown(replayed.available(account))).toEqual(shown(made.available(account)));
          }
          expect(ids(replayed.holds())).toEqual(ids(made.holds()));
        }),
        { numRuns: 300 },
      );
      // that each kind was both stored and refused, whatever the seed
      if (process.env['TALLY']) {
        console.log(Object.fromEntries(tally));
      }
      const least = { plain: 20, hold: 100, captures: 30, voids: 10, expires: 3 };
      for (const [kind, count] of Object.entries(least)) {
        expect(tally.get(`${kind} stored`) ?? 0).toBeGreaterThan(count);
        expect(
          tally.get(`${kind} ${kind === 'plain' || kind === 'hold' ? 'floor' : 'follows'}`) ?? 0,
        ).toBeGreaterThan(count);
      }
      if (reversals) {
        expect(tally.get('reverses stored') ?? 0).toBeGreaterThan(20);
      }
    },
  );

  it('are decided by a store as by journal(), for commits that interleave', async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const { sent, outcomes, made } = run(list, true, new Map());
        const { store, openHolds } = holdStore(FLOORS);
        const results = await Promise.all(sent.map((entry) => settled(store.commit(entry))));
        expect(results).toEqual(outcomes);
        expect(ids(await openHolds())).toEqual(ids(made.holds()));
      }),
    );
  });
});
