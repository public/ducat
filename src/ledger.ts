// `@ducatjs/money/ledger`: transactions that balance in every currency
// (docs/explanation/ledger-design.md). Free functions and plain data: no Money method, clock,
// randomness or global state. Every rule is applied to values as JavaScript can make them, since a
// journal and a store apply the same rules again to transactions they didn't build.
import { MoneyBag, sumByCurrency } from './bag.js';
import { currencyExponent } from './currency.js';
import { parseDecimal, ratio } from './decimal.js';
import { exact, ExactMoney, isExactMoney } from './exact.js';
import {
  add,
  equals,
  fromMinor,
  isMoney,
  money,
  negate,
  toScaledUnits,
  type Money,
  type MoneyJSON,
  type RoundingInput,
} from './money.js';
// types only: the Rate class isn't loaded
import type { Rate, RateJSON, RateQuote } from './rate.js';

/** One line of a transaction. A positive amount is a debit, a negative one a credit. */
export interface Leg {
  readonly account: string;
  readonly amount: Money;
}

/**
 * A note of what rounding left out on one leg: `exact - posted`, debit-positive, and not zero. It
 * is not money, so it is never a leg and takes no part in the zero rule.
 */
export interface Residual {
  /** Where a settlement of it goes, such as a rounding or income account; not `on`. */
  readonly account: string;
  /** The account whose leg was rounded. It needs no leg: an amount can round to nothing. */
  readonly on: string;
  readonly amount: ExactMoney;
}

/** What is carried for one `on`, `account` and currency: the sum of their notes, zero included. */
export interface Carried {
  readonly account: string;
  readonly on: string;
  readonly amount: ExactMoney;
}

/** The fields of a settlement: those of its transaction, and what is settled. */
export interface SettlementFields extends Omit<
  TransactionFields,
  'follows' | 'residuals' | 'rates'
> {
  readonly on: string;
  readonly account: string;
  /** What is carried for them, as `journal.carried` or a store gives it. */
  readonly carried: ExactMoney;
}

/** The fields of an exchange: those of its transaction, and what is converted. */
export interface ExchangeFields extends Omit<TransactionFields, 'follows' | 'residuals' | 'rates'> {
  /** The account that gives, for a positive `amount`. */
  readonly from: string;
  /** The account that receives. It may be `from`. */
  readonly to: string;
  /** The account the two currencies pass through; not `from`, `to` or `account`. */
  readonly trading: string;
  /** Where a settlement of what rounding left out goes. */
  readonly account: string;
  /** In `rate.from`, of either sign, not zero. */
  readonly amount: Money;
  readonly rate: Rate;
  /** As `convertDetailed` takes it: a mode or a policy (default halfExpand). */
  readonly rounding?: RoundingInput;
}

/** What must still hold when a transaction is stored, or it is refused (`carried`). */
export interface Expectations {
  /** At most one for a pair and currency. */
  readonly carried?: readonly Carried[] | undefined;
}

export interface TransactionFields {
  readonly id: string;
  /** 'YYYY-MM-DD': the day the transaction counts in the books. */
  readonly effective: string;
  /** 'YYYY-MM-DDTHH:mm:ss.sssZ': when the books learned of it. */
  readonly recorded?: string;
  /** Idempotency key: a journal holds one transaction for each. Without one, the id is the key. */
  readonly key?: string;
  /** What this transaction does to a stored one, named by its id. `reversal` writes it. */
  readonly follows?: { readonly kind: 'reverses'; readonly id: string };
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Notes of what rounding left out. An empty list is left out. */
  readonly residuals?: readonly Residual[];
  /**
   * The rates it was converted at, in the order used, as `rate.toJSON()` writes them. An empty list
   * is left out.
   */
  readonly rates?: readonly RateJSON[];
}

export interface Transaction extends TransactionFields {
  readonly legs: readonly Leg[];
}

/** The JSON form, version 1, which later releases keep reading. */
export interface TransactionJSON extends Omit<TransactionFields, 'residuals' | 'rates'> {
  readonly version: 1;
  readonly legs: readonly { readonly account: string; readonly amount: MoneyJSON }[];
  /** `amount.amount` is the exact value in major units as 'numerator/denominator'. */
  readonly residuals?: readonly {
    readonly account: string;
    readonly on: string;
    readonly amount: { readonly amount: string; readonly currency: string };
  }[];
  readonly rates?: readonly RateJSON[];
}

/** Thrown when the legs of a transaction don't sum to zero in every currency. */
export class UnbalancedTransactionError extends RangeError {
  override name = 'UnbalancedTransactionError';
  /** Each non-zero sum, in the order the currencies first appear. */
  readonly imbalances: readonly Money[];
  constructor(imbalances: readonly Money[]) {
    const copy = Array.from(imbalances);
    const sums = copy.map((sum) => {
      const { amount, currency } = sum.toJSON();
      return `${currency} ${amount}`;
    });
    super(`Unbalanced transaction: ${sums.join(', ')}`);
    this.imbalances = Object.freeze(copy);
  }
}

type Values = Readonly<Record<string, unknown>>;

// what reversal(), settle() and exchange() take: a transaction's fields but the ones they write
const REVERSAL = ['id', 'effective', 'recorded', 'key', 'description', 'metadata'];
const SETTLEMENT = [...REVERSAL, 'carried', 'on', 'account'];
const EXCHANGE = [...REVERSAL, 'from', 'to', 'trading', 'account', 'amount', 'rate', 'rounding'];
const FIELDS = [...REVERSAL, 'follows', 'residuals', 'rates'];
const TRANSACTION = [...FIELDS, 'legs'];
const LEG = ['account', 'amount'];
const NOTE = ['account', 'on', 'amount'];
// what a store can list in found.supports, each named as the field it keeps
const FEATURES = ['residuals', 'rates'] as const;
const RATE = [
  'from',
  'to',
  'rate',
  'source',
  'asOf',
  'availableAt',
  'validUntil',
  'type',
  'quote',
  'derivedFrom',
];
const QUOTE = ['rate', 'per', 'inverted'];
const TIMES = ['asOf', 'availableAt', 'validUntil'];
const DEPTH = 100;
const EXACT = /^-?(?:0|[1-9]\d*)\/(?:0|[1-9]\d*)$/;
const JSON_TRANSACTION = [...TRANSACTION, 'version'];
const JSON_AMOUNT = ['amount', 'currency'];

