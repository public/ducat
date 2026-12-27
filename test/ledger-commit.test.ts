// Idempotency keys, reversals and the check a store makes (@ducatjs/money/ledger). The shared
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
  type Journal,
  type LedgerStore,
  type Leg,
  type Transaction,
  type TransactionFields,
} from '../src/entries/ledger.js';
import { money } from '../src/plugins/all.js';

const eur = (amount: string) => money(amount, 'EUR');
const at = '2026-03-01T09:00:00.000Z';

function move(
  id: string,
  more: Partial<TransactionFields> = {},
  to = 'assets:bank',
  from = 'income:sales',
  amount = '1.50',
): Transaction {
  return transaction([debit(to, eur(amount)), credit(from, eur(amount))], {
    id,
    effective: '2026-03-01',
    recorded: at,
    ...more,
  });
}

const undo = (of: Transaction, id: string, more: Partial<TransactionFields> = {}) =>
  reversal(of, { id, effective: of.effective, recorded: at, ...more });

/** What a call throws: the class, or the reason of a conflict. */
function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof LedgerConflictError ? error.reason : (error as Error).constructor;
  }
  return undefined;
}

describe('a key', () => {
  it('makes a retry under a new id write nothing and return the stored one', () => {
    const books = journal();
    const first = books.post(move('inv-7', { key: 'order-7' }));
    const again = books.post(move('inv-8', { key: 'order-7' }));
    expect(again).toEqual({ transaction: first.transaction, duplicate: true });
    expect(again.transaction.id).toBe('inv-7');
    expect(books.transactions()).toHaveLength(1);
    expect(books.get('order-7')).toBe(first.transaction);
    expect(books.get('inv-7')).toBeUndefined();
    expect(books.byId('inv-7')).toBe(first.transaction);
    expect(books.byId('order-7')).toBeUndefined();
  });

  it('may be another transaction’s id', () => {
    const books = journal();
    books.post(move('inv-7', { key: 'order-7' }));
    expect(books.post(move('order-7', { key: 'inv-7' })).duplicate).toBe(false);
    expect(books.get('inv-7')?.id).toBe('order-7');
    expect(books.byId('inv-7')?.id).toBe('inv-7');
  });

  it('is stored and written as given, one equal to the id too', () => {
    const books = journal();
    const { transaction: stored } = books.post(move('a', { key: 'a' }));
    expect(stored.key).toBe('a');
    expect(transactionToJSON(stored).key).toBe('a');
    expect(books.post(move('a')).duplicate).toBe(true);
    expect('key' in transactionToJSON(move('a'))).toBe(false);
  });

  it('is refused for another id, another key or other content', () => {
    const books = journal();
    books.post(move('a', { key: 'k' }));
    expect(refusal(() => books.post(move('a', { key: 'other' })))).toBe('id');
    expect(refusal(() => books.post(move('a')))).toBe('id');
    expect(refusal(() => books.post(move('b', { key: 'k', effective: '2026-03-02' })))).toBe('key');
    expect(books.transactions()).toHaveLength(1);
  });

  it.each([
    ['', RangeError],
    [1, TypeError],
    [null, TypeError],
  ])('of %j is refused', (key, error) => {
    expect(refusal(() => move('a', { key: key as string }))).toBe(error);
    expect(refusal(() => transactionFromJSON({ ...transactionToJSON(move('a')), key }))).toBe(
      error,
    );
  });
});

