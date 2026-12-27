// `@ducatjs/money/ledger/revalue`: the transaction that takes what foreign balances are carried at
// to their value at given rates (docs/explanation/ledger-design.md, "Revaluation"). It only builds:
// the rules of a leg with `revalues` are in ledger.ts.
import { exact } from './exact.js';
import {
  REVERSAL,
  accountName,
  amountCopy,
  check,
  checkRounding,
  fields,
  header,
  list,
  rateOf,
  type Carrying,
  type Leg,
  type Transaction,
  type TransactionFields,
} from './ledger.js';
import {
  fromMinor,
  negate,
  subtract,
  type Money,
  type RoundingInput,
  type RoundingPolicy,
} from './money.js';
import type { Rate } from './rate.js';

const FIELDS = [...REVERSAL, 'balances', 'rates', 'gain', 'rounding'];
const BALANCE = ['account', 'quantity', 'book'];

/** What `revalue` takes: a transaction's fields but those it writes, and what to revalue. */
export interface RevaluationFields extends Omit<
  TransactionFields,
  'follows' | 'pending' | 'residuals' | 'rates'
> {
  /** What `carrying` returns, each with its account: one currency of one account. */
  readonly balances: readonly (Carrying & { readonly account: string })[];
  /** Each from a currency of `balances` to the books' currency. */
  readonly rates: readonly Rate[];
  /** The account that takes the other side of every difference. */
  readonly gain: string;
  /** How each value is rounded, halfExpand by default. */
  readonly rounding?: RoundingInput;
}

/**
 * The transaction that takes each balance to the value of its quantity at the rate given, rounded
 * once: on its account a leg of value less book that revalues the currency, and on `gain` the
 * negation. A balance that is carried at its value gets no legs, and `undefined` means that none
 * differs. `rates` of the transaction are those that valued a quantity. The rates' dates aren't
 * compared with `effective`.
 */
export function revalue(about: RevaluationFields): Transaction | undefined {
  const source = fields(about, 'the fields', FIELDS);
  const { balances, rates, gain, rounding } = source;
  const head = header(source, true);
  const to = accountName(gain);
  checkRounding(rounding);
  const seen = new Set<string>();
  let books: string | undefined;
  const held = list(balances, 'balances').map((item) => {
    const given = fields(item, 'a balance', BALANCE);
    const account = accountName(given['account']);
    const { quantity, book } = given;
    if (quantity === undefined || book === undefined) {
      throw new TypeError(`Some of the legs of ${account} have no book: its balance isn't known`);
    }
    const balance = {
      account,
      quantity: amountCopy(quantity, 'quantity'),
      book: amountCopy(book, 'book'),
    };
    const { currency } = balance.quantity;
    books ??= balance.book.currency;
    if (balance.book.currency !== books) {
      throw new RangeError(`Books are in ${books} and ${balance.book.currency}`);
    }
    if (currency === books) {
      throw new RangeError(`The quantity of ${account} is in ${books}, the books' currency`);
    }
    if (account === to) {
      throw new RangeError(`The gain account ${to} is revalued`);
    }
    const key = JSON.stringify([account, currency]);
    if (seen.has(key)) {
      throw new RangeError(`${account} is there twice in ${currency}`);
    }
    seen.add(key);
    return balance;
  });
  if (books === undefined) {
    throw new RangeError('A revaluation needs a balance');
  }
  const byPair = new Map<string, ReturnType<typeof rateOf>>();
  for (const item of list(rates, 'rates')) {
    const rate = rateOf(item);
    const pair = `${rate.kept.from} to ${rate.kept.to}`;
    if (byPair.has(pair)) {
      throw new RangeError(`Two rates from ${pair}`);
    }
    byPair.set(pair, rate);
  }
  const used = new Set<ReturnType<typeof rateOf>['kept']>();
  const legs: Leg[] = [];
  for (const { account, quantity, book } of held) {
    const { currency } = quantity;
    // nothing is worth nothing at every rate, so none is asked for
    let value: Money = fromMinor(0, books);
    if (quantity.minor !== 0) {
      const rate = byPair.get(`${currency} to ${books}`);
      if (rate === undefined) {
        throw new RangeError(`No rate from ${currency} to ${books}`);
      }
      used.add(rate.kept);
      const unrounded = exact(quantity).convert(rate.at);
      // a mode and a policy are two overloads of round()
      value = unrounded.round(rounding as RoundingPolicy);
    }
    const difference = subtract(value, book);
    if (difference.minor !== 0) {
      legs.push(
        { account, amount: difference, revalues: currency },
        { account: to, amount: negate(difference) },
      );
    }
  }
  return legs.length === 0 ? undefined : check({ ...head, legs, rates: [...used] });
}