function object(value: unknown, what: string): Values {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${what} must be an object`);
  }
  return value as Values;
}

/**
 * Whether `source` only inherits `name` from Object.prototype, of this realm or another: what a
 * library added there is on every object, so it says nothing about this one.
 */
function fromObjectPrototype(source: object, name: string): boolean {
  let owner: object = source;
  while (!Object.hasOwn(owner, name)) {
    owner = Object.getPrototypeOf(owner) as object;
  }
  return (
    owner !== source &&
    Object.getPrototypeOf(owner) === null &&
    Object.hasOwn(owner, 'hasOwnProperty')
  );
}

/**
 * Refuses a field that isn't `known`, so that a misspelt one, or one from a later ducat, is not
 * dropped without a word. Inherited ones count, since they can be read; `undefined` is absent.
 */
function fields(value: unknown, what: string, known: readonly string[]): Values {
  const source = object(value, what);
  for (const name in source) {
    if (!known.includes(name) && !fromObjectPrototype(source, name) && source[name] !== undefined) {
      throw new TypeError(`Unknown field "${name}" of ${what}`);
    }
  }
  return source;
}

function string(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${what} must be a string`);
  }
  return value;
}

/**
 * A copy of an array, the length and each index read once, so that what is checked is what is kept:
 * an array's iterator, which a subclass or a Proxy can change, is not asked. A hole is `undefined`.
 */
function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${what} must be an array`);
  }
  return Array.from({ length: value.length }, (_, index) => (value as unknown[])[index]);
}

function accountName(value: unknown): string {
  const name = string(value, 'account');
  if (name.split(':').some((segment) => segment === '' || segment.trim() !== segment)) {
    throw new RangeError(`Invalid account name ${JSON.stringify(name)}`);
  }
  return name;
}

/**
 * A frozen copy of a Money. Money instances aren't frozen, so JavaScript can change one that a
 * caller still holds; `fromMinor` also checks what it is given.
 */
function amountCopy(value: unknown): Money {
  if (!isMoney(value)) {
    throw new TypeError('amount must be Money (from this copy of ducat)');
  }
  return Object.freeze(fromMinor(value.minor, value.currency, value.scale));
}

/** A leg with a good account and a non-zero amount. */
function leg(account: unknown, amount: unknown): Leg {
  const checked = { account: accountName(account), amount: amountCopy(amount) };
  // fromMinor keeps zero as the number 0
  if (checked.amount.minor === 0) {
    throw new RangeError(`A leg of ${checked.account} is zero`);
  }
  return Object.freeze(checked);
}

/** A frozen copy of an ExactMoney, judged from the values it keeps, each read once. */
function exactCopy(value: unknown): ExactMoney {
  if (!isExactMoney(value)) {
    throw new TypeError('amount must be an ExactMoney (from this copy of ducat)');
  }
  const { currency, numerator, denominator } = value;
  currencyExponent(currency);
  // on bigints it is reduced again, and a zero denominator throws
  const copy = new ExactMoney(currency, BigInt(numerator), BigInt(denominator));
  // the type Object.freeze gives lacks the class's private method
  Object.freeze(copy);
  return copy;
}

/** `on`, `account` and an exact amount, which may be zero. */
function pairCopy(value: unknown, what: string): Carried {
  const { account, on, amount } = fields(value, what, NOTE);
  return Object.freeze({
    account: accountName(account),
    on: accountName(on),
    amount: exactCopy(amount),
  });
}

/** A settlement goes to another account than the one that was rounded. */
function twoAccounts({ on, account }: Carried): void {
  if (on === account) {
    throw new RangeError(`A residual on ${on} can't be settled to the same account`);
  }
}

/** A note: a non-zero amount, between two accounts. */
function noteCopy(value: unknown): Residual {
  const note = pairCopy(value, 'a residual');
  if (note.amount.isZero()) {
    throw new RangeError(`A residual on ${note.on} is zero`);
  }
  twoAccounts(note);
  return note;
}

/** One string for each pair and currency. */
function pairKey({ on, account, amount }: Carried): string {
  return JSON.stringify([on, account, amount.currency]);
}

/** Carried amounts, one for a pair and currency at most. */
function carriedCopy(value: unknown, what: string): Carried[] {
  const items = list(value, what).map((item) => pairCopy(item, `an entry of ${what}`));
  if (new Set(items.map(pairKey)).size !== items.length) {
    throw new RangeError(`${what} has a pair and currency twice`);
  }
  return items;
}

/** The carried amounts expected, none if `expect` is left out. */
function expectedCarried(expect: unknown): Carried[] {
  if (expect === undefined) {
    return [];
  }
  const { carried } = fields(expect, 'expect', ['carried']);
  return carried === undefined ? [] : carriedCopy(carried, 'expect.carried');
}

/** Whether `text` is an instant as toISOString writes one: a real day and time, years 0 to 9999. */
function isInstant(text: string): boolean {
  const time = Date.parse(text);
  // Date rolls 30 February and 24:00 over, so only the form it writes back is real.
  return text.length === 24 && !Number.isNaN(time) && new Date(time).toISOString() === text;
}

/**
 * An object whose own keys are all it holds. A Map or a class instance has none to copy: refuse it
 * rather than empty it. The prototype of the prototype is null for a plain object of any realm.
 */
function plain(value: unknown, what: string): Values {
  const source = object(value, what);
  const prototype = Object.getPrototypeOf(source) as object | null;
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    throw new TypeError(`${what} must be a plain object`);
  }
  return source;
}

/** 'YYYY-MM-DD', a real day. */
function day(value: unknown, what: string): string {
  const text = string(value, what);
  // the first 24 characters of the appended text are the date itself only if it has 10
  if (!isInstant(`${text}T00:00:00.000Z`)) {
    throw new RangeError(`${what} must be a real date as 'YYYY-MM-DD'`);
  }
  return text;
}

/** 'YYYY-MM-DDTHH:mm:ss.sssZ', a real time. */
function instant(value: unknown, what: string): string {
  const text = string(value, what);
  if (!isInstant(text)) {
    throw new RangeError(`${what} must be a real time as 'YYYY-MM-DDTHH:mm:ss.sssZ'`);
  }
  return text;
}