describe('reversal', () => {
  const paid = transaction(
    [
      debit('assets:bank', money('1.005', 'EUR', { scale: 3 })),
      debit('expenses:fees', money('3', 'JPY')),
      credit('assets:receivable', money('1.005', 'EUR', { scale: 3 })),
      credit('assets:bank', money('3', 'JPY')),
    ],
    { id: 'pay', effective: '2026-03-02', key: 'k', description: 'd', metadata: { a: 'b' } },
  );

  it('negates the legs in order and follows the id, taking nothing else', () => {
    const back = reversal(paid, { id: 'rev', effective: '2026-03-03' });
    expect(back).toEqual({
      id: 'rev',
      effective: '2026-03-03',
      follows: { kind: 'reverses', id: 'pay' },
      legs: back.legs,
    });
    expect(back.legs.map((leg) => `${leg.account} ${leg.amount}`)).toEqual([
      'assets:bank -1.005 EUR',
      'expenses:fees -3 JPY',
      'assets:receivable 1.005 EUR',
      'assets:bank 3 JPY',
    ]);
    expect(Object.isFrozen(back.follows)).toBe(true);
    // the JSON is the caller's to change
    expect(Object.isFrozen(transactionToJSON(back).follows)).toBe(false);
    expect(transactionFromJSON(transactionToJSON(back))).toEqual(back);
  });

  it('takes the key, so a reversal sent again under a new id is a retry, not a second one', () => {
    const books = journal();
    const sale = books.post(move('a')).transaction;
    const first = books.post(undo(sale, 'r1', { key: 'refund-1' })).transaction;
    expect(first.key).toBe('refund-1');
    expect(books.post(undo(sale, 'r2', { key: 'refund-1' }))).toEqual({
      transaction: first,
      duplicate: true,
    });
  });

  it('takes the description', () => {
    expect(reversal(paid, { id: 'r', effective: '2026-03-03', description: 'why' })).toHaveProperty(
      'description',
      'why',
    );
  });

  it('takes the metadata', () => {
    const metadata = { ticket: '7' };
    expect(reversal(paid, { id: 'r', effective: '2026-03-03', metadata }).metadata).toEqual(
      metadata,
    );
  });

  it('refuses follows among its fields (TypeError), and unknown ones', () => {
    const fields = { id: 'rev', effective: '2026-03-03' };
    const follows = { kind: 'reverses', id: 'pay' };
    for (const more of [{ follows }, { follows: null }, { legs: [] }, { pending: true }]) {
      expect(refusal(() => reversal(paid, { ...fields, ...more }))).toBe(TypeError);
    }
    expect(reversal(paid, { ...fields, follows: undefined } as typeof fields).id).toBe('rev');
  });

  it('applies a transaction’s rules to what it reverses and to what it makes', () => {
    const fields = { id: 'rev', effective: '2026-03-03' };
    expect(refusal(() => reversal({ ...paid, id: '' }, fields))).toBe(RangeError);
    expect(refusal(() => reversal(null as never, fields))).toBe(TypeError);
    // a field of a later ducat, which the reversal would not undo
    const later = { ...paid, output: true } as unknown as Transaction;
    expect(refusal(() => reversal(later, fields))).toBe(TypeError);
    expect(refusal(() => reversal(paid, { ...fields, effective: 'soon' }))).toBe(RangeError);
    expect(refusal(() => reversal(paid, undefined as never))).toBe(TypeError);
  });

  it('builds one dated before its target, which posting refuses', () => {
    const books = journal();
    const sale = books.post(move('a')).transaction;
    const early = undo(sale, 'b', { effective: '2026-02-28' });
    expect(early.effective).toBe('2026-02-28');
    expect(refusal(() => books.post(early))).toBe('follows');
  });

  it('reads each value once', () => {
    const reads: Record<string, number> = {};
    const fields = { id: 'rev', effective: '2026-03-03', recorded: at, key: 'k', description: 'd' };
    const counted = new Proxy(
      { ...fields, metadata: undefined, follows: undefined },
      {
        get(target, name: string) {
          reads[name] = (reads[name] ?? 0) + 1;
          return Reflect.get(target, name) as unknown;
        },
      },
    );
    // left undefined, which the types don't allow for every field
    reversal(paid, counted as unknown as Parameters<typeof reversal>[1]);
    expect(Math.max(...Object.values(reads))).toBe(1);
  });
});

