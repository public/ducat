// `@ducatjs/money/ledger/invoice`: the transaction that posts an assessment
// (docs/explanation/ledger-design.md, "Invoicing"). It does no tax arithmetic and looks no rate
// up: the rules of the transaction are in ledger.ts and those of the assessment in levies.ts.
// It imports the assessment's types only, so the levy engine is not loaded.
import { currencyExponent } from './currency.js';
import { ExactMoney, isExactMoney } from './exact.js';
import {
  accountName,
  amountCopy,
  check,
  fields as checkedFields,
  header,
  list,
  rateOf,
  string,
  type Leg,
  type Residual,
  type Transaction,
  type TransactionFields,
} from './ledger.js';
import type { Assessment } from './levies.js';
import { add, negate, type Money } from './money.js';
import type { RateJSON } from './rate.js';

const INVOICE = [
  'id',
  'effective',
  'recorded',
  'key',
  'description',
  'metadata',
  'as',
  'party',
  'net',
  'levies',
  'rounding',
];

/** What `invoice` takes: a transaction's fields but those it writes, and the accounts to post to. */
export interface InvoiceFields extends Omit<
  TransactionFields,
  'follows' | 'pending' | 'residuals' | 'rates'
> {
  /** Which side of the assessment the books are on. */
  readonly as: 'seller' | 'buyer';
  /** The party: it owes `payable` in a sale and is owed it in a purchase. */
  readonly party: string;
  /** One account for the lines' net, or each line's account by line id. */
  readonly net: string | Readonly<Record<string, string>>;
  /** Each levy's account by levy id. */
  readonly levies: Readonly<Record<string, string>>;
  /** Where the adjustment and the notes of rounding go. */
  readonly rounding: string;
}

type Values = Readonly<Record<string, unknown>>;

function object(value: unknown, what: string): Values {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${what} must be an object`);
  }
  return value as Values;
}

/** One id's account from an own property of a map; entries of other ids are not read. */
function mapped(map: Values, id: string, what: string): string {
  if (!Object.hasOwn(map, id)) {
    throw new RangeError(`${what} has no account for ${JSON.stringify(id)}`);
  }
  return accountName(map[id]);
}

/** A frozen copy of an ExactMoney, read once like `amountCopy`. */
function exactCopy(value: unknown, what: string): ExactMoney {
  if (!isExactMoney(value)) {
    throw new TypeError(`${what} must be an ExactMoney (from this copy of ducat)`);
  }
  const { currency, numerator, denominator } = value;
  currencyExponent(currency);
  const copy = new ExactMoney(currency, BigInt(numerator), BigInt(denominator));
  Object.freeze(copy);
  return copy;
}

interface ReadLine {
  readonly id: string;
  readonly net: Money;
}

interface ReadTotal {
  readonly id: string;
  readonly amount: Money;
  readonly residual: ExactMoney;
}

/**
 * The transaction that posts `assessment` for the seller or the buyer, or `undefined` when there is
 * no leg and no note. The assessment's sums are trusted: one that doesn't add up gives
 * `transaction()`'s `UnbalancedTransactionError`.
 */
export function invoice(assessment: Assessment, fields: InvoiceFields): Transaction | undefined {
  const source = checkedFields(fields, 'the fields', INVOICE);
  const { as, party, net, levies, rounding } = source;
  const head = header(source, true);
  const side = string(as, 'as');
  if (side !== 'seller' && side !== 'buyer') {
    throw new RangeError(`as must be 'seller' or 'buyer', got ${JSON.stringify(side)}`);
  }
  const partyAccount = accountName(party);
  let single: string | undefined;
  let map: Values | undefined;
  if (typeof net === 'string') {
    single = accountName(net);
  } else {
    map = object(net, 'net');
  }
  const levyMap = object(levies, 'levies');
  const roundingAccount = accountName(rounding);

  const given = object(assessment, 'the assessment');
  const { lines: givenLines, totals: givenTotals, conversions: givenConversions } = given;
  const lines: ReadLine[] = list(givenLines, "the assessment's lines").map((item) => {
    const line = object(item, 'a line');
    return {
      id: string(line['id'], "a line's id"),
      net: amountCopy(line['net'], "a line's net"),
    };
  });
  const totals: ReadTotal[] = list(givenTotals, "the assessment's totals").map((item) => {
    const total = object(item, 'a total');
    return {
      id: string(total['id'], "a total's id"),
      amount: amountCopy(total['amount'], "a total's amount"),
      residual: exactCopy(total['residual'], "a total's residual"),
    };
  });
  const calls = new Map<unknown, RateJSON>();
  const seen = new Set<string>();
  const rates: RateJSON[] = [];
  for (const item of list(givenConversions, "the assessment's conversions")) {
    const conversion = object(item, 'a conversion');
    const rate = conversion['rate'];
    let kept = calls.get(rate);
    if (kept === undefined) {
      kept = rateOf(rate).kept;
      calls.set(rate, kept);
    }
    const text = JSON.stringify(kept);
    if (!seen.has(text)) {
      seen.add(text);
      rates.push(kept);
    }
  }
  amountCopy(given['net'], "the assessment's net");
  const adjustment = amountCopy(given['adjustment'], "the assessment's adjustment");
  const payable = amountCopy(given['payable'], "the assessment's payable");

  interface NetLeg {
    readonly account: string;
    readonly amount: Money;
  }
  const nets: NetLeg[] = [];
  if (single !== undefined) {
    let sum: Money | undefined;
    for (const { net: value } of lines) {
      sum = sum === undefined ? value : add(sum, value);
    }
    if (sum !== undefined) {
      nets.push({ account: single, amount: sum });
    }
  } else {
    const sums = new Map<string, Money>();
    for (const { id, net: value } of lines) {
      const account = mapped(map!, id, 'net');
      const held = sums.get(account);
      sums.set(account, held === undefined ? value : add(held, value));
    }
    for (const [account, amount] of sums) {
      nets.push({ account, amount });
    }
  }
  const accounts = totals.map(({ id }) => mapped(levyMap, id, 'levies'));

  const sign = side === 'seller' ? 1 : -1;
  const legs: Leg[] = [];
  const addLeg = (account: string, amount: Money): void => {
    const posted = sign === 1 ? amount : negate(amount);
    if (posted.minor !== 0) {
      legs.push({ account, amount: posted });
    }
  };
  addLeg(partyAccount, payable);
  for (const { account, amount } of nets) {
    addLeg(account, negate(amount));
  }
  for (const [index, total] of totals.entries()) {
    addLeg(accounts[index]!, negate(total.amount));
  }
  addLeg(roundingAccount, negate(adjustment));

  const notes: Residual[] = [];
  for (const [index, total] of totals.entries()) {
    if (!total.residual.isZero()) {
      notes.push({
        on: accounts[index]!,
        account: roundingAccount,
        amount: sign === 1 ? total.residual.negate() : total.residual,
      });
    }
  }
  if (legs.length === 0 && notes.length === 0) {
    return undefined;
  }
  return check({
    ...head,
    legs,
    ...(notes.length === 0 ? {} : { residuals: notes }),
    ...(rates.length === 0 ? {} : { rates }),
  });
}