function metadataCopy(value: unknown): Readonly<Record<string, string>> | undefined {
  const source = plain(value, 'metadata');
  const entries: [string, string][] = [];
  for (const name of Object.keys(source)) {
    const text = source[name];
    if (text !== undefined) {
      entries.push([name, string(text, `metadata ${JSON.stringify(name)}`)]);
    }
  }
  // fromEntries defines properties, so a key such as __proto__ is an ordinary one
  return entries.length === 0 ? undefined : Object.freeze(Object.fromEntries(entries));
}

function followsCopy(value: unknown): NonNullable<Transaction['follows']> {
  const { kind, id } = fields(value, 'follows', ['kind', 'id']);
  const given = string(kind, 'follows.kind');
  const target = string(id, 'follows.id');
  if (given !== 'reverses') {
    throw new RangeError(`Unknown follows.kind ${JSON.stringify(given)}`);
  }
  if (target === '') {
    throw new RangeError('follows.id is empty');
  }
  return Object.freeze({ kind: given, id: target });
}

/** Throws unless every currency sums to zero, legs of different scales summed exactly. */
function checkBalance(legs: readonly Leg[]): void {
  const sums = new Map<string, { units: bigint; scale: number }>();
  for (const { amount } of legs) {
    const sum = sums.get(amount.currency) ?? { units: 0n, scale: 0 };
    const scale = Math.max(sum.scale, amount.scale);
    sums.set(amount.currency, {
      units:
        sum.units * 10n ** BigInt(scale - sum.scale) +
        toScaledUnits(amount) * 10n ** BigInt(scale - amount.scale),
      scale,
    });
  }
  const imbalances: Money[] = [];
  for (const [currency, { units, scale }] of sums) {
    if (units !== 0n) {
      imbalances.push(Object.freeze(fromMinor(units, currency, scale)));
    }
  }
  if (imbalances.length > 0) {
    throw new UnbalancedTransactionError(imbalances);
  }
}

/** A rate as `ratio()` reads one, positive. */
function rateRatio(value: unknown, what: string): ReturnType<typeof ratio> {
  const text = string(value, what);
  let read;
  try {
    read = ratio(text);
  } catch (error) {
    // ratio() throws SyntaxError for what is no number; here that is a bad value
    throw error instanceof SyntaxError ? new RangeError(error.message) : error;
  }
  if (read.num <= 0n) {
    throw new RangeError(`${what} must be positive`);
  }
  return read;
}

/** A published quote, which says the same as `rate`: rate / per, or per / rate when inverted. */
function quoteCopy(value: unknown, rate: ReturnType<typeof ratio>): RateQuote {
  const { rate: text, per, inverted } = fields(value, 'a quote', QUOTE);
  const published = rateRatio(text, 'quote.rate');
  if (
    (per !== undefined && typeof per !== 'number') ||
    (inverted !== undefined && typeof inverted !== 'boolean')
  ) {
    throw new TypeError("A quote's per or inverted is of a wrong type");
  }
  if (per !== undefined && !(Number.isSafeInteger(per) && per > 0)) {
    throw new RangeError(`A quote's per is a positive integer, got ${per}`);
  }
  const units = BigInt(per ?? 1);
  const num = inverted === true ? published.den * units : published.num;
  const den = inverted === true ? published.num : published.den * units;
  if (num * rate.den !== den * rate.num) {
    throw new RangeError(`Quote ${text as string} isn't the rate`);
  }
  return Object.freeze({
    rate: text as string,
    ...(per === undefined ? {} : { per }),
    ...(inverted === undefined ? {} : { inverted }),
  });
}

/**
 * A frozen copy of a rate's JSON, `depth` levels down a trail, with every rule a Rate has, so that
 * `rateFromJSON` reads it. Its fields are in one order, so that two compare as text.
 */
function rateCopy(value: unknown, depth: number): RateJSON {
  const source = fields(value, 'a rate', RATE);
  const copy: Record<string, unknown> = {};
  // the strings, in toJSON's order; from and to are required here, rate by rateRatio
  for (const [index, name] of RATE.slice(0, 8).entries()) {
    const given = source[name];
    if (given === undefined && index > 1) {
      continue;
    }
    const read = string(given, `a rate's ${name}`);
    if (index < 2 && read === '') {
      throw new RangeError(`A rate's ${name} is empty`);
    }
    if (TIMES.includes(name)) {
      // the two forms toJSON writes: a day, or an instant
      (read.includes('T') ? instant : day)(read, `a rate's ${name}`);
    }
    copy[name] = read;
  }
  const rate = rateRatio(copy['rate'], 'a rate');
  const { quote, derivedFrom } = source;
  if (quote !== undefined) {
    copy['quote'] = quoteCopy(quote, rate);
  }
  if (derivedFrom !== undefined) {
    const inputs = list(derivedFrom, 'derivedFrom');
    if (inputs.length > 0) {
      // a list that holds itself would not end
      if (depth === DEPTH) {
        throw new RangeError(`More than ${DEPTH} levels of derivedFrom`);
      }
      copy['derivedFrom'] = Object.freeze(inputs.map((input) => rateCopy(input, depth + 1)));
    }
  }
  return Object.freeze(copy) as unknown as RateJSON;
}

/** The fields of a transaction without its legs and notes, checked. */
function header(source: Values): Omit<Transaction, 'legs' | 'residuals' | 'rates'> {
  const { id, effective, recorded, key, follows, description, metadata } = source;
  const result: {
    -readonly [K in keyof Omit<Transaction, 'legs' | 'residuals' | 'rates'>]: Transaction[K];
  } = { id: string(id, 'id'), effective: day(effective, 'effective') };
  if (result.id === '') {
    throw new RangeError('id is empty');
  }
  if (recorded !== undefined) {
    result.recorded = instant(recorded, 'recorded');
  }
  if (key !== undefined) {
    result.key = string(key, 'key');
    if (result.key === '') {
      throw new RangeError('key is empty');
    }
  }
  if (follows !== undefined) {
    result.follows = followsCopy(follows);
  }
  if (description !== undefined && string(description, 'description') !== '') {
    result.description = description as string;
  }
  if (metadata !== undefined) {
    const copy = metadataCopy(metadata);
    if (copy !== undefined) {
      result.metadata = copy;
    }
  }
  return result;
}

