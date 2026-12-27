// `@ducatjs/money/ledger/reconcile`: what a processor's payout and one's own records agree in, and
// the transaction that books one item (docs/explanation/ledger-design.md, "Reconciliation"). It
// only compares and builds: the rules of the transaction are in ledger.ts.
import { MoneyBag, sumByCurrency } from './bag.js';
import { ratio } from './decimal.js';
import {
  REVERSAL,
  accountName,
  amountCopy,
  check,
  fields,
  header,
  list,
  rateCopy,
  string,
  type Leg,
  type Transaction,
  type TransactionFields,
} from './ledger.js';
import { add, equals, fromMinor, negate, subtract, toScaledUnits, type Money } from './money.js';
import type { Rate, RateJSON } from './rate.js';

const ENTRY = ['id', 'amount', 'settled', 'fee', 'net', 'rate', 'date', 'data'];
const ITEM = [...REVERSAL, 'theirs', 'from', 'to', 'fees', 'trading', 'ours', 'difference'];
const PART = ['account', 'amount'];
const COMPARED = ['amount', 'settled', 'fee', 'net'] as const;
const TOTALLED = ['settled', 'fee', 'net'] as const;

/** One item as one side records it. All amounts are signed: a refund is negative. */
export interface Entry<Data = unknown> {
  /** What both sides are matched by. */
  readonly id: string;
  /** What was charged, in the charge's currency. */
  readonly amount: Money;
  /** The gross in the currency of the processor's balance; `amount` if left out. */
  readonly settled?: Money | undefined;
  /** What the processor kept, in the currency of `settled`: positive a cost, negative given back. */
  readonly fee?: Money | undefined;
  /** `settled` less `fee`. */
  readonly net?: Money | undefined;
  /** From the currency of `amount` to that of `settled`. */
  readonly rate?: Rate | undefined;
  /** Kept as given and not compared. */
  readonly date?: string | undefined;
  /** The caller's own, such as its row: handed back untouched. */
  readonly data?: Data | undefined;
}

/** A field that both sides state and don't agree in. */
export interface Difference {
  readonly field: (typeof COMPARED)[number];
  readonly ours: Money;
  readonly theirs: Money;
  /** `theirs` less `ours`; left out if their currencies differ. */
  readonly difference?: Money;
}

/** An entry of each side with one id. */
export interface Pair<Ours = unknown, Theirs = unknown> {
  readonly ours: Entry<Ours>;
  readonly theirs: Entry<Theirs>;
}

/** What `reconcile` returns. */
export interface Reconciliation<Ours = unknown, Theirs = unknown> {
  readonly matched: readonly Pair<Ours, Theirs>[];
  readonly differences: readonly (Pair<Ours, Theirs> & {
    readonly fields: readonly Difference[];
  })[];
  readonly onlyOurs: readonly Entry<Ours>[];
  readonly onlyTheirs: readonly Entry<Theirs>[];
  /** Of every entry of `theirs`. */
  readonly totals: {
    readonly settled: MoneyBag;
    readonly fee: MoneyBag;
    readonly net: MoneyBag;
  };
}

/** What `settlement` takes: a transaction's fields but those it writes, and the item. */
export interface ItemFields extends Omit<
  TransactionFields,
  'follows' | 'pending' | 'residuals' | 'rates'
> {
  /** The item as the processor states it. */
  readonly theirs: Entry;
  /** The receivable. */
  readonly from: string;
  /** What the processor owes or pays. */
  readonly to: string;
  /** The account of the fee, or how it is split, the parts summing to it. */
  readonly fees: string | readonly { readonly account: string; readonly amount: Money }[];
  /** For a receivable in the charge's currency, where that isn't the settlement currency. */
  readonly trading?: string | undefined;
  /** What was expected, for a receivable booked in the settlement currency. */
  readonly ours?: Entry | undefined;
  /** The account that takes what `theirs` settled less than `ours`. */
  readonly difference?: string | undefined;
}

/** An entry that is read: as it was given, and its amounts with those derived. */
interface Read {
  readonly given: Entry;
  readonly settled: Money;
  readonly fee: Money;
  readonly net: Money;
  readonly rate: RateJSON | undefined;
  /** Which amounts, beside `amount`, this side states. */
  readonly states: { readonly [K in (typeof COMPARED)[number]]: boolean };
}