describe('follows', () => {
  it.each([
    ['another kind', { kind: 'settles', id: 'a' }, RangeError],
    ['an empty id', { kind: 'reverses', id: '' }, RangeError],
    ['no kind', { id: 'a' }, TypeError],
    ['no id', { kind: 'reverses' }, TypeError],
    ['another field', { kind: 'reverses', id: 'a', note: '' }, TypeError],
    ['null', null, TypeError],
    ['a string', 'a', TypeError],
    ['an array', [], TypeError],
  ])('with %s is refused', (_, follows, error) => {
    const fields = { follows } as unknown as Partial<TransactionFields>;
    expect(refusal(() => move('b', fields))).toBe(error);
    expect(refusal(() => transactionFromJSON({ ...transactionToJSON(move('b')), follows }))).toBe(
      error,
    );
  });

  it('is checked on a transaction built by hand', () => {
    const books = journal();
    books.post(move('a'));
    const hand = transaction(
      [credit('assets:bank', eur('1.50')), debit('income:sales', eur('1.50'))],
      { id: 'b', effective: '2026-03-01', recorded: at, follows: { kind: 'reverses', id: 'a' } },
    );
    expect(books.post(hand).duplicate).toBe(false);
    expect(refusal(() => books.post({ ...hand, id: 'c' }))).toBe('follows');
  });

  it('is part of the content', () => {
    const books = journal();
    const back = undo(books.post(move('a')).transaction, 'b');
    books.post(back);
    const { follows: _, ...plain } = back;
    expect(refusal(() => books.post(plain))).toBe('key');
    expect(books.post(back).duplicate).toBe(true);
  });

  it('a reversal can be reversed once, and the original stays reversed', () => {
    const books = journal();
    const sale = books.post(move('a')).transaction;
    const back = books.post(undo(sale, 'b')).transaction;
    books.post(undo(back, 'c'));
    expect(String(books.balance('assets').get('EUR'))).toBe('1.50 EUR');
    expect(refusal(() => books.post(undo(sale, 'd')))).toBe('follows');
    expect(refusal(() => books.post(undo(back, 'd')))).toBe('follows');
  });

  it('takes a target whose legs were read back at the currency’s exponent', () => {
    const books = journal();
    const coarse = transaction(
      [
        debit('assets', money('1', 'EUR', { scale: 0 })),
        credit('income', money('1', 'EUR', { scale: 0 })),
      ],
      { id: 'a', effective: '2026-03-01', recorded: at },
    );
    books.post(coarse);
    const stored = transactionFromJSON(transactionToJSON(coarse));
    expect(stored.legs[0]!.amount.scale).not.toBe(coarse.legs[0]!.amount.scale);
    expect(books.post(undo(stored, 'b')).duplicate).toBe(false);
  });

  it('a refused reversal leaves its target to be reversed', () => {
    const books = journal();
    const sale = books.post(move('a', { recorded: at })).transaction;
    expect(
      refusal(() => books.post(undo(sale, 'b', { recorded: '2026-01-01T00:00:00.000Z' }))),
    ).toBe('recorded');
    expect(books.post(undo(sale, 'b')).duplicate).toBe(false);
  });
});