/**
 * The rules of a transaction, applied to a transaction-like value from anywhere. It returns a frozen
 * copy that shares nothing with `value`, each field of which was read once.
 */
function check(value: unknown): Transaction {
  const source = fields(value, 'the transaction', TRANSACTION);
  const head = header(source);
  const { legs, residuals, rates } = source;
  const lines = list(legs, 'legs').map((item) => {
    const { account, amount } = fields(item, 'a leg', LEG);
    return leg(account, amount);
  });
  const notes = residuals === undefined ? [] : list(residuals, 'residuals').map(noteCopy);
  const used = rates === undefined ? [] : list(rates, 'rates').map((item) => rateCopy(item, 0));
  if (used.length > 0 && head.follows?.kind === 'reverses') {
    throw new RangeError('A reversal has no rates');
  }
  if (lines.length === 0 && notes.length === 0) {
    throw new RangeError('A transaction needs a leg or a residual');
  }
  checkBalance(lines);
  return Object.freeze({
    ...head,
    legs: Object.freeze(lines),
    ...(notes.length === 0 ? {} : { residuals: Object.freeze(notes) }),
    ...(used.length === 0 ? {} : { rates: Object.freeze(used) }),
  });
}

/** A leg that debits `account` by a positive `amount`. */
export function debit(account: string, amount: Money): Leg {
  const checked = leg(account, amount);
  if (toScaledUnits(checked.amount) < 0n) {
    throw new RangeError('A debit needs a positive amount');
  }
  return checked;
}

/** A leg that credits `account` by a positive `amount`: the leg's amount is its negation. */
export function credit(account: string, amount: Money): Leg {
  const { account: name, amount: positive } = debit(account, amount);
  return leg(name, fromMinor(-positive.minor, positive.currency, positive.scale));
}

/**
 * A transaction of `legs`, or an error: `UnbalancedTransactionError` unless each currency sums to
 * zero. The result is a copy, frozen at every depth.
 */
export function transaction(legs: readonly Leg[], about: TransactionFields): Transaction {
  const { id, effective, recorded, key, follows, description, metadata, residuals, rates } = fields(
    about,
    'the fields',
    FIELDS,
  );
  const given = { id, effective, recorded, key, follows, description, metadata };
  return check({ ...given, residuals, rates, legs });
}

/**
 * The transaction that undoes `entry`: its legs and residuals negated, in order, with `follows`
 * naming its id.
 * Nothing else is taken from it. A journal refuses one whose `effective` is before `entry`'s when
 * it is posted, not here.
 */
export function reversal(
  entry: Transaction,
  about: Omit<TransactionFields, 'follows' | 'residuals' | 'rates'>,
): Transaction {
  const target = check(entry);
  const { id, effective, recorded, key, description, metadata } = fields(
    about,
    'the fields',
    REVERSAL,
  );
  return check({
    id,
    effective,
    recorded,
    key,
    follows: { kind: 'reverses', id: target.id },
    description,
    metadata,
    legs: target.legs.map(({ account, amount }) => ({ account, amount: negate(amount) })),
    residuals: target.residuals?.map(({ account, on, amount }) => ({
      account,
      on,
      amount: amount.negate(),
    })),
  });
}

/**
 * Posts the whole minor units of the amount `carried` for `on` and `account`, toward zero: legs of
 * that on `on` and of its negation on `account`, and a note that takes it off what is carried.
 * Post `transaction` with `expect`, so that it is stored only if `carried` is still what is stored.
 * `undefined` if less than one minor unit is carried: there is nothing to post.
 */
export function settle(
  about: SettlementFields,
): { readonly transaction: Transaction; readonly expect: Expectations } | undefined {
  const source = fields(about, 'the fields', SETTLEMENT);
  const { carried, on, account } = source;
  const expected = Object.freeze({
    account: accountName(account),
    on: accountName(on),
    amount: exactCopy(carried),
  });
  twoAccounts(expected);
  const head = header(source);
  const whole = expected.amount.round('trunc');
  if (whole.minor === 0) {
    return undefined;
  }
  return Object.freeze({
    transaction: check({
      ...head,
      legs: [
        { account: expected.on, amount: whole },
        { account: expected.account, amount: negate(whole) },
      ],
      residuals: [{ account: expected.account, on: expected.on, amount: exact(negate(whole)) }],
    }),
    expect: Object.freeze({ carried: Object.freeze([expected]) }),
  });
}

/**
 * Converts `amount` at `rate`, rounding once: it leaves `from` and passes through `trading`, which
 * receives it and gives the value, in `rate.to`, to `to`. What rounding left out is noted on
 * `trading` with `account`, and `rates` keeps the rate. A negative `amount` mirrors all of it. The
 * rate's dates aren't compared with `effective`.
 */
export function exchange(about: ExchangeFields): Transaction {
  const source = fields(about, 'the fields', EXCHANGE);
  const { from, to, trading, account, amount, rate, rounding } = source;
  const [giver, taker, hub, noteTo] = [from, to, trading, account].map(accountName) as [
    string,
    string,
    string,
    string,
  ];
  if ([giver, taker, noteTo].includes(hub)) {
    throw new RangeError(`The trading account ${hub} is used twice`);
  }
  const given = amountCopy(amount);
  if (given.minor === 0) {
    throw new RangeError('The amount is zero');
  }
  // the rate is what its toJSON() writes, once: what is converted is what is kept
  const write = object(rate, 'rate')['toJSON'];
  if (typeof write !== 'function') {
    throw new TypeError('rate must be a Rate');
  }
  const used = rateCopy(write.call(rate), 0);
  if (used.from === used.to) {
    throw new RangeError(`A rate from ${used.from} to itself`);
  }
  if (rounding !== undefined && typeof rounding !== 'string' && typeof rounding !== 'function') {
    throw new TypeError('rounding must be a mode or a policy');
  }
  const at = { from: used.from, to: used.to, ratio: ratio(used.rate) } as Rate;
  const { value, residual } = exact(given)
    .convert(at)
    .roundWithResidual(rounding as Parameters<ExactMoney['roundWithResidual']>[0]);
  const legs = [
    { account: giver, amount: negate(given) },
    { account: hub, amount: given },
  ];
  if (value.minor !== 0) {
    legs.push({ account: hub, amount: negate(value) }, { account: taker, amount: value });
  }
  return check({
    ...header(source),
    legs,
    // exact - posted on trading, whose leg is the value negated
    residuals: residual.isZero() ? [] : [{ account: noteTo, on: hub, amount: residual.negate() }],
    rates: [used],
  });
}

