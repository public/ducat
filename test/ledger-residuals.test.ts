// Residual notes, what is carried, settlements and expectations (@ducatjs/money/ledger). The shared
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
  settle,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  type Carried,
  type Expectations,
  type Journal,
  type LedgerStore,
  type Residual,
  type Transaction,
  type TransactionFields,
} from '../src/entries/ledger.js';
import { exact, ExactMoney } from '../src/exact.js';
import { money } from '../src/plugins/all.js';

const eur = (amount: string) => money(amount, 'EUR');
const at = '2026-03-01T09:00:00.000Z';
const about = (id: string) => ({ id, effective: '2026-03-01', recorded: at });

const ON = 'assets:receivable';
const TO = 'income:interest';

/** `num / den` major units of `currency`. */
const share = (num: bigint | number, den: bigint | number, currency = 'EUR') =>
  exact(money(String(num), currency)).divide(BigInt(den));

const note = (amount: ExactMoney, on = ON, account = TO): Residual => ({ account, on, amount });
const noted = (id: string, ...notes: Residual[]) =>
  transaction([], { ...about(id), residuals: notes });
const want = (amount: ExactMoney, on = ON, account = TO): Carried => ({ account, on, amount });
const text = ({ num, den, currency }: ExactMoney) => `${num}/${den} ${currency}`;

function refusal(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error instanceof LedgerConflictError ? error.reason : (error as Error).constructor;
  }
  return undefined;
}