/** Reads one entry, each value once, and applies its rules; `where` names it in a message. */
function read(value: unknown, where: string): Read {
  const source = fields(value, where, ENTRY);
  const id = string(source['id'], `${where}: id`);
  if (id === '') {
    throw new RangeError(`${where}: id is empty`);
  }
  const name = `${where} (id ${JSON.stringify(id)})`;
  const optional = (key: string): Money | undefined => {
    const given = source[key];
    return given === undefined ? undefined : amountCopy(given, `${name}: ${key}`);
  };
  const amount = amountCopy(source['amount'], `${name}: amount`);
  let settled = optional('settled');
  let fee = optional('fee');
  let net = optional('net');
  const { rate, date, data } = source;
  if (date !== undefined) {
    string(date, `${name}: date`);
  }
  const given: Record<string, unknown> = { id, amount, settled, fee, net, rate, date, data };
  for (const key in given) {
    if (given[key] === undefined) {
      delete given[key];
    }
  }
  const states = {
    amount: true,
    settled: settled !== undefined || (fee !== undefined && net !== undefined),
    fee: fee !== undefined || net !== undefined,
    net: fee !== undefined || net !== undefined,
  };

  const bad = (why: string): never => {
    throw new RangeError(`${name}: ${why}`);
  };
  const { currency } = settled ?? fee ?? net ?? amount;
  if ([settled, fee, net].some((other) => other && other.currency !== currency)) {
    bad('settled, fee and net are in different currencies');
  }
  if (settled && fee && net) {
    if (!equals(subtract(settled, fee), net)) {
      bad("settled - fee isn't net");
    }
  } else if (fee && net) {
    settled = add(fee, net);
  } else {
    if (settled === undefined) {
      if (amount.currency !== currency) {
        bad(`settled or another amount in ${currency} is needed, since amount is in another`);
      }
      settled = amount;
    }
    if (net) {
      fee = subtract(settled, net);
    } else {
      net = fee ? subtract(settled, fee) : settled;
      fee ??= fromMinor(0, currency);
    }
  }
  if (settled.currency === amount.currency) {
    if (!equals(settled, amount)) {
      bad("settled is in the currency of amount and isn't it");
    }
  } else if (toScaledUnits(settled) * toScaledUnits(amount) < 0n) {
    bad('settled and amount have opposite signs');
  }

  let kept: RateJSON | undefined;
  if (rate !== undefined) {
    // what a transaction keeps, read from toJSON() once, as exchange() reads it
    const write = (rate as { toJSON?: unknown } | null)?.toJSON;
    if (typeof write !== 'function') {
      throw new TypeError(`${name}: rate must be a Rate`);
    }
    kept = rateCopy(write.call(rate), 0);
    if (kept.from !== amount.currency || kept.to !== settled.currency) {
      bad(`the rate isn't from ${amount.currency} to ${settled.currency}`);
    }
    if (kept.from === kept.to) {
      const { num, den } = ratio(kept.rate);
      if (num !== den) {
        bad(`a rate from ${kept.from} to itself is 1`);
      }
    }
  }
  return {
    given: Object.freeze(given) as unknown as Entry,
    settled: Object.freeze(settled),
    fee: Object.freeze(fee!),
    net: Object.freeze(net),
    rate: kept,
    states,
  };
}

function readAll(value: unknown, side: string): Read[] {
  return list(value, side).map((item, index) => read(item, `${side}[${index}]`));
}

/** An id with an amount's currency and value, whatever its scale. */
function sameAmount({ given: { id, amount } }: Read): string {
  let units = toScaledUnits(amount);
  let { scale } = amount;
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  return JSON.stringify([id, amount.currency, scale, String(units)]);
}

/** The indexes of `entries` by `key`, each list last first, so that `pop` takes the first. */
function queues(entries: readonly Read[], key: (entry: Read) => string): Map<string, number[]> {
  const found = new Map<string, number[]>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const name = key(entries[index]!);
    const queue = found.get(name);
    if (queue === undefined) {
      found.set(name, [index]);
    } else {
      queue.push(index);
    }
  }
  return found;
}

/** For each entry of `theirs`, the index of the one of `ours` it pairs with. */
function pairing(ours: readonly Read[], theirs: readonly Read[]): (number | undefined)[] {
  const partner: (number | undefined)[] = [];
  const taken = new Set<number>();
  // equal amounts first, then the rest
  for (const key of [sameAmount, (entry: Read) => entry.given.id]) {
    const open = queues(ours, key);
    for (const [index, entry] of theirs.entries()) {
      if (partner[index] !== undefined) {
        continue;
      }
      const queue = open.get(key(entry));
      let other = queue?.pop();
      while (other !== undefined && taken.has(other)) {
        other = queue!.pop();
      }
      if (other !== undefined) {
        partner[index] = other;
        taken.add(other);
      }
    }
  }
  return partner;
}

/** What both sides of a pair state and don't agree in. */
function differing(ours: Read, theirs: Read): Difference[] {
  const found: Difference[] = [];
  for (const field of COMPARED) {
    if (!ours.states[field] || !theirs.states[field]) {
      continue;
    }
    const left = field === 'amount' ? ours.given.amount : ours[field];
    const right = field === 'amount' ? theirs.given.amount : theirs[field];
    if (!equals(left, right)) {
      found.push(
        Object.freeze({
          field,
          ours: left,
          theirs: right,
          ...(left.currency === right.currency && {
            difference: Object.freeze(subtract(right, left)),
          }),
        }),
      );
    }
  }
  return found;
}

/**
 * Matches the entries of two sides by `id`, those of one id first where `amount` is equal and then
 * in the order given. A pair is in `matched` if it agrees in everything both sides state. The
 * entries of the result are as they were given, without the derived amounts.
 */
