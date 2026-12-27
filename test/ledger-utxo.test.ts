// Outputs: what `/ledger/utxo` builds and reads, what a journal and a store keep of them, and what
// the shared vectors can't say (freezing, values read once, a database store). Every name and
// figure is made up.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CurrencyMismatchError, money, type Money } from '../src/index.js';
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
  type LedgerStore,
  type Output,
  type Transaction,
} from '../src/ledger.js';
import {
  output,
  outputsOf,
  provenance,
  select,
  selectExact,
  spend,
  buy,
  sell,
} from '../src/utxo.js';

const eur = (amount: string) => money(amount, 'EUR');
const ANN = 'liabilities:vouchers:ann';
const CHART: Record<string, ChartEntry> = { 'liabilities:vouchers': { outputs: true } };
const on = (day = '2026-03-01') => ({ effective: day, recorded: `${day}T09:00:00.000Z` });

const issue = (id = 'sale', ...amounts: string[]) => {
  const given = amounts.length === 0 ? ['50'] : amounts;
  const total = given.map(eur).reduce((sum, amount) => sum.add(amount));
  return transaction(
    [debit('assets:bank', total), ...given.map((amount) => output(credit(ANN, eur(amount))))],
    { id, ...on() },
  );
};
const books = (...entries: Transaction[]) => journal({ chart: CHART, history: entries });
const redeem = (inputs: readonly Output[], id = 'order', more = {}) => {
  const total = inputs
    .map(({ amount }) => amount.negate())
    .reduce((sum, amount) => sum.add(amount));
  return spend(inputs, [credit('income:sales', total)], { id, ...on(), ...more });
};
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error instanceof LedgerConflictError ? error.reason : (error as Error).constructor;
  }
  return 'nothing';
};
/** An object that counts how often each property is read. */
function counted<T extends object>(target: T, reads: Record<string, number>, prefix = ''): T {
  return new Proxy(target, {
    get(from, name) {
      if (typeof name === 'string') {
        reads[prefix + name] = (reads[prefix + name] ?? 0) + 1;
      }
      return Reflect.get(from, name) as unknown;
    },
  });
}