/** The JSON form of a transaction, which is checked first. */
export function transactionToJSON(entry: Transaction): TransactionJSON {
  const { legs, residuals, rates, follows, metadata, ...rest } = check(entry);
  return {
    version: 1,
    ...rest,
    ...(follows === undefined ? {} : { follows: { ...follows } }),
    ...(metadata === undefined ? {} : { metadata: { ...metadata } }),
    legs: legs.map(({ account, amount }) => ({ account, amount: amount.toJSON() })),
    ...(residuals === undefined
      ? {}
      : {
          residuals: residuals.map(({ account, on, amount }) => ({
            account,
            on,
            amount: { amount: `${amount.num}/${amount.den}`, currency: amount.currency },
          })),
        }),
    // the checked ones are frozen
    ...(rates === undefined ? {} : { rates: JSON.parse(JSON.stringify(rates)) as RateJSON[] }),
  };
}

/** A leg's amount from JSON, at the currency's exponent or the decimals written, if more. */
function readAmount(value: unknown): Money {
  const { amount, currency } = fields(value, 'an amount', JSON_AMOUNT);
  const text = string(amount, 'amount.amount');
  const code = string(currency, 'amount.currency');
  const exponent = currencyExponent(code);
  return money(text, code, { scale: Math.max(exponent, parseDecimal(text).scale) });
}

/** A residual's amount from JSON: a fraction of major units, in lowest terms or not. */
function readExact(value: unknown): ExactMoney {
  const { amount, currency } = fields(value, 'an amount', JSON_AMOUNT);
  const text = string(amount, 'amount.amount');
  const code = string(currency, 'amount.currency');
  if (!EXACT.test(text)) {
    throw new RangeError(`An exact amount is 'numerator/denominator', not ${JSON.stringify(text)}`);
  }
  const [num, den] = text.split('/') as [string, string];
  // a zero denominator throws here, an unknown currency when the note is checked
  return new ExactMoney(code, BigInt(num), BigInt(den));
}

/** Reads `transactionToJSON`'s form, as an object or a string, and applies every rule again. */
export function transactionFromJSON(json: unknown): Transaction {
  const parsed: unknown = typeof json === 'string' ? JSON.parse(json) : json;
  // the version first: another one may have fields this one doesn't know
  const { version } = object(parsed, 'the JSON');
  if (typeof version !== 'number') {
    throw new TypeError('version must be a number');
  }
  if (version !== 1) {
    throw new RangeError(`Unknown version ${version} of a transaction's JSON`);
  }
  const { id, effective, recorded, key, follows, description, metadata, legs, residuals, rates } =
    fields(parsed, 'the JSON', JSON_TRANSACTION);
  return check({
    rates,
    id,
    effective,
    recorded,
    key,
    follows,
    description,
    metadata,
    legs: list(legs, 'legs').map((item) => {
      const { account, amount } = fields(item, 'a leg', LEG);
      return { account, amount: readAmount(amount) };
    }),
    residuals:
      residuals === undefined
        ? undefined
        : list(residuals, 'residuals').map((item) => {
            const { account, on, amount } = fields(item, 'a residual', NOTE);
            return { account, on, amount: readExact(amount) };
          }),
  });
}

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

/** Balances as the books stood: each bound given includes the transactions on or before it. */
interface Bounds {
  /** 'YYYY-MM-DD', compared with each transaction's `effective`. */
  readonly effective?: string;
  /** 'YYYY-MM-DDTHH:mm:ss.sssZ', compared with each transaction's `recorded`. */
  readonly recorded?: string;
}

export interface TrialBalance {
  /** One row per account that has legs and per currency, by account and then currency. */
  readonly rows: readonly {
    readonly account: string;
    readonly currency: string;
    readonly debit: Money;
    readonly credit: Money;
  }[];
  /** Per currency; debit and credit are equal. */
  readonly totals: readonly {
    readonly currency: string;
    readonly debit: Money;
    readonly credit: Money;
  }[];
}

/** Stored transactions and the reports derived from them, in memory. */
export interface Journal {
  /**
   * Stores a copy of `entry`, or returns the stored transaction with its key and content, with
   * `duplicate: true`. It decides as `checkCommit` does. A refusal stores nothing.
   */
  post(entry: Transaction, expect?: Expectations): { transaction: Transaction; duplicate: boolean };
  /**
   * The exact sum of the residuals stored for `on`, `account` and `currency`, those accounts alone
   * and not the ones under them.
   */
  carried(on: string, account: string, currency: string): ExactMoney;
  /** By effective key: `key`, or the id of a transaction without one. */
  get(key: string): Transaction | undefined;
  byId(id: string): Transaction | undefined;
  /** In the order stored. */
  transactions(): readonly Transaction[];
  lastRecorded(): string | undefined;
  /** In the normal sign of `account`, with everything under it. */
  balance(account: string, at?: Bounds): MoneyBag;
  trialBalance(at?: Bounds): TrialBalance;
}

/**
 * What a database implements to hold a ledger. `commit` loads what `checkCommit` needs, checks and
 * writes in one atomic step. It resolves to the stored transaction: for a duplicate, the one that
 * was there.
 */
export interface LedgerStore {
  commit(
    entry: Transaction,
    expect?: Expectations,
  ): Promise<{ transaction: Transaction; duplicate: boolean }>;
}

/** Thrown when a journal or `checkCommit` refuses a transaction because of what is stored. */
export class LedgerConflictError extends Error {
  override name = 'LedgerConflictError';
  readonly reason: 'id' | 'key' | 'recorded' | 'account' | 'follows' | 'carried';
  constructor(
    reason: 'id' | 'key' | 'recorded' | 'account' | 'follows' | 'carried',
    message: string,
  ) {
    super(message);
    this.reason = reason;
  }
}

const DEFAULT_CHART: readonly (readonly [string, AccountType])[] = [
  ['assets', 'asset'],
  ['liabilities', 'liability'],
  ['equity', 'equity'],
  ['income', 'income'],
  ['expenses', 'expense'],
];
const ACCOUNT_TYPES: readonly string[] = DEFAULT_CHART.map(([, type]) => type);