describe('checkCommit', () => {
  const sale = move('a');
  const held = { byKey: sale, byId: sale, lastRecorded: at };

  it('says write or duplicate', () => {
    expect(checkCommit(sale, {})).toBe('write');
    expect(checkCommit(sale, held)).toBe('duplicate');
  });

  it('applies a transaction’s rules to it and to everything found', () => {
    const bad = { ...sale, id: '' };
    expect(refusal(() => checkCommit(bad, {}))).toBe(RangeError);
    for (const name of ['byKey', 'byId', 'target', 'targetFollowedBy']) {
      expect(refusal(() => checkCommit(sale, { ...held, [name]: bad }))).toBe(RangeError);
      expect(refusal(() => checkCommit(sale, { ...held, [name]: null }))).toBe(TypeError);
    }
  });

  it('refuses a found that is no object or holds an unknown field (TypeError)', () => {
    for (const found of [undefined, null, 'x', [], { suports: [] }, { byid: sale }]) {
      expect(refusal(() => checkCommit(sale, found as never))).toBe(TypeError);
    }
    expect(checkCommit(sale, { features: undefined } as object)).toBe('write');
  });

  it('refuses a targetFollowedBy recorded after lastRecorded, as any one found (RangeError)', () => {
    const target = move('a');
    const first = undo(target, 'b', { recorded: instant(1) });
    const found = { target, targetFollowedBy: first, lastRecorded: at };
    expect(refusal(() => checkCommit(undo(target, 'c'), found))).toBe(RangeError);
  });

  it('types accounts by the chart, or by the five default prefixes', () => {
    const till = move('t', {}, 'till');
    expect(refusal(() => checkCommit(till, {}))).toBe('account');
    expect(checkCommit(till, {}, { till: { type: 'asset' } })).toBe('write');
    expect(refusal(() => checkCommit(till, {}, null as never))).toBe(TypeError);
    expect(refusal(() => checkCommit(till, {}, { till: { type: 'cash' as 'asset' } }))).toBe(
      RangeError,
    );
  });

  it('takes a retry of a reversal that its target lists, with byId and not without', () => {
    const back = undo(sale, 'b');
    const found = {
      byKey: back,
      byId: back,
      target: sale,
      targetFollowedBy: back,
      lastRecorded: at,
    };
    expect(checkCommit(back, found)).toBe('duplicate');
    expect(refusal(() => checkCommit(back, { ...found, byId: undefined }))).toBe(RangeError);
  });

  it('reads each value once', () => {
    const reads: Record<string, number> = {};
    const counted = new Proxy(
      {
        byKey: sale,
        byId: sale,
        target: undefined,
        targetFollowedBy: undefined,
        lastRecorded: at,
        carried: undefined,
        supports: undefined,
        outputs: undefined,
      },
      {
        get(target, name: string) {
          reads[name] = (reads[name] ?? 0) + 1;
          return Reflect.get(target, name) as unknown;
        },
      },
    );
    expect(checkCommit(sale, counted)).toBe('duplicate');
    expect(Object.values(reads)).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  });
});

/**
 * A store as the reference page describes one: rows in JSON, unique on the id, on the effective key
 * and on the followed id, and one lock that puts commits in line. Every await can interleave.
 */
function mapStore() {
  const byId = new Map<string, string>();
  const byKey = new Map<string, string>();
  const byFollowed = new Map<string, string>();
  let lastRecorded: string | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  const order: Transaction[] = [];
  const pause = () => Promise.resolve();

  async function load(table: Map<string, string>, key: string): Promise<Transaction | undefined> {
    await pause();
    const row = table.get(key);
    return row === undefined ? undefined : transactionFromJSON(row);
  }

  const store: LedgerStore = {
    commit(entry) {
      // one copy, checked, so that what is checked is what is written
      const row = JSON.stringify(transactionToJSON(entry));
      const given = transactionFromJSON(row);
      const done = lock.then(async () => {
        order.push(given);
        const key = given.key ?? given.id;
        const followed = given.follows?.id;
        const found = {
          byKey: await load(byKey, key),
          byId: await load(byId, given.id),
          target: followed === undefined ? undefined : await load(byId, followed),
          targetFollowedBy: followed === undefined ? undefined : await load(byFollowed, followed),
          lastRecorded,
        };
        if (checkCommit(given, found) === 'duplicate') {
          return { transaction: found.byKey!, duplicate: true };
        }
        await pause();
        // the three unique constraints: a database refuses the row, it doesn't overwrite one
        if (byId.has(given.id) || byKey.has(key) || byFollowed.has(followed ?? '')) {
          throw new Error('unique constraint');
        }
        byId.set(given.id, row);
        byKey.set(key, row);
        if (followed !== undefined) {
          byFollowed.set(followed, row);
        }
        lastRecorded = given.recorded;
        return { transaction: given, duplicate: false };
      });
      lock = done.catch(() => undefined);
      return done;
    },
  };
  return { store, order, sizes: () => [byId.size, byKey.size] };
}

const DATES = ['2026-02-28', '2026-03-01', '2026-03-02'];
const instant = (second: number) => new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString();

const step = fc.record({
  id: fc.integer({ min: 0, max: 7 }),
  key: fc.option(fc.integer({ min: 0, max: 7 }), { freq: 3 }),
  reverses: fc.option(fc.integer({ min: 0, max: 30 }), { freq: 2 }),
  effective: fc.constantFrom(...DATES),
  later: fc.integer({ min: -1, max: 3 }),
  amount: fc.constantFrom('1.00', '2.50'),
  again: fc.option(fc.integer({ min: 0, max: 30 }), { freq: 4 }),
});
const steps = fc.array(step, { maxLength: 25 });
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

