// Random issues, spends, holds, captures, voids, expiries and reversals against a model of its own:
// what each post does, what is unspent and in which order, and what the design says always holds.
// Selection is compared with every subset. Each kind of case is counted, so that a generator that
// stops reaching one fails.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { money, type Money } from '../src/index.js';
import {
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
  type Leg,
  type Output,
  type Transaction,
} from '../src/ledger.js';
import { output, provenance, select, selectExact, spend } from '../src/utxo.js';
import { runs, SEED } from './fc-config.js';

const CHART: Record<string, ChartEntry> = {
  'liabilities:vouchers': { outputs: true },
  'assets:wallet': { outputs: true },
};
const ACCOUNTS = ['liabilities:vouchers:ann', 'liabilities:vouchers:ben', 'assets:wallet'] as const;
const day = (n: number) => `2026-03-${String(n).padStart(2, '0')}`;
const instant = (second: number) => new Date(Date.UTC(2026, 2, 1, 9, 0, second)).toISOString();
const eur = (cents: number) => money((Math.abs(cents) / 100).toFixed(2), 'EUR');
const centsOf = (amount: Money) => Number(amount.minor);
/** A leg of `account` for signed cents, debit-positive. */
const signed = (account: string, cents: number): Leg =>
  cents > 0 ? debit(account, eur(cents)) : credit(account, eur(cents));

interface Coin {
  id: string;
  account: string;
  cents: number;
  day: number;
  spentBy?: string | undefined;
  lockedBy?: string | undefined;
}

interface Entry {
  made: Transaction;
  day: number;
  expires?: number | undefined;
  followed: boolean;
  /** What it spends, and what it makes, or would if captured. */
  spends: Coin[];
}

type Kind = 'issue' | 'spend' | 'hold' | 'captures' | 'voids' | 'expires' | 'reverses';

const step = fc.record({
  kind: fc.constantFrom(
    ...(['issue', 'issue', 'spend', 'spend', 'spend', 'hold', 'hold'] as const),
    ...(['captures', 'voids', 'expires', 'reverses', 'reverses'] as const),
  ),
  account: fc.nat(ACCOUNTS.length - 1),
  amounts: fc.array(fc.integer({ min: 1, max: 40 }), { minLength: 1, maxLength: 3 }),
  picks: fc.array(fc.nat(), { minLength: 1, maxLength: 3 }),
  any: fc.nat(9),
  change: fc.nat(),
  pick: fc.nat(),
  // days from the latest one used: mostly on or after it
  day: fc.constantFrom(0, 0, 0, 1, -1),
  later: fc.nat(3),
});
const history = fc.array(step, { maxLength: 30 });
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