/**
 * The chart as a tree of segments, so that looking an account up takes time in proportion to its
 * name: cutting and hashing each of its prefixes would be quadratic in the segments.
 */
interface ChartNode {
  type?: AccountType;
  readonly under: Map<string, ChartNode>;
}

/** Sets the type of the prefix `name`. */
function setType(root: ChartNode, name: string, type: AccountType): void {
  let node = root;
  for (const segment of name.split(':')) {
    let next = node.under.get(segment);
    if (next === undefined) {
      next = { under: new Map() };
      node.under.set(segment, next);
    }
    node = next;
  }
  node.type = type;
}

/** The types by prefix: the default ones, with the caller's added or in their place. */
function chartTypes(chart: unknown): ChartNode {
  const root: ChartNode = { under: new Map() };
  for (const [name, type] of DEFAULT_CHART) {
    setType(root, name, type);
  }
  if (chart === undefined) {
    return root;
  }
  const source = plain(chart, 'chart');
  for (const name of Object.keys(source)) {
    const entry = source[name];
    if (entry === undefined) {
      continue;
    }
    accountName(name);
    const what = `chart entry ${JSON.stringify(name)}`;
    const { type } = fields(entry, what, ['type']);
    const given = string(type, `the type of ${what}`);
    if (!ACCOUNT_TYPES.includes(given)) {
      throw new RangeError(`Unknown account type ${JSON.stringify(given)} of ${what}`);
    }
    setType(root, name, given as AccountType);
  }
  return root;
}

/** The type of the longest prefix of whole segments that has one. */
function typeOf(chart: ChartNode, account: string): AccountType | undefined {
  let node = chart;
  let type: AccountType | undefined;
  for (const segment of account.split(':')) {
    const next = node.under.get(segment);
    if (next === undefined) {
      break;
    }
    node = next;
    type = node.type ?? type;
  }
  return type;
}

/** The key a transaction is stored under. */
function keyOf({ key, id }: Transaction): string {
  return key ?? id;
}

/** Whether two checked transactions agree in all but id, `key` and `recorded`. */
function sameContent(stored: Transaction, given: Transaction): boolean {
  const before = stored.metadata ?? {};
  const after = given.metadata ?? {};
  const names = Object.keys(before);
  return (
    stored.effective === given.effective &&
    stored.follows?.id === given.follows?.id &&
    stored.description === given.description &&
    names.length === Object.keys(after).length &&
    names.every((name) => Object.hasOwn(after, name) && after[name] === before[name]) &&
    stored.legs.length === given.legs.length &&
    stored.legs.every((line, index) => {
      const other = given.legs[index]!;
      return line.account === other.account && equals(line.amount, other.amount);
    }) &&
    sameNotes(stored.residuals, given.residuals, (amount) => amount) &&
    // both are copies of rateCopy, with their fields in one order: as text, trails and all
    JSON.stringify(stored.rates) === JSON.stringify(given.rates)
  );
}

/** Whether `given` holds the notes of `stored`, in order, with `amount` of each amount. */
function sameNotes(
  stored: readonly Residual[] = [],
  given: readonly Residual[] = [],
  amount: (of: ExactMoney) => ExactMoney,
): boolean {
  return (
    stored.length === given.length &&
    stored.every((note, index) => {
      const other = given[index]!;
      return (
        note.on === other.on &&
        note.account === other.account &&
        amount(note.amount).equals(other.amount)
      );
    })
  );
}

/** What is stored that bears on a commit. */
interface Found {
  /** The one with the effective key asked for. */
  readonly byKey?: Transaction | undefined;
  /** The one with the id asked for. */
  readonly byId?: Transaction | undefined;
  /** The one whose id `follows` names. */
  readonly target?: Transaction | undefined;
  /** One that already follows the target. */
  readonly targetFollowedBy?: Transaction | undefined;
  readonly lastRecorded?: string | undefined;
}

/** Throws unless `given`, which `follows` something, reverses what was found for it. */
function checkFollows(given: Transaction, { target, targetFollowedBy }: Found): void {
  const named = JSON.stringify(given.follows!.id);
  let why: string | undefined;
  if (target === undefined) {
    why = `No transaction ${named} is stored`;
  } else if (targetFollowedBy !== undefined) {
    why = `Transaction ${named} is already reversed`;
  } else if (given.effective < target.effective) {
    why = `A reversal of ${named} can't be effective before ${target.effective}`;
  } else if (
    given.legs.length !== target.legs.length ||
    !given.legs.every((line, index) => {
      const other = target.legs[index]!;
      return line.account === other.account && equals(line.amount, negate(other.amount));
    })
  ) {
    why = `The legs are not those of ${named} reversed`;
  } else if (!sameNotes(target.residuals, given.residuals, (amount) => amount.negate())) {
    why = `The residuals are not those of ${named} reversed`;
  }
  if (why !== undefined) {
    throw new LedgerConflictError('follows', why);
  }
}

/**
 * What a commit of the checked `given` does: the rules `journal()` and `checkCommit` share.
 * `carried` says what is stored for the pair and currency of an expectation.
 */
function decide(
  chart: ChartNode,
  given: Transaction,
  found: Found,
  expected: readonly Carried[],
  carried: (of: Carried) => ExactMoney,
): 'write' | 'duplicate' {
  const { byKey, byId, lastRecorded } = found;
  // idempotency first, so that a retry is never refused for what its first attempt did
  if (byId !== undefined && keyOf(byId) !== keyOf(given)) {
    const id = JSON.stringify(given.id);
    throw new LedgerConflictError('id', `The transaction ${id} is stored with another key`);
  }
  if (byKey !== undefined) {
    if (!sameContent(byKey, given)) {
      const key = JSON.stringify(keyOf(given));
      throw new LedgerConflictError('key', `Another transaction has the key ${key}`);
    }
    return 'duplicate';
  }
  const { recorded } = given;
  if (recorded === undefined) {
    throw new RangeError('A commit needs recorded');
  }
  // both are toISOString's form, which sorts as time does
  if (lastRecorded !== undefined && recorded < lastRecorded) {
    throw new LedgerConflictError('recorded', `recorded ${recorded} is before ${lastRecorded}`);
  }
  const accounts = given.legs.map((line) => line.account);
  for (const { on, account } of [...(given.residuals ?? []), ...expected]) {
    accounts.push(on, account);
  }
  for (const account of accounts) {
    if (typeOf(chart, account) === undefined) {
      throw new LedgerConflictError('account', `No prefix of the chart types ${account}`);
    }
  }
  if (given.follows !== undefined) {
    checkFollows(given, found);
  }
  for (const one of expected) {
    const stored = carried(one);
    if (!stored.equals(one.amount)) {
      throw new LedgerConflictError(
        'carried',
        `Carried on ${one.on} is ${stored}, not ${one.amount}`,
      );
    }
  }
  return 'write';
}

