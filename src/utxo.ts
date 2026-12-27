// `@ducatjs/money/ledger/utxo`: building and reading the outputs of a ledger
// (docs/explanation/ledger-design.md, "UTXO"). The rules that a journal and a store apply are in
// ledger.ts; here are free functions that read each of the caller's values once.
import {
  fields,
  leg,
  list,
  marked,
  outputCopy,
  outputsMadeBy,
  string,
  amountCopy,
  check,
  transaction,
  type Leg,
  type Output,
  type Transaction,
  type TransactionFields,
} from './ledger.js';
import { CurrencyMismatchError, fromMinor, negate, toScaledUnits, type Money } from './money.js';

/**
 * Marks a leg made by `debit` or `credit` as one that makes an output, with `metadata` if any. The
 * journal wants it in the normal sign of its account.
 */
export function output(line: Leg, metadata?: Readonly<Record<string, string>>): Leg {
  const given = fields(line, 'a leg', ['account', 'amount', 'book', 'output', 'spends']);
  const { account, amount, book } = given;
  if (given['output'] !== undefined || given['spends'] !== undefined) {
    throw new RangeError('The leg is an output or a spend already');
  }
  return marked(leg(account, amount, book), { metadata }, undefined);
}

/** The outputs `entry` makes, with their ids; none for a hold, which makes them when captured. */
export function outputsOf(entry: Transaction): readonly Output[] {
  return Object.freeze(outputsMadeBy(check(entry)));
}

/**
 * A transaction that spends each of `inputs`, in order, followed by the legs of `outputs` as they
 * are. It has the rules of `transaction()`; the journal compares each input with what it stored.
 */
export function spend(
  inputs: readonly Output[],
  outputs: readonly Leg[],
  about: TransactionFields,
): Transaction {
  const spent = list(inputs, 'inputs').map(outputCopy);
  if (spent.length === 0) {
    throw new RangeError('A spend needs an input');
  }
  const spending = spent.map(({ id, account, amount, book, metadata }) => {
    const spends = metadata === undefined ? { id } : { id, metadata };
    return book === undefined
      ? { account, amount: negate(amount), spends }
      : { account, amount: negate(amount), book: negate(book), spends };
  });
  return transaction([...spending, ...(list(outputs, 'outputs') as Leg[])], about);
}

/** An output to choose from, with its size: the magnitude in units at the common scale. */
interface Coin {
  readonly output: Output;
  readonly size: bigint;
}

interface Choice {
  readonly coins: readonly Coin[];
  readonly currency: string;
  /** The target in units at `scale`, which is the largest of the target's and the outputs'. */
  readonly goal: bigint;
  readonly scale: number;
  readonly targetScale: number;
}

/** The list and the target that selection takes, checked as a whole. */
function choice(unspent: unknown, target: unknown): Choice {
  const outputs = list(unspent, 'unspent').map(outputCopy);
  const goal = amountCopy(target);
  if (toScaledUnits(goal) <= 0n) {
    throw new RangeError('The target must be positive');
  }
  if (new Set(outputs.map(({ amount }) => toScaledUnits(amount) > 0n)).size > 1) {
    throw new RangeError('The outputs are of both signs');
  }
  if (new Set(outputs.map(({ id }) => id)).size !== outputs.length) {
    throw new RangeError('An output is there twice');
  }
  const { currency } = goal;
  let { scale } = goal;
  for (const { amount } of outputs) {
    if (amount.currency !== currency) {
      throw new CurrencyMismatchError(currency, amount.currency);
    }
    scale = Math.max(scale, amount.scale);
  }
  const units = (amount: Money) => toScaledUnits(amount) * 10n ** BigInt(scale - amount.scale);
  return {
    coins: outputs.map((given) => {
      const size = units(given.amount);
      return { output: given, size: size < 0n ? -size : size };
    }),
    currency,
    goal: units(goal),
    scale,
    targetScale: goal.scale,
  };
}

/** A new array of the coins, largest first; sort() keeps ties as they were given. */
function largestFirst(coins: readonly Coin[]): Coin[] {
  return [...coins].sort(
    (left, right) => Number(left.size < right.size) - Number(left.size > right.size),
  );
}

export type Strategy = 'inOrder' | 'largestFirst';

export interface Selection {
  /** In the order taken. */
  readonly inputs: readonly Output[];
  /** What the inputs hold above the target, zero or more. */
  readonly change: Money;
}

/**
 * Takes outputs until they reach `target`, a positive amount whatever the outputs' sign: in the
 * order given, or the largest first. `undefined` if all of them don't reach it. It drops no input
 * that turns out not to be needed, and doesn't promise the fewest.
 */
export function select(
  unspent: readonly Output[],
  target: Money,
  strategy: Strategy,
): Selection | undefined {
  const { coins, currency, goal, scale, targetScale } = choice(unspent, target);
  const name = string(strategy, 'strategy');
  if (name !== 'inOrder' && name !== 'largestFirst') {
    throw new RangeError(`Unknown strategy ${JSON.stringify(name)}`);
  }
  const taken: Output[] = [];
  let sum = 0n;
  let finest = targetScale;
  for (const { output: coin, size } of name === 'inOrder' ? coins : largestFirst(coins)) {
    taken.push(coin);
    sum += size;
    finest = Math.max(finest, coin.amount.scale);
    if (sum >= goal) {
      // exact: what is summed has no more decimals than `finest`
      const rest = (sum - goal) / 10n ** BigInt(scale - finest);
      return Object.freeze({
        inputs: Object.freeze(taken),
        change: Object.freeze(fromMinor(rest, currency, finest)),
      });
    }
  }
  return undefined;
}