export function reconcile<Ours = unknown, Theirs = unknown>(
  ours: readonly Entry<Ours>[],
  theirs: readonly Entry<Theirs>[],
): Reconciliation<Ours, Theirs> {
  const mine = readAll(ours, 'ours');
  const other = readAll(theirs, 'theirs');
  const partner = pairing(mine, other);
  const matched: Pair[] = [];
  const differences: (Pair & { fields: readonly Difference[] })[] = [];
  const onlyTheirs: Entry[] = [];
  const paired = new Set<number>();
  for (const [index, entry] of other.entries()) {
    const at = partner[index];
    if (at === undefined) {
      onlyTheirs.push(entry.given);
      continue;
    }
    paired.add(at);
    const pair = { ours: mine[at]!.given, theirs: entry.given };
    const found = differing(mine[at]!, entry);
    if (found.length === 0) {
      matched.push(Object.freeze(pair));
    } else {
      differences.push(Object.freeze({ ...pair, fields: Object.freeze(found) }));
    }
  }
  const onlyOurs = mine.filter((_, index) => !paired.has(index)).map((entry) => entry.given);
  const [settled, fee, net] = TOTALLED.map(
    (field) => new MoneyBag(sumByCurrency(other.map((entry) => entry[field]))),
  ) as [MoneyBag, MoneyBag, MoneyBag];
  return Object.freeze({
    matched: Object.freeze(matched),
    differences: Object.freeze(differences),
    onlyOurs: Object.freeze(onlyOurs),
    onlyTheirs: Object.freeze(onlyTheirs),
    totals: Object.freeze({ settled, fee, net }),
  }) as Reconciliation<Ours, Theirs>;
}

/** The accounts of the fee, each with its part, which sum to it; a name alone takes all of it. */
function feeParts(value: unknown): (fee: Money) => (readonly [string, Money])[] {
  if (typeof value === 'string') {
    const account = accountName(value);
    return (fee) => [[account, fee]];
  }
  const parts = list(value, 'fees').map((item) => {
    const { account, amount } = fields(item, 'a fee', PART);
    return [accountName(account), amountCopy(amount)] as const;
  });
  return (fee) => {
    for (const [, { currency }] of parts) {
      if (currency !== fee.currency) {
        throw new RangeError(`A fee in ${fee.currency} has a part in ${currency}`);
      }
    }
    const sum = parts.reduce((total, [, amount]) => add(total, amount), fromMinor(0, fee.currency));
    if (!equals(sum, fee)) {
      throw new RangeError(`The parts of the fee are ${sum}, not ${fee}`);
    }
    return parts;
  };
}

/**
 * The transaction that books one item as the processor states it: off the receivable `from`, the
 * fee to `fees` and the net to `to`, through `trading` where it was converted, or with what was
 * settled less than `ours` on `difference`. `undefined` if every leg would be zero.
 */
export function settlement(about: ItemFields): Transaction | undefined {
  const source = fields(about, 'the fields', ITEM);
  const head = header(source, true);
  const from = accountName(source['from']);
  const to = accountName(source['to']);
  const { fees, trading, difference, ours, theirs } = source;
  const split = feeParts(fees);
  const hub = trading === undefined ? undefined : accountName(trading);
  const gap = difference === undefined ? undefined : accountName(difference);
  if ((ours === undefined) !== (gap === undefined)) {
    throw new TypeError('ours and difference go together');
  }
  if (hub !== undefined && gap !== undefined) {
    throw new TypeError('Give trading or difference, not both');
  }
  const item = read(theirs, 'theirs');
  const expected = ours === undefined ? undefined : read(ours, 'ours');
  const parts = split(item.fee);
  const named = [from, to, hub, gap, ...parts.map(([account]) => account)];
  for (const account of [from, to, hub]) {
    if (account !== undefined && named.indexOf(account) !== named.lastIndexOf(account)) {
      throw new RangeError(`The account ${account} is used twice`);
    }
  }

  const { amount } = item.given;
  const { settled } = item;
  const converted = settled.currency !== amount.currency;
  const legs: Leg[] = [];
  const post = (account: string, value: Money): void => {
    if (value.minor !== 0) {
      legs.push({ account, amount: value });
    }
  };
  if (expected !== undefined) {
    if (expected.given.id !== item.given.id || !equals(expected.given.amount, amount)) {
      throw new RangeError('ours must have the id and the amount of theirs');
    }
    if (!converted || expected.settled.currency !== settled.currency) {
      throw new RangeError("difference needs both settled in one currency that isn't the charge's");
    }
    post(from, negate(expected.settled));
    post(gap!, subtract(expected.settled, settled));
  } else if (!converted) {
    post(from, negate(settled));
  } else if (hub !== undefined) {
    post(from, negate(amount));
    post(hub, amount);
    post(hub, negate(settled));
  } else {
    throw new RangeError(
      `${amount.currency} settled in ${settled.currency}: give trading, or ours with difference`,
    );
  }
  for (const [account, part] of parts) {
    post(account, part);
  }
  post(to, item.net);
  if (legs.length === 0) {
    return undefined;
  }
  return check({ ...head, legs, rates: converted && item.rate ? [item.rate] : [] });
}