/**
 * A store's answer for `given`, checked: a RangeError if a transaction in it is not the one asked
 * for, or if it contradicts itself, so that a wrong query is not taken for "not found". Each value
 * is read once.
 */
function foundCopy(
  given: Transaction,
  value: unknown,
  expected: readonly Carried[],
): Found & { readonly carried: ReadonlyMap<string, ExactMoney> } {
  const { byKey, byId, target, targetFollowedBy, lastRecorded, carried, supports } = fields(
    value,
    'found',
    ['byKey', 'byId', 'target', 'targetFollowedBy', 'lastRecorded', 'carried', 'supports'],
  );
  const features =
    supports === undefined
      ? []
      : list(supports, 'found.supports').map((name) => string(name, 'a feature'));
  for (const name of features) {
    // a misspelt one would otherwise look like a feature the store lacks
    if (!(FEATURES as readonly string[]).includes(name)) {
      throw new RangeError(`Unknown feature ${JSON.stringify(name)} in found.supports`);
    }
  }
  const read = (entry: unknown) => (entry === undefined ? undefined : check(entry));
  const found = {
    byKey: read(byKey),
    byId: read(byId),
    target: read(target),
    targetFollowedBy: read(targetFollowedBy),
    lastRecorded:
      lastRecorded === undefined ? undefined : instant(lastRecorded, 'found.lastRecorded'),
    carried: new Map(
      (carried === undefined ? [] : carriedCopy(carried, 'found.carried')).map((one) => [
        pairKey(one),
        one.amount,
      ]),
    ),
  };
  const held = [found.byKey, found.byId, found.target, found.targetFollowedBy].filter(
    (entry) => entry !== undefined,
  );
  // a store that does not list a feature would drop what it names, or check no expectation
  for (const feature of FEATURES) {
    if (
      !features.includes(feature) &&
      ((feature === 'residuals' && expected.length > 0) ||
        [given, ...held].some((entry) => entry[feature] !== undefined))
    ) {
      throw new RangeError(
        `The store does not support '${feature}': list it in found.supports once it does`,
      );
    }
  }
  const refuse = (what: string): never => {
    throw new RangeError(`found ${what}`);
  };
  const named = given.follows?.id;
  if (found.byKey !== undefined && keyOf(found.byKey) !== keyOf(given)) {
    refuse('has a byKey with another key');
  }
  if (found.byId !== undefined && found.byId.id !== given.id) {
    refuse('has a byId with another id');
  }
  if (found.target !== undefined && found.target.id !== named) {
    refuse('has a target that follows does not name');
  }
  if (
    found.targetFollowedBy !== undefined &&
    (found.target === undefined || found.targetFollowedBy.follows?.id !== named)
  ) {
    refuse('has a targetFollowedBy without the target it follows');
  }
  if (
    found.carried.size !== expected.length ||
    !expected.every((one) => found.carried.has(pairKey(one)))
  ) {
    refuse('does not have in carried exactly the pairs and currencies expected');
  }
  for (const [index, one] of held.entries()) {
    const { recorded } = one;
    if (
      recorded === undefined ||
      found.lastRecorded === undefined ||
      recorded > found.lastRecorded
    ) {
      refuse('has a transaction that lastRecorded does not cover');
    }
    // one stored transaction has an id, and one a key
    for (const other of held.slice(index + 1)) {
      if (
        (one.id === other.id || keyOf(one) === keyOf(other)) &&
        (one.id !== other.id ||
          keyOf(one) !== keyOf(other) ||
          recorded !== other.recorded ||
          !sameContent(one, other))
      ) {
        refuse('has two different transactions with one id or key');
      }
    }
    if (one.id === given.id && found.byId === undefined) {
      refuse('lacks byId though it holds that id');
    }
    if (keyOf(one) === keyOf(given) && found.byKey === undefined) {
      refuse('lacks byKey though it holds that key');
    }
  }
  return found;
}

/**
 * What a store does with `entry`, given what it `found`: 'write' it, or take it for the
 * 'duplicate' of `found.byKey`, which is then the transaction to return. It throws
 * `LedgerConflictError` for what `journal()` refuses, and applies every rule of a transaction to
 * `entry` and to each one found. Without a `chart`, the five default prefixes type accounts.
 *
 * A store that keeps residuals says so with `supports: ['residuals']`, loads into `carried` what is
 * stored for each pair and currency of `expect`, and passes `expect` on. One that keeps the rates
 * lists 'rates'.
 */
export function checkCommit(
  entry: Transaction,
  found: {
    readonly byKey?: Transaction | undefined;
    readonly byId?: Transaction | undefined;
    readonly target?: Transaction | undefined;
    readonly targetFollowedBy?: Transaction | undefined;
    readonly lastRecorded?: string | undefined;
    readonly carried?: readonly Carried[] | undefined;
    readonly supports?: readonly ('residuals' | 'rates')[] | undefined;
  },
  chart?: Readonly<Record<string, { readonly type: AccountType }>>,
  expect?: Expectations,
): 'write' | 'duplicate' {
  const types = chartTypes(chart);
  const given = check(entry);
  const expected = expectedCarried(expect);
  const held = foundCopy(given, found, expected);
  return decide(types, given, held, expected, (one) => held.carried.get(pairKey(one))!);
}

/**
 * Sums by pair and currency, then by denominator. One running fraction would grow with every note
 * of another denominator, and each addition with it.
 */
type Sums = Map<string, Map<bigint, bigint>>;

function addNote(sums: Sums, note: Residual): void {
  const key = pairKey(note);
  let terms = sums.get(key);
  if (terms === undefined) {
    terms = new Map();
    sums.set(key, terms);
  }
  const { num, den } = note.amount;
  const sum = (terms.get(den) ?? 0n) + num;
  if (sum === 0n) {
    terms.delete(den);
  } else {
    terms.set(den, sum);
  }
}