function run(steps: readonly Step[], counts: Map<string, number>) {
  const books = journal({ chart: CHART });
  const coins: Coin[] = [];
  const entries: Entry[] = [];
  let latest = 2;
  let second = 0;
  const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);

  steps.forEach((s, index) => {
    const id = `t:${index}`;
    second += s.later;
    const now = Math.max(1, latest + s.day);
    const about = { id, effective: day(now), recorded: instant(second) };
    let entry: Transaction;
    let expected = 'stored';
    let spends: Coin[] = [];
    let target: Entry | undefined;
    let expires: number | undefined;

    if (s.kind === 'issue') {
      const account = ACCOUNTS[s.account]!;
      const sign = account.startsWith('assets') ? 1 : -1;
      const total = s.amounts.reduce((sum, n) => sum + n * 100, 0);
      entry = transaction(
        [
          signed('assets:bank', -sign * total),
          ...s.amounts.map((n) => output(signed(account, sign * n * 100))),
        ],
        about,
      );
    } else if (s.kind === 'spend' || s.kind === 'hold') {
      // mostly what is free, sometimes anything ever made
      const free = coins.filter((c) => c.spentBy === undefined && c.lockedBy === undefined);
      const pool = free.length > 0 && s.any > 0 ? free : coins;
      if (pool.length === 0) {
        return;
      }
      const account = pool[s.pick % pool.length]!.account;
      const mine = pool.filter((c) => c.account === account);
      spends = [...new Set(s.picks.map((n) => mine[n % mine.length]!))];
      const total = spends.reduce((sum, c) => sum + c.cents, 0);
      const change = Math.sign(total) * (s.change % Math.abs(total));
      expires = s.kind === 'hold' ? second + 1 + (s.change % 6) : undefined;
      entry = spend(
        spends.map((c) => ({
          id: c.id,
          account: c.account,
          amount: c.cents > 0 ? eur(c.cents) : eur(c.cents).negate(),
          effective: day(c.day),
        })),
        [
          ...(change === 0 ? [] : [output(signed(account, change))]),
          signed('expenses:goods', total - change),
        ],
        expires === undefined ? about : { ...about, pending: { expires: instant(expires) } },
      );
      if (spends.some((c) => c.spentBy !== undefined || c.lockedBy !== undefined)) {
        expected = 'output';
      } else if (spends.some((c) => now < c.day)) {
        expected = 'output';
      }
    } else if (s.kind === 'reverses') {
      const posted = entries.filter((e) => e.made.pending === undefined && e.made.legs.length > 0);
      if (posted.length === 0) {
        return;
      }
      target = posted[s.pick % posted.length]!;
      entry = reversal(target.made, about);
      if (target.followed || now < target.day) {
        expected = 'follows';
      } else if (
        coins.some(
          (c) =>
            c.id.startsWith(`${target!.made.id}:`) && (c.spentBy !== undefined || !!c.lockedBy),
        )
      ) {
        expected = 'output';
      }
    } else {
      const holds = entries.filter((e) => e.made.pending !== undefined);
      if (holds.length === 0) {
        return;
      }
      target = holds[s.pick % holds.length]!;
      const follows = { kind: s.kind, id: target.made.id };
      entry = transaction(s.kind === 'captures' ? target.made.legs : [], { ...about, follows });
      const late = second >= target.expires!;
      if (
        target.followed ||
        now < target.day ||
        (s.kind === 'captures' && late) ||
        (s.kind === 'expires' && !late)
      ) {
        expected = 'follows';
      }
    }

    let outcome = 'stored';
    try {
      books.post(entry);
    } catch (error) {
      outcome = (error as LedgerConflictError).reason;
      expect(error).toBeInstanceOf(LedgerConflictError);
    }
    expect([id, s.kind, outcome]).toEqual([id, s.kind, expected]);
    count(`${s.kind} ${outcome}`);
    if (outcome !== 'stored') {
      return;
    }
    latest = Math.max(latest, now);

    // the model's own move
    if (target !== undefined) {
      target.followed = true;
      if (s.kind !== 'reverses') {
        for (const coin of target.spends) {
          coin.lockedBy = undefined;
        }
      }
      if (s.kind === 'captures') {
        spends = target.spends;
      }
      if (s.kind === 'reverses') {
        spends = coins.filter((c) => c.id.startsWith(`${target!.made.id}:`));
      }
    }
    for (const coin of spends) {
      coin[entry.pending === undefined ? 'spentBy' : 'lockedBy'] = id;
    }
    if (entry.pending === undefined) {
      entry.legs.forEach((leg, at) => {
        if (leg.output !== undefined) {
          coins.push({
            id: `${id}:${at}`,
            account: leg.account,
            cents: centsOf(leg.amount),
            day: now,
          });
        }
      });
    }
    entries.push({ made: entry, day: now, expires, followed: false, spends });
  });
  return { books, coins };
}

const listed = (books: Journal, account: string) =>
  books.unspent(account).map((o) => `${o.id} ${o.account} ${o.amount} ${o.effective}`);