/** The transactions that the steps send: new ones, reversals of earlier ones and resends. */
function sent(list: readonly Step[]): Transaction[] {
  const out: Transaction[] = [];
  let second = 10;
  list.forEach((s, index) => {
    second += s.later;
    const earlier = (n: number) => out[n % out.length]!;
    if (s.again !== null && out.length > 0) {
      out.push(earlier(s.again));
      return;
    }
    const more = {
      effective: s.effective,
      recorded: instant(second),
      ...(s.key === null ? {} : { key: `k${s.key}` }),
    };
    // a fresh id mostly, so that enough posts are stored
    const id = s.id === 0 && out.length > 0 ? earlier(index).id : `t${index}`;
    if (s.reverses !== null && out.length > 0) {
      out.push(reversal(earlier(s.reverses), { id, ...more }));
    } else {
      out.push(move(id, more, 'assets:bank', 'income:sales', s.amount));
    }
  });
  return out;
}

function outcome(books: Journal, entry: Transaction): string {
  try {
    const { duplicate, transaction: stored } = books.post(entry);
    return duplicate ? `duplicate of ${stored.id}` : 'stored';
  } catch (error) {
    return (error as LedgerConflictError).reason;
  }
}

/** The balances and trial balance within `bounds`. */
function view(books: Journal, bounds?: { effective?: string; recorded?: string }) {
  return {
    assets: String(books.balance('assets', bounds).values()),
    rows: books
      .trialBalance(bounds)
      .rows.map((row) => `${row.account} ${row.currency} ${row.debit} ${row.credit}`),
  };
}

describe('the books', () => {
  it('have no function that edits or deletes, and nothing returned changes them', () => {
    const books = journal();
    expect(Object.keys(books).sort()).toEqual([
      'available',
      'balance',
      'byId',
      'carried',
      'carrying',
      'get',
      'holds',
      'lastRecorded',
      'post',
      'transactions',
      'trialBalance',
      'unspent',
    ]);
    const { transaction: stored } = books.post(move('a'));
    const before = view(books);
    const writes = [
      () => (books.transactions() as Transaction[]).pop(),
      () => Object.assign(stored, { effective: '2026-01-01' }),
      () => (stored.legs as Leg[]).pop(),
      () => Object.assign(stored.legs[0]!, { account: 'assets:cash' }),
      () => Object.assign(stored.legs[0]!.amount, { currency: 'USD' }),
      () => Object.assign(books.byId('a')!, { id: 'b' }),
      () => Object.assign(books.get('a')!, { key: 'b' }),
      () => Object.assign(books.transactions()[0]!, { effective: '2026-01-01' }),
    ];
    for (const write of writes) {
      expect(write).toThrow(TypeError);
    }
    // the reports are fresh ones
    (books.trialBalance().rows as unknown[]).length = 0;
    expect(view(books)).toEqual(before);
    expect(books.transactions()).toEqual([stored]);
  });
});

describe('a store written as the page says', () => {
  it('gives what journal() gives, for commits that interleave', async () => {
    await fc.assert(
      fc.asyncProperty(steps, async (list) => {
        const entries = sent(list);
        const { store, order } = mapStore();
        const results = await Promise.all(
          entries.map((entry) =>
            store.commit(entry).then(
              ({ duplicate, transaction: stored }) =>
                duplicate ? `duplicate of ${stored.id}` : 'stored',
              (error: LedgerConflictError) => error.reason,
            ),
          ),
        );
        const books = journal();
        expect(results).toEqual(order.map((entry) => outcome(books, entry)));
      }),
    );
  });

  it('keys its rows by the effective key, so a key equal to an id is one row', async () => {
    const { store, sizes } = mapStore();
    const first = await store.commit(move('x'));
    const second = await store.commit(move('y', { key: 'x' }));
    expect(second).toEqual({ transaction: first.transaction, duplicate: true });
    expect(sizes()).toEqual([1, 1]);
  });
});