/** The sum of what is stored, added in pairs, so that the long fractions are added last. */
function carriedSum(sums: Sums, one: Carried): ExactMoney {
  const { currency } = one.amount;
  let terms = Array.from(
    sums.get(pairKey(one)) ?? [],
    ([den, num]) => new ExactMoney(currency, num, den),
  );
  while (terms.length > 1) {
    terms = Array.from({ length: Math.ceil(terms.length / 2) }, (_, index) => {
      const next = terms[2 * index + 1];
      return next === undefined ? terms[2 * index]! : terms[2 * index]!.add(next);
    });
  }
  return terms[0] ?? new ExactMoney(currency, 0, 1);
}

/**
 * A journal of `history`, stored as `post` stores it, typed by `chart` over the default prefixes
 * assets, liabilities, equity, income and expenses.
 */
export function journal(options?: {
  readonly chart?: Readonly<Record<string, { readonly type: AccountType }>>;
  readonly history?: readonly Transaction[];
}): Journal {
  const { chart, history } =
    options === undefined ? {} : fields(options, 'the options', ['chart', 'history']);
  const types = chartTypes(chart);
  const stored: Transaction[] = [];
  const ids = new Map<string, Transaction>();
  const keys = new Map<string, Transaction>();
  // by the id followed, so that posting a reversal does not search the history
  const followers = new Map<string, Transaction>();
  const carriedSums: Sums = new Map();

  function post(
    entry: Transaction,
    expect?: Expectations,
  ): { transaction: Transaction; duplicate: boolean } {
    const given = check(entry);
    const expected = expectedCarried(expect);
    const named = given.follows?.id;
    const byKey = keys.get(keyOf(given));
    const found: Found = {
      byKey,
      byId: ids.get(given.id),
      target: named === undefined ? undefined : ids.get(named),
      targetFollowedBy: named === undefined ? undefined : followers.get(named),
      lastRecorded: stored.at(-1)?.recorded,
    };
    if (
      decide(types, given, found, expected, (one) => carriedSum(carriedSums, one)) === 'duplicate'
    ) {
      return { transaction: byKey!, duplicate: true };
    }
    stored.push(given);
    ids.set(given.id, given);
    keys.set(keyOf(given), given);
    if (named !== undefined) {
      followers.set(named, given);
    }
    for (const note of given.residuals ?? []) {
      addNote(carriedSums, note);
    }
    return { transaction: given, duplicate: false };
  }

  /** The legs of the transactions within the bounds, in the order stored. */
  function legsAt(at: unknown): Leg[] {
    const { effective, recorded } =
      at === undefined ? {} : fields(at, 'at', ['effective', 'recorded']);
    const upTo = effective === undefined ? undefined : day(effective, 'at.effective');
    const known = recorded === undefined ? undefined : instant(recorded, 'at.recorded');
    const legs: Leg[] = [];
    for (const entry of stored) {
      if (
        (upTo === undefined || entry.effective <= upTo) &&
        (known === undefined || entry.recorded! <= known)
      ) {
        for (const line of entry.legs) {
          legs.push(line);
        }
      }
    }
    return legs;
  }

  function balance(account: string, at?: Bounds): MoneyBag {
    const type = typeOf(types, accountName(account));
    if (type === undefined) {
      throw new RangeError(`No prefix of the chart types ${account}`);
    }
    const under = `${account}:`;
    const sums = sumByCurrency(
      legsAt(at)
        .filter((line) => line.account === account || line.account.startsWith(under))
        .map((line) => line.amount),
    );
    if (type !== 'asset' && type !== 'expense') {
      for (const [currency, sum] of sums) {
        sums.set(currency, negate(sum));
      }
    }
    return new MoneyBag(sums);
  }

  function carried(on: string, account: string, currency: string): ExactMoney {
    for (const name of [on, account]) {
      if (typeOf(types, accountName(name)) === undefined) {
        throw new RangeError(`No prefix of the chart types ${name}`);
      }
    }
    const code = string(currency, 'currency');
    currencyExponent(code);
    return carriedSum(carriedSums, { account, on, amount: new ExactMoney(code, 0, 1) });
  }

  function trialBalance(at?: Bounds): TrialBalance {
    const accounts = new Map<string, Money[]>();
    for (const { account, amount } of legsAt(at)) {
      const amounts = accounts.get(account);
      if (amounts === undefined) {
        accounts.set(account, [amount]);
      } else {
        amounts.push(amount);
      }
    }
    const rows: TrialBalance['rows'][number][] = [];
    const totals = new Map<string, TrialBalance['totals'][number]>();
    // sort() and < compare UTF-16 code units, whatever the locale
    for (const account of [...accounts.keys()].sort()) {
      const sums = sumByCurrency(accounts.get(account)!);
      for (const currency of [...sums.keys()].sort()) {
        const net = sums.get(currency)!;
        const zero = fromMinor(0, net.currency, net.scale);
        const dr = net.minor > 0 ? net : zero;
        const cr = net.minor < 0 ? negate(net) : zero;
        rows.push({ account, currency, debit: dr, credit: cr });
        const total = totals.get(currency);
        totals.set(currency, {
          currency,
          debit: total === undefined ? dr : add(total.debit, dr),
          credit: total === undefined ? cr : add(total.credit, cr),
        });
      }
    }
    return {
      rows,
      totals: [...totals.keys()].sort().map((currency) => totals.get(currency)!),
    };
  }

  const made: Journal = {
    post,
    get: (key) => keys.get(string(key, 'key')),
    byId: (id) => ids.get(string(id, 'id')),
    transactions: () => Object.freeze([...stored]),
    lastRecorded: () => stored.at(-1)?.recorded,
    balance,
    trialBalance,
    carried,
  };
  if (history !== undefined) {
    if (!Array.isArray(history)) {
      throw new TypeError('history must be an array');
    }
    // as list() reads legs: the length and each index once, not the iterator
    const entries = Array.from(
      { length: history.length },
      (_, index) => (history as Transaction[])[index]!,
    );
    // no expectations: they held, or did not, when each was first stored
    for (const entry of entries) {
      post(entry);
    }
  }
  return made;
}