describe('random histories of outputs', () => {
  it('match a model, spend nothing twice and keep balances above zero', () => {
    const counts = new Map<string, number>();
    fc.assert(
      fc.property(history, (steps) => {
        const { books, coins } = run(steps, counts);
        const posted = books.transactions().filter((t) => t.pending === undefined);
        const spent = posted.flatMap((t) => t.legs.flatMap((leg) => leg.spends?.id ?? []));
        expect(new Set(spent).size).toBe(spent.length);
        const free = coins.filter((c) => c.spentBy === undefined && c.lockedBy === undefined);
        for (const account of [...ACCOUNTS, 'liabilities:vouchers', 'liabilities', 'assets']) {
          const under = (name: string) => name === account || name.startsWith(`${account}:`);
          expect(books.unspent(account).map((o) => o.id)).toEqual(
            free.filter((c) => under(c.account)).map((c) => c.id),
          );
        }
        for (const account of ACCOUNTS) {
          const sign = account.startsWith('assets') ? 1 : -1;
          const sum = (list: readonly Coin[]) =>
            list.filter((c) => c.account === account).reduce((n, c) => n + sign * c.cents, 0);
          const shown = (amounts: readonly Money[]) =>
            amounts.reduce((n, amount) => n + centsOf(amount), 0);
          expect(shown(books.balance(account).values())).toBe(
            sum(coins.filter((c) => c.spentBy === undefined)),
          );
          expect(shown(books.available(account).values())).toBe(sum(free));
          for (const entry of posted) {
            const then = books.balance(account, { effective: entry.effective }).values();
            expect(shown(then)).toBeGreaterThanOrEqual(0);
          }
        }
        const written = books.transactions().map((t) => JSON.stringify(transactionToJSON(t)));
        const read = journal({ chart: CHART, history: written.map(transactionFromJSON) });
        for (const account of ['liabilities', 'assets']) {
          expect(listed(read, account)).toEqual(listed(books, account));
        }
        // back from an output: breadth first, each once
        for (const coin of coins.slice(-3)) {
          const expected = [coin.id];
          for (const current of expected) {
            const owner = books.byId(current.slice(0, current.lastIndexOf(':')))!;
            for (const leg of owner.legs) {
              if (leg.spends && !expected.includes(leg.spends.id)) {
                expected.push(leg.spends.id);
              }
            }
          }
          expect(provenance(books, coin.id).map((one) => one.output.id)).toEqual(expected);
        }
      }),
      { numRuns: runs(300), seed: SEED },
    );
    const kinds: Kind[] = ['issue', 'spend', 'hold', 'captures', 'voids', 'expires', 'reverses'];
    for (const kind of kinds) {
      expect([kind, counts.get(`${kind} stored`) ?? 0]).not.toEqual([kind, 0]);
    }
    for (const refused of ['spend output', 'reverses output', 'reverses follows']) {
      expect([refused, counts.get(refused) ?? 0]).not.toEqual([refused, 0]);
    }
  });
});

describe('selection', () => {
  const amounts = fc.array(fc.integer({ min: 1, max: 12 }), { maxLength: 9 });
  const coinsOf = (values: readonly number[], sign: number): Output[] =>
    values.map((n, at) => ({
      id: `c:${at}`,
      account: 'assets:wallet',
      amount: sign > 0 ? eur(n * 100) : eur(n * 100).negate(),
      effective: '2026-03-01',
    }));

  it('takes until the target, and finds an exact set when there is one', () => {
    const counts = new Map<string, number>();
    const count = (name: string) => counts.set(name, (counts.get(name) ?? 0) + 1);
    fc.assert(
      fc.property(
        amounts,
        fc.integer({ min: 1, max: 60 }),
        fc.constantFrom(1, -1),
        (values, goal, sign) => {
          const coins = coinsOf(values, sign);
          const target = eur(goal * 100);
          const total = values.reduce((sum, n) => sum + n, 0);
          const orders = {
            inOrder: values.map((n, at) => [n, at] as const),
            largestFirst: values
              .map((n, at) => [n, at] as const)
              .toSorted((a, b) => b[0] - a[0] || a[1] - b[1]),
          };
          for (const strategy of ['inOrder', 'largestFirst'] as const) {
            const chosen = select(coins, target, strategy);
            const taken: string[] = [];
            let sum = 0;
            for (const [n, at] of orders[strategy]) {
              if (sum < goal) {
                sum += n;
                taken.push(`c:${at}`);
              }
            }
            expect(chosen?.inputs.map((o) => o.id)).toEqual(total < goal ? undefined : taken);
            if (chosen !== undefined) {
              expect(centsOf(chosen.change)).toBe((sum - goal) * 100);
            }
          }
          let subsets = new Set([0]);
          for (const n of values) {
            subsets = new Set([...subsets, ...[...subsets].map((s) => s + n)]);
          }
          const exact = selectExact(coins, target);
          expect(exact.finished).toBe(true);
          expect(exact.inputs !== undefined).toBe(subsets.has(goal));
          count(exact.inputs === undefined ? 'none' : 'found');
          if (exact.inputs !== undefined) {
            const ids = exact.inputs.map((o) => o.id);
            expect(exact.inputs.reduce((n, o) => n + Math.abs(centsOf(o.amount)), 0)).toBe(
              goal * 100,
            );
            // in the order given
            expect(ids).toEqual(coins.map((o) => o.id).filter((id) => ids.includes(id)));
          }
          // a smaller limit gives the same answer or none
          const cut = selectExact(coins, target, 1 + (goal % 7));
          if (cut.finished) {
            expect(cut).toEqual(exact);
          } else {
            expect(cut.inputs).toBeUndefined();
            count('unfinished');
          }
        },
      ),
      { numRuns: runs(500), seed: SEED },
    );
    for (const name of ['none', 'found', 'unfinished']) {
      expect([name, counts.get(name) ?? 0]).not.toEqual([name, 0]);
    }
  });
});