describe('output, outputsOf and spend', () => {
  it('marks a debit or a credit, in its sign, and nothing twice', () => {
    const marked = output(credit(ANN, eur('20')), { expires: '2027-12-31' });
    expect(marked.output).toEqual({ metadata: { expires: '2027-12-31' } });
    expect(String(marked.amount)).toBe('-20.00 EUR');
    expect(output(debit('assets:wallet', eur('1'))).output).toEqual({});
    expect(output(debit('assets:wallet', eur('1')), {}).output).toEqual({});
    expect(() => output(marked)).toThrow(RangeError);
    expect(() => output({ ...debit(ANN, eur('1')), spends: { id: 'a:0' } })).toThrow(RangeError);
    expect(() => output(debit(ANN, eur('1')), new Map() as never)).toThrow(TypeError);
    expect(() => output(debit(ANN, eur('1')), { a: 1 } as never)).toThrow(TypeError);
    expect(() => output({ ...debit(ANN, eur('1')), note: 1 } as never)).toThrow(TypeError);
  });

  it('refuses a mark that is no plain object', () => {
    const line = credit(ANN, eur('1'));
    for (const mark of [null, true, 'x', [], new Map()]) {
      for (const name of ['output', 'spends']) {
        const legs = [{ ...line, [name]: mark }, debit('assets:bank', eur('1'))];
        expect(() => transaction(legs as never, { id: 'a', ...on() })).toThrow(TypeError);
      }
    }
  });

  it('lists what a transaction makes, with ids, and none for a hold', () => {
    const made = outputsOf(issue('order:7', '50', '20'));
    expect(made.map((one) => [one.id, String(one.amount), one.effective])).toEqual([
      ['order:7:1', '-50.00 EUR', '2026-03-01'],
      ['order:7:2', '-20.00 EUR', '2026-03-01'],
    ]);
    expect(made).toStrictEqual(books(issue('order:7', '50', '20')).unspent(ANN));
    const held = transaction(issue().legs, { id: 'h', ...on(), pending: {} });
    expect(outputsOf(held)).toEqual([]);
  });

  it('spends each input in order, then the given legs as they are', () => {
    const [first, second] = outputsOf(issue('sale', '50', '20')) as [Output, Output];
    const made = spend(
      [second, first],
      [output(credit(ANN, eur('40'))), credit('income:sales', eur('30'))],
      { id: 'order', ...on() },
    );
    expect(made.legs.map((leg) => [leg.account, String(leg.amount), leg.spends?.id])).toEqual([
      [ANN, '20.00 EUR', 'sale:2'],
      [ANN, '50.00 EUR', 'sale:1'],
      [ANN, '-40.00 EUR', undefined],
      ['income:sales', '-30.00 EUR', undefined],
    ]);
    const moved = [debit('assets:bank', eur('1')), credit('income', eur('1'))];
    expect(() => spend([], moved, { id: 'a', ...on() })).toThrow('A spend needs an input');
    expect(() => spend([first, first], [], { id: 'a', ...on() })).toThrow(RangeError);
    expect(() => spend([first], [], { id: 'a', ...on() })).toThrow(/Unbalanced/);
    expect(() => spend([{ ...first, spent: true } as Output], [], { id: 'a', ...on() })).toThrow(
      TypeError,
    );
    expect(redeem([first], 'h', { pending: {} }).pending).toEqual({});
  });

  it('is kept by a frozen copy at every depth', () => {
    const metadata = { owner: 'ann' };
    const sold = transaction(
      [debit('assets:bank', eur('1')), output(credit(ANN, eur('1')), metadata)],
      { id: 'sale', ...on() },
    );
    const made = books(sold);
    const unspent = made.unspent(ANN);
    const [one] = unspent as [Output];
    const used = spend([one], [credit('income', eur('1'))], { id: 'u', ...on() });
    metadata.owner = 'ben';
    expect(one.metadata).toEqual({ owner: 'ann' });
    const line = sold.legs[1]!;
    for (const value of [
      line,
      line.output,
      line.output!.metadata,
      unspent,
      one,
      one.amount,
      one.metadata,
      used.legs[0]!.spends,
      used.legs[0]!.spends!.metadata,
      select(unspent, eur('1'), 'inOrder')!.inputs[0],
      selectExact(unspent, eur('1')).inputs![0],
      outputsOf(sold),
      outputsOf(sold)[0],
      provenance(made, 'sale:1'),
      provenance(made, 'sale:1')[0],
      provenance(made, 'sale:1')[0]!.inputs,
      select(unspent, eur('1'), 'inOrder'),
      select(unspent, eur('1'), 'inOrder')!.inputs,
      select(unspent, eur('1'), 'inOrder')!.change,
      selectExact(unspent, eur('1')),
      selectExact(unspent, eur('1')).inputs,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
    expect(used.legs[0]!.spends).toEqual({ id: 'sale:1', metadata: { owner: 'ann' } });
    made.post(used);
    const [step] = provenance(books(sold, redeem(outputsOf(sold))), 'sale:1');
    expect(step!.inputs).toEqual([]);
  });

  it('gives a new mutable copy in JSON', () => {
    const [one] = outputsOf(issue()) as [Output];
    const json = transactionToJSON(redeem([one]));
    expect(Object.isFrozen(json.legs[0]!.spends)).toBe(false);
    const made = transactionToJSON(issue());
    expect(Object.isFrozen(made.legs[1]!.output)).toBe(false);
  });
});

describe('each value of the caller is read once', () => {
  const one: Output = {
    id: 'a:0',
    account: ANN,
    amount: eur('-5'),
    metadata: { m: '1' },
    effective: '2026-03-01',
  };
  const once = (reads: Record<string, number>) => {
    for (const [name, count] of Object.entries(reads)) {
      expect([name, count]).toEqual([name, 1]);
    }
    return Object.keys(reads).sort();
  };

  it('of a leg, what it makes and spends and their metadata', () => {
    const reads: Record<string, number> = {};
    const legs = [
      counted(
        {
          account: ANN,
          amount: eur('5'),
          spends: counted({ id: 'a:0', metadata: counted({ m: '1' }, reads, 'sm.') }, reads, 's.'),
        },
        reads,
        'a.',
      ),
      counted(
        {
          account: ANN,
          amount: eur('-5'),
          output: counted({ metadata: counted({ n: '2' }, reads, 'om.') }, reads, 'o.'),
        },
        reads,
        'b.',
      ),
    ];
    transaction(legs, { id: 't', ...on() });
    expect(once(reads)).toEqual(
      expect.arrayContaining(['a.spends', 'b.output', 's.id', 's.metadata', 'om.n', 'sm.m']),
    );
  });

  it('of an output given to spend, select, selectExact and provenance', () => {
    const calls: ((given: Output[]) => unknown)[] = [
      (given) => spend(given, [credit('income', eur('5'))], { id: 'u', ...on() }),
      (given) => select(given, eur('5'), 'largestFirst'),
      (given) => selectExact(given, eur('5')),
    ];
    for (const call of calls) {
      const reads: Record<string, number> = {};
      call(counted([counted(one, reads, 'o.')], reads, 'list.'));
      expect(once(reads)).toEqual(
        expect.arrayContaining(['list.length', 'list.0', 'o.id', 'o.amount', 'o.effective']),
      );
    }
    const reads: Record<string, number> = {};
    const sold = issue();
    provenance(counted({ byId: () => sold }, reads), 'sale:1');
    expect(once(reads)).toEqual(['byId']);
  });

  it('of the chart and of what a store found', () => {
    const reads: Record<string, number> = {};
    const entry = counted({ outputs: true }, reads, 'chart.');
    journal({ chart: { 'liabilities:vouchers': entry } });
    once(reads);
    expect(reads['chart.outputs']).toBe(1);
    const sold = issue();
    const used = redeem(outputsOf(sold));
    const found: Record<string, number> = {};
    const stands = counted(
      { output: counted(outputsOf(sold)[0]!, found, 'o.'), spentBy: undefined },
      found,
      'e.',
    );
    checkCommit(used, { supports: ['outputs'], outputs: [stands] }, CHART);
    expect(once(found)).toEqual(expect.arrayContaining(['e.output', 'e.spentBy', 'o.id']));
  });
});

describe('a store that does not list outputs', () => {
  const sold = issue('sale');
  const used = redeem(outputsOf(sold), 'order', { recorded: '2026-03-01T09:00:00.000Z' });
  const plain = (id: string, key?: string) =>
    transaction([debit('assets:bank', eur('1')), credit('income', eur('1'))], {
      id,
      ...(key === undefined ? {} : { key }),
      ...on(),
    });
  const at = '2026-03-01T09:00:00.000Z';
  const feature = (run: () => unknown) => expect(run).toThrow(/'outputs'/);

  it('is refused for t, for each found transaction and for the chart', () => {
    feature(() => checkCommit(sold, {}));
    feature(() => checkCommit(used, {}));
    feature(() => checkCommit(plain('sale'), { byId: { ...sold, key: 'k' }, lastRecorded: at }));
    feature(() => checkCommit(plain('p', 'sale'), { byKey: sold, lastRecorded: at }));
    const back = reversal(plain('x'), { id: 'b', ...on() });
    const marked = { ...sold, id: 'x' };
    feature(() => checkCommit(back, { target: marked, lastRecorded: at }));
    const followed = { ...sold, id: 'f', follows: { kind: 'reverses' as const, id: 'x' } };
    feature(() =>
      checkCommit(back, { target: plain('x'), targetFollowedBy: followed, lastRecorded: at }),
    );
    feature(() => checkCommit(plain('p'), {}, CHART));
    expect(checkCommit(plain('p'), {}, { shop: { outputs: false } })).toBe('write');
  });

  it('is taken once it lists them', () => {
    expect(checkCommit(sold, { supports: ['outputs'] }, CHART)).toBe('write');
  });
});

describe('a journal of outputs', () => {
  it('refuses a history whose ordinary account the chart turns into one of outputs', () => {
    const old = transaction([debit('assets:bank', eur('5')), credit(ANN, eur('5'))], {
      id: 'old',
      ...on(),
    });
    const history = journal({ history: [old] }).transactions();
    expect(thrown(() => journal({ chart: CHART, history }))).toBe('account');
    const gone = journal({ history: [issue()], chart: CHART }).transactions();
    expect(thrown(() => journal({ history: gone }))).toBe('account');
  });

  it('refuses an account or a currency as balance does', () => {
    const made = books(issue());
    expect(() => made.unspent('bank')).toThrow(RangeError);
    expect(() => made.unspent('assets:')).toThrow(RangeError);
    expect(() => made.unspent(1 as never)).toThrow(TypeError);
    expect(() => made.unspent(ANN, 'XXQ')).toThrow(RangeError);
    expect(() => made.unspent(ANN, 1 as never)).toThrow(TypeError);
    expect(made.unspent('assets')).toEqual([]);
    expect(made.unspent(ANN, 'USD')).toEqual([]);
  });

  it('names the output and the cause', () => {
    const made = books(issue());
    const inputs = made.unspent(ANN);
    made.post(redeem(inputs, 'first'));
    expect(() => made.post(redeem(inputs, 'second'))).toThrow(
      'Can\'t spend output "sale:1": it is spent by "first"',
    );
  });

  it('keeps the order of what a void unlocks, across accounts', () => {
    const made = books(issue('a', '1', '2'));
    const other = transaction(
      [debit('assets:bank', eur('3')), output(credit('liabilities:vouchers:ben', eur('3')))],
      { id: 'b', ...on() },
    );
    made.post(other);
    made.post(issue('c', '4'));
    const [first] = made.unspent(ANN) as [Output];
    made.post(redeem([first], 'h', { pending: {} }));
    made.post(transaction([], { id: 'v', ...on(), follows: { kind: 'voids', id: 'h' } }));
    expect(made.unspent('liabilities').map(({ id }) => id)).toEqual(['a:1', 'a:2', 'b:1', 'c:1']);
  });

  it('walks a long account name without recursion', () => {
    const long = `liabilities:vouchers:${'x:'.repeat(20_000)}x`;
    const made = books(
      transaction([debit('assets:bank', eur('1')), output(credit(long, eur('1')))], {
        id: 'a',
        ...on(),
      }),
    );
    expect(made.unspent('liabilities').map(({ id }) => id)).toEqual(['a:1']);
    made.post(redeem(made.unspent(long)));
    expect(made.unspent('liabilities')).toEqual([]);
  });
});

describe('provenance', () => {
  const sold = issue('sale', '50', '20');
  const merged = spend(outputsOf(sold), [output(credit(ANN, eur('70')))], { id: 'm', ...on() });

  it('walks breadth first through anything with byId', () => {
    const made = books(sold, merged);
    const steps = provenance(made, 'm:2');
    expect(steps.map((step) => [step.output.id, step.transaction.id, [...step.inputs]])).toEqual([
      ['m:2', 'm', ['sale:1', 'sale:2']],
      ['sale:1', 'sale', []],
      ['sale:2', 'sale', []],
    ]);
  });

  it('refuses what names no output, what books lacks and what is no books', () => {
    const made = books(sold);
    for (const id of ['sale', 'sale:0', 'sale:3', 'sale:01', ':1', 'none:1', '']) {
      expect(() => provenance(made, id)).toThrow(RangeError);
    }
    const lacking = { byId: (id: string) => (id === 'm' ? merged : undefined) };
    expect(() => provenance(lacking, 'm:2')).toThrow(RangeError);
    expect(() => provenance({ byId: () => sold }, 'm:2')).toThrow(RangeError);
    const held = transaction(sold.legs, { id: 'h', ...on(), pending: {} });
    expect(() => provenance({ byId: () => held }, 'h:1')).toThrow(RangeError);
    expect(() => provenance({} as never, 'sale:1')).toThrow(TypeError);
    expect(() => provenance(null as never, 'sale:1')).toThrow(TypeError);
    expect(() => provenance(made, 1 as never)).toThrow(TypeError);
  });

  it('lists each output once, whatever the books say was spent twice', () => {
    const made = (id: string, ...spent: string[]) =>
      transaction(
        [
          ...spent.map((one) => ({ ...debit(ANN, eur('1')), spends: { id: one } })),
          output(credit(ANN, eur(String(spent.length || 1)))),
          ...(spent.length === 0 ? [debit('assets:bank', eur('1'))] : []),
        ],
        { id, ...on() },
      );
    const all = new Map(
      [made('a'), made('b', 'a:0'), made('c', 'a:0', 'b:1')].map((entry) => [entry.id, entry]),
    );
    const steps = provenance({ byId: (id) => all.get(id) }, 'c:2');
    expect(steps.map((step) => step.output.id)).toEqual(['c:2', 'a:0', 'b:1']);
    expect(Object.isFrozen(steps[0]!.inputs)).toBe(true);
  });

  it('refuses an array that answers for itself', () => {
    const [one] = outputsOf(sold) as [Output];
    const lying = () => Object.assign([one], { map: () => [] });
    expect(spend(lying(), [credit('income', eur('50'))], { id: 'u', ...on() }).legs).toHaveLength(
      2,
    );
    expect(select(lying(), eur('50'), 'inOrder')?.inputs).toHaveLength(1);
  });

  it('follows each currency by itself', () => {
    const usd = money('5', 'USD');
    const two = transaction(
      [
        output(debit('assets:wallet', eur('1'))),
        credit('equity', eur('1')),
        output(debit('assets:wallet', usd)),
        credit('equity', usd),
      ],
      { id: 'two', ...on() },
    );
    const [one, other] = outputsOf(two) as [Output, Output];
    const both = spend(
      [one, other],
      [output(debit('assets:wallet', eur('1'))), output(debit('assets:wallet', usd))],
      { id: 'u', ...on() },
    );
    const chart = { 'assets:wallet': { outputs: true } };
    const made = journal({ chart, history: [two, both] });
    expect(provenance(made, 'u:2').map((step) => step.output.id)).toEqual(['u:2', 'two:0']);
    expect(provenance(made, 'u:3').map((step) => step.output.id)).toEqual(['u:3', 'two:2']);
    // a third spend, in the first currency, after the second currency has its list
    const gbp = money('5', 'GBP');
    const three = transaction(
      [
        output(debit('assets:wallet', eur('1'))),
        output(debit('assets:wallet', usd)),
        output(debit('assets:wallet', gbp)),
        output(debit('assets:wallet', eur('2'))),
        credit('equity', eur('3')),
        credit('equity', usd),
        credit('equity', gbp),
      ],
      { id: 'three', ...on() },
    );
    const all = spend(
      outputsOf(three),
      [
        output(debit('assets:wallet', eur('3'))),
        output(debit('assets:wallet', usd)),
        output(debit('assets:wallet', gbp)),
      ],
      {
        id: 'm',
        ...on(),
      },
    );
    const steps = provenance(journal({ chart, history: [three, all] }), 'm:4');
    expect([...steps[0]!.inputs]).toEqual(['three:0', 'three:3']);
  });
});

describe('select and selectExact', () => {
  const coin = (id: string, amount: Money): Output => ({
    id,
    account: 'assets:wallet',
    amount,
    effective: '2026-03-01',
  });

  it('refuses another currency with CurrencyMismatchError', () => {
    const usd = [coin('a:0', money('1', 'USD'))];
    expect(() => select(usd, eur('1'), 'inOrder')).toThrow(CurrencyMismatchError);
    expect(() => selectExact(usd, eur('1'))).toThrow(CurrencyMismatchError);
    expect(() => select([], 5 as never, 'inOrder')).toThrow(TypeError);
  });

  it('searches 100,000 equal outputs in 50,000 steps, and gives up at the limit', () => {
    const coins = Array.from({ length: 100_000 }, (_, at) => coin(`a:${at}`, eur('1')));
    expect(selectExact(coins, eur('50000'), 50_000).inputs).toHaveLength(50_000);
    expect(selectExact(coins, eur('50000'), 49_999)).toEqual({ finished: false });
    // the run that doesn't fit is one step, and each way back skips the rest of the value at once
    const two = coins.map((one) => ({ ...one, amount: eur('2') }));
    expect(selectExact(two, eur('99999'))).toEqual({ finished: true });
  });
});

describe('JSON', () => {
  it('reads a file with an issue, a spend, a hold, its capture and a reversal', () => {
    const stored = readFileSync(new URL('ledger-v1-outputs.json', import.meta.url), 'utf8');
    const written = JSON.parse(stored) as unknown[];
    const entries = written.map(transactionFromJSON);
    expect(entries.map(transactionToJSON)).toEqual(written);
    // compact, the same text: the fields are in their order
    expect(JSON.stringify(entries.map(transactionToJSON))).toBe(JSON.stringify(written));
    const made = journal({ chart: CHART, history: entries });
    expect(made.unspent(ANN).map(({ id, amount }) => `${id} ${amount}`)).toEqual([
      'rev-1:0 -50.00 EUR',
    ]);
    expect(String(made.balance(ANN).get('EUR'))).toBe('50.00 EUR');
  });
});

// --- a store written as the reference page says --------------------------------------------------

/** The page's tables in memory: one lock, constraints that refuse, and the table of outputs. */
function outputStore(chart: Parameters<typeof checkCommit>[2] = CHART) {
  interface Row {
    output: Output;
    spentBy?: string | undefined;
    lockedBy?: string | undefined;
  }
  const rows = new Map<string, string>();
  const keys = new Map<string, string>();
  const followed = new Map<string, string>();
  const table = new Map<string, Row>();
  let lastRecorded: string | undefined;
  let lock: Promise<unknown> = Promise.resolve();
  const pause = () => Promise.resolve();

  async function load(from: Map<string, string>, id: string): Promise<Transaction | undefined> {
    await pause();
    const row = from.get(id);
    return row === undefined ? undefined : transactionFromJSON(row);
  }

  const store: LedgerStore = {
    commit(entry) {
      const row = JSON.stringify(transactionToJSON(entry));
      const given = transactionFromJSON(row);
      const done = lock.then(async () => {
        const key = given.key ?? given.id;
        const target = given.follows?.id;
        const spent = given.legs.flatMap(({ spends }) => (spends ? [spends.id] : []));
        const found = {
          byKey: await load(keys, key),
          byId: await load(rows, given.id),
          target: target === undefined ? undefined : await load(rows, target),
          targetFollowedBy: target === undefined ? undefined : await load(followed, target),
          lastRecorded,
          supports: ['pending', 'outputs', 'book'] as const,
          book: 'EUR',
          outputs: spent.flatMap((id) => {
            const stands = table.get(id);
            return stands === undefined ? [] : [{ ...stands }];
          }),
        };
        if (checkCommit(given, found, chart) === 'duplicate') {
          return { transaction: found.byKey!, duplicate: true };
        }
        await pause();
        if (rows.has(given.id) || keys.has(key) || followed.has(target ?? '')) {
          throw new Error('unique constraint');
        }
        rows.set(given.id, row);
        keys.set(key, row);
        if (target !== undefined) {
          followed.set(target, row);
          if (given.follows!.kind !== 'reverses') {
            for (const one of table.values()) {
              if (one.lockedBy === target) {
                delete one.lockedBy;
              }
            }
          }
        }
        for (const id of spent) {
          table.get(id)![given.pending === undefined ? 'spentBy' : 'lockedBy'] = given.id;
        }
        for (const made of outputsOf(given)) {
          if (table.has(made.id)) {
            throw new Error('unique constraint');
          }
          table.set(made.id, { output: made });
        }
        lastRecorded = given.recorded;
        return { transaction: given, duplicate: false };
      });
      lock = done.catch(() => undefined);
      return done;
    },
  };
  const unspent = () =>
    [...table.values()]
      .filter((one) => one.spentBy === undefined && one.lockedBy === undefined)
      .map((one) => one.output.id);
  return { store, unspent };
}

describe('a store with a table of outputs', () => {
  const sold = issue('sale');
  const inputs = outputsOf(sold);
  const race = async (first: Transaction, second: Transaction) => {
    const { store, unspent } = outputStore();
    await store.commit(sold);
    const results = await Promise.allSettled([store.commit(first), store.commit(second)]);
    return {
      results: results.map((result) =>
        result.status === 'fulfilled' ? 'stored' : (result.reason as LedgerConflictError).reason,
      ),
      unspent: unspent(),
    };
  };

  it('stores one of two spends of one output', async () => {
    expect(await race(redeem(inputs, 'a'), redeem(inputs, 'b'))).toEqual({
      results: ['stored', 'output'],
      unspent: [],
    });
  });

  it('stores one of a spend and a hold of one output, in either order', async () => {
    const held = redeem(inputs, 'h', { pending: {} });
    expect((await race(redeem(inputs, 'a'), held)).results).toEqual(['stored', 'output']);
    expect((await race(held, redeem(inputs, 'a'))).results).toEqual(['stored', 'output']);
  });

  it('stores one of a reversal of an issue and a spend of it, in either order', async () => {
    const back = reversal(sold, { id: 'b', ...on() });
    expect((await race(back, redeem(inputs, 'a'))).results).toEqual(['stored', 'output']);
    expect((await race(redeem(inputs, 'a'), back)).results).toEqual(['stored', 'output']);
  });

  it('holds, captures, voids and takes a retry', async () => {
    const { store, unspent } = outputStore();
    await store.commit(sold);
    const held = redeem(inputs, 'h', { pending: {} });
    await store.commit(held);
    expect(unspent()).toEqual([]);
    const voided = transaction([], { id: 'v', ...on(), follows: { kind: 'voids', id: 'h' } });
    await store.commit(voided);
    expect(unspent()).toEqual(['sale:1']);
    const again = redeem(inputs, 'h2', { pending: {} });
    await store.commit(again);
    const taken = transaction(again.legs, {
      id: 'c',
      ...on(),
      follows: { kind: 'captures', id: 'h2' },
    });
    expect((await store.commit(taken)).duplicate).toBe(false);
    expect((await store.commit(taken)).duplicate).toBe(true);
    await expect(store.commit(redeem(inputs, 'late'))).rejects.toThrow('it is spent by "c"');
  });
});

describe('two sales of one lot', () => {
  it('stores one of them and refuses the other (output)', async () => {
    const chart = { 'assets:shares': { outputs: true } };
    const { store, unspent } = outputStore(chart);
    const bought = buy({
      to: 'assets:shares',
      from: 'assets:bank',
      trading: 'equity:trading',
      amount: money('10', 'USD'),
      cost: money('100', 'EUR'),
      id: 'buy',
      effective: '2026-03-01',
      recorded: '2026-03-01T09:00:00.000Z',
    });
    await store.commit(bought);
    const sale = (id: string) =>
      sell({
        lots: outputsOf(bought),
        amount: money('4', 'USD'),
        to: 'assets:bank',
        trading: 'equity:trading',
        proceeds: money('50', 'EUR'),
        gain: 'income:gains',
        id,
        effective: '2026-03-02',
        recorded: '2026-03-02T09:00:00.000Z',
      }).transaction;
    const results = await Promise.allSettled([store.commit(sale('a')), store.commit(sale('b'))]);
    expect(
      results.map((result) =>
        result.status === 'fulfilled' ? 'stored' : (result.reason as LedgerConflictError).reason,
      ),
    ).toEqual(['stored', 'output']);
    expect(unspent()).toEqual(['a:1']);
  });
});