export interface ExactSelection {
  /** In the order given; absent if none were found. */
  readonly inputs?: readonly Output[];
  /** Whether the answer is certain: without `inputs`, that no outputs sum to the target. */
  readonly finished: boolean;
}

/**
 * Looks for outputs that sum to `target` exactly, a positive amount whatever their sign. The search
 * is fixed, so that a port gives the same answer: the largest first, ties as given; an output is
 * taken if it fits, else skipped with all after it of its value; a branch stops when the rest can't
 * reach the target; on the way back, all outputs of the value dropped are skipped. Each output
 * looked at is a step, and at most `limit` are taken. `finished: false` is an ordinary answer for
 * amounts of many values.
 */
export function selectExact(
  unspent: readonly Output[],
  target: Money,
  limit: number = 100_000,
): ExactSelection {
  const { coins, goal } = choice(unspent, target);
  if (typeof limit !== 'number') {
    throw new TypeError('limit must be a number');
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError('limit must be a positive safe integer');
  }
  const sorted = largestFirst(coins);
  const { length } = sorted;
  // what is left from each position on, and where its run of one value ends
  const rest = Array.from({ length: length + 1 }, () => 0n);
  const after = Array.from({ length }, () => length);
  for (let at = length - 1; at >= 0; at--) {
    rest[at] = rest[at + 1]! + sorted[at]!.size;
    if (at + 1 < length) {
      after[at] = sorted[at + 1]!.size === sorted[at]!.size ? after[at + 1]! : at + 1;
    }
  }
  const taken: number[] = [];
  let at = 0;
  let sum = 0n;
  let steps = 0;
  while (sum !== goal) {
    if (sum + rest[at]! < goal) {
      const last = taken.pop();
      if (last === undefined) {
        return Object.freeze({ finished: true });
      }
      sum -= sorted[last]!.size;
      at = after[last]!;
      continue;
    }
    if (steps === limit) {
      return Object.freeze({ finished: false });
    }
    steps++;
    const next = sum + sorted[at]!.size;
    if (next <= goal) {
      taken.push(at);
      sum = next;
      at++;
    } else {
      // none of this value fits
      at = after[at]!;
    }
  }
  const chosen = new Set(taken.map((position) => sorted[position]));
  const inputs = coins.filter((coin) => chosen.has(coin)).map((coin) => coin.output);
  return Object.freeze({ inputs: Object.freeze(inputs), finished: true });
}

/** One step of a walk back from an output. */
export interface Provenance {
  readonly output: Output;
  /** The transaction that made it. */
  readonly transaction: Transaction;
  /** The ids that transaction spends in the output's currency, in the order of its legs. */
  readonly inputs: readonly string[];
}

/** A transaction that made outputs, as the walk needs it. */
interface Source {
  readonly transaction: Transaction;
  readonly outputs: ReadonlyMap<string, Output>;
  /** What it spends, by currency. */
  readonly inputs: ReadonlyMap<string, readonly string[]>;
}

function source(entry: unknown, id: string): Source {
  if (entry === undefined) {
    throw new RangeError(`No transaction ${JSON.stringify(id)} is stored`);
  }
  const checked = check(entry);
  const inputs = new Map<string, string[]>();
  for (const { amount, spends } of checked.legs) {
    if (spends !== undefined) {
      const ids = inputs.get(amount.currency);
      if (ids === undefined) {
        inputs.set(amount.currency, [spends.id]);
      } else {
        ids.push(spends.id);
      }
    }
  }
  inputs.forEach(Object.freeze);
  const outputs = new Map(outputsMadeBy(checked).map((made) => [made.id, made]));
  return { transaction: checked, outputs, inputs };
}

/**
 * The output `id`, then what it came from, breadth first and each once: the transaction that made
 * it and the outputs that one spent in the same currency. Outputs don't say which input paid which
 * output, and reversed spends are walked through like any other. `books` is a journal, or anything
 * with its `byId`.
 */
export function provenance(
  books: { byId(id: string): Transaction | undefined },
  id: string,
): readonly Provenance[] {
  const byId = (books as { byId?: unknown } | null | undefined)?.byId;
  if (typeof byId !== 'function') {
    throw new TypeError('books must have a byId');
  }
  const queue = [string(id, 'id')];
  const seen = new Set(queue);
  const sources = new Map<string, Source>();
  // the lists of inputs walked: one is shared by all outputs of a transaction and currency
  const walked = new Set<readonly string[]>();
  const found: Provenance[] = [];
  const none: readonly string[] = Object.freeze([]);
  // the queue grows as it is walked
  for (const current of queue) {
    // the index follows the last colon; a transaction id may hold others
    const owner = current.slice(0, Math.max(current.lastIndexOf(':'), 0));
    let from = sources.get(owner);
    if (from === undefined) {
      from = source(owner === '' ? undefined : byId.call(books, owner), owner);
      sources.set(owner, from);
    }
    const made = from.outputs.get(current);
    if (made === undefined) {
      throw new RangeError(`No output ${JSON.stringify(current)} is stored`);
    }
    const inputs = from.inputs.get(made.amount.currency) ?? none;
    found.push(Object.freeze({ output: made, transaction: from.transaction, inputs }));
    if (!walked.has(inputs)) {
      walked.add(inputs);
      for (const input of inputs) {
        if (!seen.has(input)) {
          seen.add(input);
          queue.push(input);
        }
      }
    }
  }
  return Object.freeze(found);
}