describe('a residual', () => {
  const good = note(share(1, 7));
  const build = (residuals: unknown) =>
    transaction([], { ...about('a'), residuals: residuals as Residual[] });

  it.each<[string, unknown]>([
    ['not an array', good],
    ['null', null],
    ['an array-like', { length: 0 }],
    ['a note that is no object', ['x']],
    ['a second note that is null', [good, null]],
    ['an unknown field', [{ ...good, why: '' }]],
    ['no amount', [{ on: ON, account: TO }]],
    ['Money', [{ ...good, amount: eur('1') }]],
    ['a lookalike', [{ ...good, amount: { currency: 'EUR', numerator: 1, denominator: 7 } }]],
    ['an account that is no string', [{ ...good, account: 1 }]],
    ['an on that is no string', [{ ...good, on: undefined }]],
  ])('that is %s is a TypeError', (_, residuals) => {
    expect(refusal(() => build(residuals))).toBe(TypeError);
  });

  it.each<[string, Residual]>([
    ['zero', note(share(0, 1))],
    ['on a bad name', note(share(1, 7), 'assets:')],
    ['to a bad name', note(share(1, 7), ON, ' income')],
    ['settled to the account it is on', note(share(1, 7), ON, ON)],
    ['of an unknown currency', note(new ExactMoney('QQQ', 1, 7))],
    ['of a zero denominator', note(new ExactMoney('EUR', 1, 0))],
  ])('%s is a RangeError, second in the list too', (_, bad) => {
    expect(refusal(() => build([bad]))).toBe(RangeError);
    expect(refusal(() => build([good, bad]))).toBe(RangeError);
  });

  it('keeps a frozen copy at every depth, and the caller’s values stay as they were', () => {
    const amount = share(1, 7);
    const mine = { account: TO, on: ON, amount };
    const list = [mine];
    const stored = build(list);
    list.push(mine);
    mine.on = 'assets:other';
    expect(stored.residuals).toHaveLength(1);
    expect(stored.residuals![0]!.on).toBe(ON);
    expect(stored.residuals![0]!.amount).not.toBe(amount);
    for (const part of [
      stored.residuals,
      stored.residuals![0],
      stored.residuals![0]!.amount,
      transactionFromJSON(transactionToJSON(stored)).residuals![0]!.amount,
      reversal(stored, about('b')).residuals![0]!.amount,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
    expect(Object.isFrozen(mine)).toBe(false);
    expect(Object.isFrozen(amount)).toBe(false);
  });

  it('left empty is none', () => {
    const t = transaction([debit('assets', eur('1')), credit('income', eur('1'))], {
      ...about('a'),
      residuals: [],
    });
    expect('residuals' in t).toBe(false);
    expect('residuals' in transactionToJSON(t)).toBe(false);
  });

  it('or a leg is needed', () => {
    expect(() => transaction([], about('a'))).toThrow(
      new RangeError('A transaction needs a leg or a residual'),
    );
  });

  it('is judged from the values that are kept, each read once', () => {
    const reads: Record<string, number> = {};
    const count = <T extends object>(value: T): T =>
      new Proxy(value, {
        get(target, name: string) {
          reads[name] = (reads[name] ?? 0) + 1;
          return Reflect.get(target, name) as unknown;
        },
      });
    build([count({ ...good })]);
    expect(reads).toEqual({ account: 1, on: 1, amount: 1 });

    // an ExactMoney that answers differently the second time it is asked
    const parts = { currency: 'EUR', numerator: 1, denominator: 7 };
    const later = { currency: 'QQQ', numerator: 0, denominator: 0 };
    const shifty = share(1, 7);
    const asked: string[] = [];
    for (const name of ['currency', 'numerator', 'denominator'] as const) {
      Object.defineProperty(shifty, name, {
        get: () => {
          asked.push(name);
          return asked.filter((one) => one === name).length === 1 ? parts[name] : later[name];
        },
      });
    }
    expect(text(build([note(shifty)]).residuals![0]!.amount)).toBe('1/7 EUR');
    expect(asked).toEqual(['currency', 'numerator', 'denominator']);
  });

  it('has a JSON form that JSON.stringify of the transaction does not', () => {
    expect(() => JSON.stringify(build([good]))).toThrow(TypeError);
    expect(transactionToJSON(build([note(share(-6, 4))])).residuals).toEqual([
      { account: TO, on: ON, amount: { amount: '-3/2', currency: 'EUR' } },
    ]);
    // a whole number has its denominator too
    expect(transactionToJSON(build([note(share(5, 1))])).residuals![0]!.amount.amount).toBe('5/1');
  });

  it('is not a field of a reversal, which takes the target’s', () => {
    const t = build([good]);
    expect(refusal(() => reversal(t, { ...about('b'), residuals: [] } as never))).toBe(TypeError);
    const back = reversal(t, about('b'));
    expect(back.legs).toEqual([]);
    expect(back.residuals!.map((one) => text(one.amount))).toEqual(['-1/7 EUR']);
  });
});

describe('carried', () => {
  it('is zero without notes, and refuses what names nothing', () => {
    const books = journal();
    expect(text(books.carried(ON, TO, 'JPY'))).toBe('0/1 JPY');
    expect(text(books.carried(ON, ON, 'EUR'))).toBe('0/1 EUR');
    for (const [on, account, currency] of [
      [1, TO, 'EUR'],
      [ON, null, 'EUR'],
      [ON, TO, 978],
    ]) {
      expect(
        refusal(() => books.carried(on as string, account as string, currency as string)),
      ).toBe(TypeError);
    }
    for (const [on, account, currency] of [
      ['assets:', TO, 'EUR'],
      ['cash', TO, 'EUR'],
      [ON, 'cash', 'EUR'],
      [ON, TO, 'QQQ'],
    ]) {
      expect(refusal(() => books.carried(on!, account!, currency!))).toBe(RangeError);
    }
  });

  it('takes time that grows slowly, though no two denominators are alike', () => {
    // one running fraction takes half a minute for this
    const books = journal();
    let odd = 1_000_001n;
    const start = performance.now();
    for (let index = 0; index < 2000; index++) {
      books.post(noted(`n${index}`, note(share(1, (odd += 2n)))));
    }
    expect(books.carried(ON, TO, 'EUR').isPositive()).toBe(true);
    expect(performance.now() - start).toBeLessThan(10_000);
  });
});

describe('expectations', () => {
  const books = () => {
    const j = journal();
    j.post(noted('a', note(share(1, 7))));
    return j;
  };

  it('left out, empty or met writes', () => {
    for (const expected of [
      undefined,
      {},
      { carried: [] },
      { carried: undefined },
      { carried: [want(share(2, 14))] },
      { carried: [want(share(1, 7)), want(share(0, 1, 'JPY'))] },
    ]) {
      expect(books().post(noted('b', note(share(1, 3))), expected).duplicate).toBe(false);
    }
  });

  it('not met stores nothing and says carried', () => {
    const j = books();
    const b = noted('b', note(share(1, 3)));
    expect(refusal(() => j.post(b, { carried: [want(share(1, 8))] }))).toBe('carried');
    expect(j.transactions()).toHaveLength(1);
    expect(text(j.carried(ON, TO, 'EUR'))).toBe('1/7 EUR');
    expect(() => j.post(b, { carried: [want(share(1, 8))] })).toThrow(
      'Carried on assets:receivable is 1/7 EUR, not 1/8 EUR',
    );
  });

  it.each<[string, unknown, unknown]>([
    ['null', null, TypeError],
    ['a string', 'x', TypeError],
    ['another field', { balance: [] }, TypeError],
    ['carried null', { carried: null }, TypeError],
    ['an entry that is null', { carried: [null] }, TypeError],
    ['an entry with another field', { carried: [{ ...want(share(1, 7)), x: 1 }] }, TypeError],
    [
      'an amount that is Money',
      { carried: [{ ...want(share(1, 7)), amount: eur('1') }] },
      TypeError,
    ],
    ['a bad name', { carried: [want(share(1, 7), 'a:')] }, RangeError],
    ['one pair twice', { carried: [want(share(1, 7)), want(share(2, 7))] }, RangeError],
  ])('that are %s are refused, for a retry too', (_, expected, error) => {
    const j = books();
    expect(refusal(() => j.post(noted('a', note(share(1, 7))), expected as Expectations))).toBe(
      error,
    );
    expect(
      refusal(() =>
        checkCommit(noted('b', note(share(1, 7))), {}, undefined, expected as Expectations),
      ),
    ).toBe(error);
  });

  it('are not part of a replay', () => {
    const j = books();
    j.post(noted('b', note(share(1, 3))), { carried: [want(share(1, 7))] });
    const replayed = journal({ history: j.transactions() });
    expect(text(replayed.carried(ON, TO, 'EUR'))).toBe('10/21 EUR');
  });
});

describe('checkCommit', () => {
  const t = noted('a', note(share(1, 7)));

  it('refuses notes, or an expectation, without the feature, and names it', () => {
    const names = /does not support 'residuals'/;
    expect(() => checkCommit(t, {})).toThrow(names);
    const plain = transaction([debit('assets', eur('1')), credit('income', eur('1'))], about('p'));
    // before the missing carried, which a store without the feature has not loaded
    expect(() => checkCommit(plain, {}, undefined, { carried: [want(share(0, 1))] })).toThrow(
      names,
    );
  });

  it('reads each value of found once, carried and supports too', () => {
    const reads: string[] = [];
    const count = <T extends object>(what: string, value: T): T =>
      new Proxy(value, {
        get(target, name: string) {
          reads.push(`${what}.${name}`);
          return Reflect.get(target, name) as unknown;
        },
      });
    const found = count('found', {
      supports: count('supports', ['residuals' as const]),
      carried: count('carried', [count('entry', want(share(0, 1)))]),
    });
    expect(checkCommit(t, found, undefined, { carried: [want(share(0, 1))] })).toBe('write');
    const twice = reads.filter((read, index) => reads.indexOf(read) !== index);
    expect(twice).toEqual([]);
    expect(reads).toContain('entry.amount');
    expect(reads).toContain('supports.0');
  });
});

describe('settle', () => {
  const fields = { id: 's', effective: '2026-03-31', on: ON, account: TO };

  it('posts the whole minor units toward zero and expects what it was computed from', () => {
    const made = settle({ ...fields, carried: share(-33, 365) })!;
    expect(made.transaction.legs.map((leg) => `${leg.account} ${leg.amount}`)).toEqual([
      `${ON} -0.09 EUR`,
      `${TO} 0.09 EUR`,
    ]);
    expect(made.transaction.residuals!.map((one) => text(one.amount))).toEqual(['9/100 EUR']);
    expect(text(made.expect.carried![0]!.amount)).toBe('-33/365 EUR');
    for (const part of [
      made,
      made.expect,
      made.expect.carried,
      made.expect.carried![0],
      made.expect.carried![0]!.amount,
    ]) {
      expect(Object.isFrozen(part)).toBe(true);
    }
  });

  it('is undefined for less than one minor unit, and refuses a wrong field all the same', () => {
    const little = { ...fields, carried: share(1, 101) };
    expect(settle({ ...fields, carried: share(1, 101, 'JPY') })).toBeUndefined();
    expect(settle({ ...little, carried: share(1, 101) })).toBeUndefined();
    for (const [more, error] of [
      [{ follows: { kind: 'reverses', id: 'x' } }, TypeError],
      [{ residuals: [] }, TypeError],
      [{ legs: [] }, TypeError],
      [{ carried: eur('0') }, TypeError],
      [{ id: 1 }, TypeError],
      [{ metadata: [] }, TypeError],
      [{ effective: 'soon' }, RangeError],
      [{ account: ON }, RangeError],
    ] as const) {
      expect(refusal(() => settle({ ...little, ...more } as never))).toBe(error);
    }
  });

  it('reads each value once', () => {
    const reads: string[] = [];
    const counted = new Proxy(
      { ...fields, carried: share(5, 2), recorded: at, key: 'k', description: 'd', metadata: {} },
      {
        get(target, name: string) {
          reads.push(name);
          return Reflect.get(target, name) as unknown;
        },
      },
    );
    settle(counted);
    expect(reads.filter((read, index) => reads.indexOf(read) !== index)).toEqual([]);
  });
});

/**
 * A store as the reference page describes one: rows in JSON, the notes in a table of their own,
 * summed by denominator, and one lock that puts commits in line. Every await can interleave.
 */
function noteStore() {
  const byId = new Map<string, string>();
  const byKey = new Map<string, string>();
  const byFollowed = new Map<string, string>();
  const notes: {
    on: string;
    account: string;
    currency: string;
    numerator: string;
    denominator: string;
  }[] = [];
  let lastRecorded: string | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  const pause = () => Promise.resolve();

  async function load(table: Map<string, string>, key: string): Promise<Transaction | undefined> {
    await pause();
    const row = table.get(key);
    return row === undefined ? undefined : transactionFromJSON(row);
  }

  async function loadCarried({ on, account, amount }: Carried): Promise<Carried> {
    await pause();
    const { currency } = amount;
    // SELECT denominator, SUM(numerator) … GROUP BY denominator
    const grouped = new Map<string, bigint>();
    for (const row of notes) {
      if (row.on === on && row.account === account && row.currency === currency) {
        grouped.set(row.denominator, (grouped.get(row.denominator) ?? 0n) + BigInt(row.numerator));
      }
    }
    let terms = Array.from(grouped, ([den, num]) => share(num, BigInt(den), currency));
    while (terms.length > 1) {
      terms = terms.flatMap((term, index) =>
        index % 2 === 1 ? [] : [index + 1 < terms.length ? term.add(terms[index + 1]!) : term],
      );
    }
    return { on, account, amount: terms[0] ?? share(0, 1, currency) };
  }

  const store: LedgerStore = {
    commit(entry, expected) {
      const row = JSON.stringify(transactionToJSON(entry));
      const given = transactionFromJSON(row);
      const done = lock.then(async () => {
        const key = given.key ?? given.id;
        const followed = given.follows?.id;
        const found = {
          byKey: await load(byKey, key),
          byId: await load(byId, given.id),
          target: followed === undefined ? undefined : await load(byId, followed),
          targetFollowedBy: followed === undefined ? undefined : await load(byFollowed, followed),
          lastRecorded,
          carried: await Promise.all((expected?.carried ?? []).map(loadCarried)),
          supports: ['residuals' as const],
        };
        if (checkCommit(given, found, undefined, expected) === 'duplicate') {
          return { transaction: found.byKey!, duplicate: true };
        }
        await pause();
        byId.set(given.id, row);
        byKey.set(key, row);
        if (followed !== undefined) {
          byFollowed.set(followed, row);
        }
        for (const { on, account, amount } of given.residuals ?? []) {
          notes.push({
            on,
            account,
            currency: amount.currency,
            numerator: String(amount.num),
            denominator: String(amount.den),
          });
        }
        lastRecorded = given.recorded;
        return { transaction: given, duplicate: false };
      });
      lock = done.catch(() => undefined);
      return done;
    },
  };
  return {
    store,
    carried: async (on: string, account: string) => loadCarried(want(share(0, 1), on, account)),
  };
}

// each rule over a list, with the fault in its second entry
describe('a second note, expectation or found entry', () => {
  const first = note(share(1, 7));
  const second = note(share(1, 3), 'liabilities:tax', 'income:rounding');
  const two = noted('two', first, second);
  const sent = (other: Residual[]) => noted('two', ...other);

  it('is summed, written, read and reversed', () => {
    const books = journal();
    books.post(two);
    expect(text(books.carried('liabilities:tax', 'income:rounding', 'EUR'))).toBe('1/3 EUR');
    const json = transactionToJSON(two);
    expect(json.residuals).toHaveLength(2);
    expect(transactionFromJSON(json).residuals).toEqual(two.residuals);
    const back = reversal(two, about('back'));
    expect(back.residuals!.map((one) => text(one.amount))).toEqual(['-1/7 EUR', '-1/3 EUR']);
  });

  it('to another account is carried apart', () => {
    const books = journal();
    books.post(noted('a', first, note(share(1, 3), ON, 'income:rounding')));
    expect(text(books.carried(ON, TO, 'EUR'))).toBe('1/7 EUR');
    expect(text(books.carried(ON, 'income:rounding', 'EUR'))).toBe('1/3 EUR');
  });

  it.each<[string, Residual]>([
    ['on', { ...second, on: 'liabilities:other' }],
    ['account', { ...second, account: 'income:other' }],
    ['value', { ...second, amount: share(1, 4) }],
    ['currency', { ...second, amount: share(1, 3, 'USD') }],
  ])('that differs in %s makes other content, and no reversal', (_, changed) => {
    const books = journal();
    books.post(two);
    expect(refusal(() => books.post(sent([first, changed])))).toBe('key');
    const hand = transaction([], {
      ...about('back'),
      follows: { kind: 'reverses', id: 'two' },
      residuals: [first, changed].map((one) => ({ ...one, amount: one.amount.negate() })),
    });
    expect(refusal(() => books.post(hand))).toBe('follows');
  });

  it('that is missing, or keeps its sign, is refused', () => {
    const books = journal();
    books.post(two);
    expect(refusal(() => books.post(sent([first])))).toBe('key');
    const kept = transaction([], {
      ...about('back'),
      follows: { kind: 'reverses', id: 'two' },
      residuals: [{ ...first, amount: first.amount.negate() }, second],
    });
    expect(refusal(() => books.post(kept))).toBe('follows');
  });

  it.each(['on', 'account'] as const)('whose %s has no type is refused', (side) => {
    const untyped = { ...second, [side]: 'cash' };
    expect(refusal(() => journal().post(noted('a', first, untyped)))).toBe('account');
    const wanted = { carried: [want(share(0, 1)), want(share(0, 1), untyped.on, untyped.account)] };
    expect(refusal(() => journal().post(noted('a', first), wanted))).toBe('account');
  });

  it('expected is compared, and may not repeat another', () => {
    const books = journal();
    books.post(two);
    const holds = want(share(1, 7));
    const other = want(share(1, 2), second.on, second.account);
    expect(refusal(() => books.post(noted('b', first), { carried: [holds, other] }))).toBe(
      'carried',
    );
    expect(refusal(() => books.post(noted('b', first), { carried: [holds, other, other] }))).toBe(
      RangeError,
    );
  });

  it('of found.carried is needed, and none besides', () => {
    const a = want(share(0, 1));
    const b = want(share(0, 1), second.on, second.account);
    const supports = ['residuals' as const];
    const run = (carried: Carried[], wanted: Carried[]) =>
      refusal(() => checkCommit(two, { supports, carried }, undefined, { carried: wanted }));
    expect(run([a, b], [a, b])).toBeUndefined();
    expect(run([a], [a, b])).toBe(RangeError);
    expect(run([a, want(share(0, 1), 'assets:x')], [a, b])).toBe(RangeError);
    expect(run([a, b], [a])).toBe(RangeError);
  });

  it('of found.supports is checked', () => {
    for (const supports of [['pending'], ['residuals', 'books']]) {
      expect(refusal(() => checkCommit(two, { supports: supports as 'residuals'[] }))).toBe(
        RangeError,
      );
    }
  });

  // each place a store puts a transaction, the only one here with notes
  const plain = (id: string, more: Partial<TransactionFields> = {}) =>
    transaction([debit('assets', eur('1')), credit('income', eur('1'))], {
      ...about(id),
      ...more,
    });
  const follows = { follows: { kind: 'reverses' as const, id: 'a' } };
  const notes = { residuals: [first] };

  it.each<[string, Transaction, Parameters<typeof checkCommit>[1]]>([
    ['byKey', plain('b', { key: 'k' }), { byKey: plain('a', { key: 'k', ...notes }) }],
    ['byId', plain('b'), { byId: plain('b', { key: 'other', ...notes }) }],
    ['target', plain('b', follows), { target: plain('a', notes) }],
    [
      'targetFollowedBy',
      plain('c', follows),
      { target: plain('a'), targetFollowedBy: plain('b', { ...follows, ...notes }) },
    ],
  ])('found in %s with notes needs the feature', (_, entry, found) => {
    expect(() => checkCommit(entry, { ...found, lastRecorded: at })).toThrow(
      /does not support 'residuals'/,
    );
  });

  it.each(['1', '+1/2', '01/2', '1/02', ' 1/2', '1/2 ', '1.5/2', '1/-2', 'x1/2', '1/2x'])(
    'written %j is not read',
    (amount) => {
      const json = transactionToJSON(two);
      const bad = { ...json.residuals![1]!, amount: { amount, currency: 'EUR' } };
      expect(
        refusal(() => transactionFromJSON({ ...json, residuals: [json.residuals![0], bad] })),
      ).toBe(RangeError);
    },
  );

  it('with a field this release does not know is not read', () => {
    const json = transactionToJSON(two);
    const bad = { ...json.residuals![1]!, why: '' };
    expect(
      refusal(() => transactionFromJSON({ ...json, residuals: [json.residuals![0], bad] })),
    ).toBe(TypeError);
  });
});

describe('a store that keeps notes', () => {
  it('stores one of two settlements that race, and refuses the other with carried', async () => {
    const { store, carried } = noteStore();
    for (const [index, den] of [3, 7, 11].entries()) {
      await store.commit(noted(`n${index}`, note(share(1, den))));
    }
    const { amount } = await carried(ON, TO);
    expect(text(amount)).toBe('131/231 EUR');
    const settlement = (id: string) =>
      settle({ ...about(id), on: ON, account: TO, carried: amount })!;
    const [first, second] = [settlement('s1'), settlement('s2')];
    const outcomes = await Promise.allSettled(
      [first, second].map((made) => store.commit(made.transaction, made.expect)),
    );
    expect(outcomes.map((one) => one.status)).toEqual(['fulfilled', 'rejected']);
    expect((outcomes[1] as PromiseRejectedResult).reason).toMatchObject({ reason: 'carried' });
    expect(text((await carried(ON, TO)).amount)).toBe(text(amount.subtract(eur('0.56'))));
    // the retry of the one that went through
    await expect(store.commit(first.transaction, first.expect)).resolves.toMatchObject({
      duplicate: true,
    });
  });
});

const CURRENCIES = ['EUR', 'JPY', 'KWD'] as const;
const ONS = ['assets:receivable', 'liabilities:tax'];

const step = fc.record({
  what: fc.constantFrom('post', 'post', 'post', 'settle', 'settle', 'reverse', 'retry'),
  on: fc.constantFrom(...ONS),
  currency: fc.constantFrom(...CURRENCIES),
  // mostly of one sign, so that what is left out adds up to something to settle
  num: fc.oneof(
    { weight: 6, arbitrary: fc.integer({ min: 1, max: 5000 }) },
    { weight: 1, arbitrary: fc.integer({ min: -5000, max: -1 }) },
  ),
  den: fc.oneof(fc.constantFrom(3, 7, 3650), fc.integer({ min: 1, max: 100_000 })),
  pick: fc.nat(1000),
});

/** A model of its own: the exact figure on each `on`, as a fraction, and what was posted. */
function fraction() {
  const sums = new Map<string, [bigint, bigint]>();
  return {
    add(key: string, num: bigint, den: bigint) {
      const [a, b] = sums.get(key) ?? [0n, 1n];
      let x = a * den + num * b;
      let y = b * den;
      let [g, h] = [x < 0n ? -x : x, y];
      while (h !== 0n) {
        [g, h] = [h, g % h];
      }
      x /= g;
      y /= g;
      sums.set(key, [x, y]);
    },
    get: (key: string) => sums.get(key) ?? [0n, 1n],
  };
}

describe('random postings, settlements, reversals and retries', () => {
  it('keep posted + carried = exact, and settle to less than a minor unit', () => {
    const counted = { post: 0, settle: 0, nothing: 0, reverse: 0, retry: 0 };
    fc.assert(
      fc.property(fc.array(step, { minLength: 8, maxLength: 40, size: 'max' }), (steps) => {
        const books = journal();
        const exactly = fraction();
        // what each stored transaction added to the exact figures, for its reversal to take back
        const added = new Map<string, [string, bigint, bigint][]>();
        const reversed = new Set<string>();
        steps.forEach((one, index) => {
          const id = `t${index}`;
          const key = `${one.on} ${one.currency}`;
          const stored = books.transactions();
          if (one.what === 'post') {
            const amount = share(one.num, one.den, one.currency);
            // truncated, so that what is left out piles up to whole minor units
            const posted = amount.round('trunc');
            const residual = amount.subtract(exact(posted));
            const legs =
              posted.minor === 0
                ? []
                : [
                    { account: one.on, amount: posted },
                    { account: 'assets:bank', amount: posted.multiply(-1) },
                  ];
            const residuals = residual.isZero() ? [] : [note(residual, one.on)];
            if (legs.length === 0 && residuals.length === 0) {
              return;
            }
            books.post(transaction(legs, { ...about(id), residuals }));
            added.set(id, [[key, BigInt(one.num), BigInt(one.den)]]);
            exactly.add(key, BigInt(one.num), BigInt(one.den));
            counted.post++;
          } else if (one.what === 'settle') {
            // every other time a pair that has something to settle, if there is one, so that
            // settlements don't depend on the seed
            const due = ONS.flatMap((on) =>
              CURRENCIES.map((currency) => ({ on, currency })),
            ).filter(
              ({ on, currency }) => !books.carried(on, TO, currency).round('trunc').isZero(),
            );
            const chosen = one.pick % 2 === 0 ? due[one.pick % due.length] : undefined;
            const { on, currency } = chosen ?? one;
            const fields = { ...about(id), on, account: TO };
            const carried = books.carried(on, TO, currency);
            const made = settle({ ...fields, carried });
            if (made === undefined) {
              counted.nothing++;
              return;
            }
            expect(books.post(made.transaction, made.expect).duplicate).toBe(false);
            added.set(id, []);
            const left = books.carried(on, TO, currency);
            expect(left.abs().round('trunc').isZero()).toBe(true);
            expect(settle({ ...fields, id: `${id}x`, carried: left })).toBeUndefined();
            counted.settle++;
          } else if (one.what === 'reverse') {
            const open = stored.filter((t) => !reversed.has(t.id) && t.follows === undefined);
            if (open.length === 0) {
              return;
            }
            const target = open[one.pick % open.length]!;
            books.post(reversal(target, about(id)));
            reversed.add(target.id);
            for (const [at_, num, den] of added.get(target.id)!) {
              exactly.add(at_, -num, den);
            }
            counted.reverse++;
          } else if (stored.length > 0) {
            const again = stored[one.pick % stored.length]!;
            expect(books.post(again).duplicate).toBe(true);
            counted.retry++;
          }
        });
        const replayed = journal({ history: books.transactions() });
        for (const on of ONS) {
          for (const currency of CURRENCIES) {
            const posted = books.balance(on).get(currency) ?? money('0', currency);
            // a liability's balance is in its normal sign; the notes are debit-positive
            const debits = exact(posted).multiply(on.startsWith('assets') ? 1 : -1);
            const carried = books.carried(on, TO, currency) as typeof debits;
            const [num, den] = exactly.get(`${on} ${currency}`);
            expect(text(debits.add(carried))).toBe(text(share(num, den, currency)));
            expect(text(replayed.carried(on, TO, currency))).toBe(text(carried));
          }
        }
        // every pair reversed leaves nothing carried
        const open = books
          .transactions()
          .filter((t) => !reversed.has(t.id) && t.follows === undefined);
        open.forEach((t, index) => books.post(reversal(t, about(`undo${index}`))));
        for (const on of ONS) {
          for (const currency of CURRENCIES) {
            expect(books.carried(on, TO, currency).isZero()).toBe(true);
          }
        }
      }),
      { numRuns: 200 },
    );
    // not passed by refusals or empty settlements alone, whatever the seed
    for (const [what, count] of Object.entries(counted)) {
      expect({ what, enough: count > 50 }).toEqual({ what, enough: true });
    }
  });
});

describe('the version 1 form with residuals', () => {
  it('is read as it was written', () => {
    const stored = readFileSync(new URL('ledger-v1-residuals.json', import.meta.url), 'utf8');
    const entries = (JSON.parse(stored) as unknown[]).map(transactionFromJSON);
    expect(`${JSON.stringify(entries.map(transactionToJSON), null, 2)}\n`).toBe(stored);
    const books: Journal = journal({ history: entries });
    expect(text(books.carried('assets:receivable', 'income:interest', 'EUR'))).toBe('-3/7300 EUR');
    expect(text(books.carried('liabilities:vat', 'income:rounding', 'CHF'))).toBe('243/20000 CHF');
  });
});