describe('properties of a journal with keys and reversals', () => {
  it('a repeat posts nothing', () => {
    fc.assert(
      fc.property(steps, (list) => {
        const books = journal();
        for (const entry of sent(list)) {
          if (outcome(books, entry) === 'stored') {
            const before = books.transactions();
            expect(outcome(books, entry)).toBe(`duplicate of ${entry.id}`);
            expect(books.transactions()).toEqual(before);
          }
        }
      }),
    );
  });

  it('a reversed pair changes no balance from the later date on, and with one date none', () => {
    const dates = fc.constantFrom(...DATES);
    fc.assert(
      fc.property(steps, dates, dates, fc.boolean(), (list, from, to, same) => {
        const books = journal();
        for (const entry of sent(list)) {
          outcome(books, entry);
        }
        const [first, second] = same || from === to ? [from, from] : [from, to].sort();
        const bounds = [undefined, ...DATES].map((date) =>
          date === undefined ? undefined : { effective: date },
        );
        const before = bounds.map((bound) => view(books, bound));
        const last = books.lastRecorded() ?? at;
        const pair = move(
          'pair',
          { effective: first!, recorded: last },
          'expenses:rent',
          'assets:bank',
        );
        books.post(pair);
        books.post(reversal(pair, { id: 'back', effective: second!, recorded: last }));
        bounds.forEach((bound, index) => {
          const date = bound?.effective;
          // between the two dates the pair's first half is in the books, and only there
          if (date === undefined || date >= second! || date < first!) {
            expect(nonZero(view(books, bound))).toEqual(nonZero(before[index]!));
          } else {
            expect(nonZero(view(books, bound))).not.toEqual(nonZero(before[index]!));
          }
        });
      }),
    );
  });

  it('the books as recorded at T never change once something later is stored', () => {
    fc.assert(
      fc.property(steps, (list) => {
        const books = journal();
        const seen = new Map<string, unknown>();
        for (const entry of sent(list)) {
          outcome(books, entry);
          const last = books.lastRecorded();
          for (const [time, then] of seen) {
            expect(view(books, { recorded: time })).toEqual(then);
          }
          for (const { recorded } of books.transactions()) {
            if (recorded! < last!) {
              seen.set(recorded!, view(books, { recorded: recorded! }));
            }
          }
        }
      }),
    );
  });

  it('replaying its history gives the same books, keys and all', () => {
    fc.assert(
      fc.property(steps, (list) => {
        const books = journal();
        for (const entry of sent(list)) {
          outcome(books, entry);
        }
        const history = books.transactions().map((entry) => transactionToJSON(entry));
        const replayed = journal({ history: history.map(transactionFromJSON) });
        expect(view(replayed)).toEqual(view(books));
        for (const entry of books.transactions()) {
          expect(replayed.get(entry.key ?? entry.id)?.id).toBe(entry.id);
          expect(outcome(replayed, entry)).toBe(`duplicate of ${entry.id}`);
        }
      }),
    );
  });
});

/** A view without the zero balances and rows. */
function nonZero({ assets, rows }: ReturnType<typeof view>) {
  return {
    assets: assets.split(',').filter((sum) => !/^-?0\.00 /.test(sum) && sum !== ''),
    rows: rows.filter((row) => !/ 0\.00 EUR 0\.00 EUR$/.test(row)),
  };
}

describe('the version 1 form with a key and follows', () => {
  it('is read as it was written', () => {
    const stored = readFileSync(new URL('ledger-v1-keys.json', import.meta.url), 'utf8');
    const [sale, back] = (JSON.parse(stored) as unknown[]).map(transactionFromJSON);
    expect(sale!.key).toBe('order-7');
    expect(back!.follows).toEqual({ kind: 'reverses', id: 'inv-7' });
    expect(
      `${JSON.stringify(
        [sale, back].map((t) => transactionToJSON(t!)),
        null,
        2,
      )}\n`,
    ).toBe(stored);
    expect(journal({ history: [sale!, back!] }).transactions()).toHaveLength(2);
  });
});
