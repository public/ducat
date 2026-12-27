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
import type { RoundingMode } from './rounding.js';

/** One line of a transaction. A positive amount is a debit, a negative one a credit. */
export interface Leg {
  readonly account: string;
  readonly amount: Money;
  /**
   * What `amount` is carried at in the books' currency: the caller's figure, of the sign of
   * `amount` or zero. A leg in that currency has none.
   */
  readonly book?: Money;
  /**
   * The currency whose carrying this leg changes, without moving any of it: `amount`, in the books'
   * currency, is added to the book of the account's balance in that currency. Never with `book`,
   * `output` or `spends`, nor in a hold.
   */
  readonly revalues?: string;
  /** This leg makes an output, which can be spent once, as a whole. Never with `spends`. */
  readonly output?: { readonly metadata?: Readonly<Record<string, string>> };
  /** This leg spends the output `id`: it is its negation, with its account and metadata. */
  readonly spends?: { readonly id: string; readonly metadata?: Readonly<Record<string, string>> };
}

/** What an output leg made: what a later transaction spends. */
export interface Output {
  /** `${transaction.id}:${the leg's index}`. */
  readonly id: string;
  readonly account: string;
  readonly amount: Money;
  /** That of the leg that made it, which a spend negates and takes whole. */
  readonly book?: Money;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Of the transaction that made it. */
  readonly effective: string;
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
  'follows' | 'pending' | 'residuals' | 'rates'
> {
  readonly on: string;
  readonly account: string;
  /** What is carried for them, as `journal.carried` or a store gives it. */
  readonly carried: ExactMoney;
}

/** The fields of an exchange: those of its transaction, and what is converted. */
export interface ExchangeFields extends Omit<
  TransactionFields,
  'follows' | 'pending' | 'residuals' | 'rates'
> {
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
  /**
   * What this transaction does to a stored one, named by its id: reverses it (`reversal` writes
   * that), or captures, voids or expires a hold.
   */
  readonly follows?: {
    readonly kind: 'reverses' | 'captures' | 'voids' | 'expires';
    readonly id: string;
  };
  /**
   * Marks a hold, which is stored and not posted: it keeps what its legs lower from being available
   * until a capture, void or expiry of it is stored. It keeps reserving after it `expires`, until
   * the caller posts one: ducat reads no clock.
   */
  readonly pending?: { readonly expires?: string };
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
  readonly legs: readonly (Pick<Leg, 'account' | 'revalues' | 'output' | 'spends'> & {
    readonly amount: MoneyJSON;
    readonly book?: MoneyJSON;
  })[];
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
export const REVERSAL = ['id', 'effective', 'recorded', 'key', 'description', 'metadata'];
const SETTLEMENT = [...REVERSAL, 'carried', 'on', 'account'];
const EXCHANGE = [...REVERSAL, 'from', 'to', 'trading', 'account', 'amount', 'rate', 'rounding'];
export const FIELDS = [...REVERSAL, 'follows', 'pending', 'residuals', 'rates'];
const TRANSACTION = [...FIELDS, 'legs'];
const LEG = ['account', 'amount', 'book', 'revalues', 'output', 'spends'];
const AVAILABLE = ['account', 'amount'];
const OUTPUT = ['id', 'account', 'amount', 'book', 'metadata', 'effective'];
const STANDING = ['output', 'spentBy', 'lockedBy'];
const NOTE = ['account', 'on', 'amount'];
// what a store can list in found.supports
const FEATURES = [
  'residuals',
  'rates',
  'pending',
  'floors',
  'outputs',
  'book',
  'revalues',
] as const;
// what `follows` can do, each with what a message calls it
const KINDS = {
  reverses: 'a reversal',
  captures: 'a capture',
  voids: 'a void',
  expires: 'an expiry',
};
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
export function fields(value: unknown, what: string, known: readonly string[]): Values {
  const source = object(value, what);
  for (const name in source) {
    if (!known.includes(name) && !fromObjectPrototype(source, name) && source[name] !== undefined) {
      throw new TypeError(`Unknown field "${name}" of ${what}`);
    }
  }
  return source;
}

export function string(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${what} must be a string`);
  }
  return value;
}

/**
 * A copy of an array, the length and each index read once, so that what is checked is what is kept:
 * an array's iterator, which a subclass or a Proxy can change, is not asked. A hole is `undefined`.
 */
export function list(value: unknown, what: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${what} must be an array`);
  }
  return Array.from({ length: value.length }, (_, index) => (value as unknown[])[index]);
}

/** A currency code that is defined. */
function currencyName(value: unknown, what: string): string {
  const code = string(value, what);
  currencyExponent(code);
  return code;
}

/** Refuses a leg of `account` for what `why` says. */
function badLeg(account: string, why: string): never {
  throw new RangeError(`A leg of ${account} ${why}`);
}

export function accountName(value: unknown): string {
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
export function amountCopy(value: unknown, what = 'amount'): Money {
  if (!isMoney(value)) {
    throw new TypeError(`${what} must be Money (from this copy of ducat)`);
  }
  return Object.freeze(fromMinor(value.minor, value.currency, value.scale));
}

/** A leg with a good account, a non-zero amount and, if `book` is given, a book that fits it. */
export function leg(account: unknown, amount: unknown, book?: unknown): Leg {
  const checked = { account: accountName(account), amount: amountCopy(amount) };
  // fromMinor keeps zero as the number 0
  if (checked.amount.minor === 0) {
    badLeg(checked.account, 'is zero');
  }
  if (book === undefined) {
    return Object.freeze(checked);
  }
  const carried = amountCopy(book, 'book');
  if (toScaledUnits(carried) * toScaledUnits(checked.amount) < 0n) {
    badLeg(checked.account, 'has a book of the other sign');
  }
  if (carried.currency === checked.amount.currency) {
    badLeg(checked.account, 'has a book in its own currency');
  }
  return Object.freeze({ ...checked, book: carried });
}

function nonEmpty(value: unknown, what: string): string {
  const text = string(value, what);
  if (text === '') {
    throw new RangeError(`${what} is empty`);
  }
  return text;
}

/** `metadata` as an object to spread: none and `{}` are the same, and are left out. */
function optionalMetadata(value: unknown): { metadata?: Readonly<Record<string, string>> } {
  const copy = value === undefined ? undefined : metadataCopy(value);
  return copy === undefined ? {} : { metadata: copy };
}

/** `line` with what it makes or spends, frozen copies: one of the two, or neither. */
export function marked(line: Leg, output: unknown, spends: unknown): Leg {
  const makes = output !== undefined;
  if (makes && spends !== undefined) {
    throw new RangeError(`A leg of ${line.account} is both an output and a spend`);
  }
  if (!makes && spends === undefined) {
    return line;
  }
  const name = makes ? 'output' : 'spends';
  const known = makes ? ['metadata'] : ['id', 'metadata'];
  const { id, metadata } = fields(plain(makes ? output : spends, name), name, known);
  const mark = {
    ...(makes ? {} : { id: nonEmpty(id, 'spends.id') }),
    ...optionalMetadata(metadata),
  };
  return Object.freeze({ ...line, [name]: Object.freeze(mark) });
}

/** A frozen copy of an output as a caller or a store gives it, each value read once. */
export function outputCopy(value: unknown): Output {
  const { id, account, amount, book, metadata, effective } = fields(value, 'an output', OUTPUT);
  const line = leg(account, amount, book);
  return Object.freeze({
    id: nonEmpty(id, 'id'),
    ...line,
    ...optionalMetadata(metadata),
    effective: day(effective, 'effective'),
  });
}

/** The outputs a checked transaction makes; none for a hold, which makes them when captured. */
export function outputsMadeBy({ id, effective, pending, legs }: Transaction): Output[] {
  if (pending !== undefined) {
    return [];
  }
  return legs.flatMap(({ output, spends: _, ...line }, index) =>
    output === undefined
      ? []
      : [Object.freeze({ id: `${id}:${index}`, ...line, ...output, effective })],
  );
}

/** The ids that the legs spend. */
function spentIds(legs: readonly Leg[]): string[] {
  return legs.flatMap(({ spends }) => (spends ? [spends.id] : []));
}

/** Whether a leg makes or spends an output. */
function isMarked({ output, spends }: Leg): boolean {
  return Boolean(output ?? spends);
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
export function day(value: unknown, what: string): string {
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

export function metadataCopy(
  value: unknown,
  what = 'metadata',
): Readonly<Record<string, string>> | undefined {
  const source = plain(value, what);
  const entries: [string, string][] = [];
  for (const name of Object.keys(source)) {
    const text = source[name];
    if (text !== undefined) {
      entries.push([name, string(text, `${what} ${JSON.stringify(name)}`)]);
    }
  }
  // fromEntries defines properties, so a key such as __proto__ is an ordinary one
  return entries.length === 0 ? undefined : Object.freeze(Object.fromEntries(entries));
}

function followsCopy(value: unknown): NonNullable<Transaction['follows']> {
  const { kind, id } = fields(value, 'follows', ['kind', 'id']);
  const given = string(kind, 'follows.kind');
  const target = string(id, 'follows.id');
  if (!Object.hasOwn(KINDS, given)) {
    throw new RangeError(`Unknown follows.kind ${JSON.stringify(given)}`);
  }
  if (target === '') {
    throw new RangeError('follows.id is empty');
  }
  return Object.freeze({ kind: given as keyof typeof KINDS, id: target });
}

/** `line` with the currency it revalues, if `revalues` names one. */
function revaluing(line: Leg, revalues: unknown): Leg {
  if (revalues === undefined) {
    return line;
  }
  const code = currencyName(revalues, 'revalues');
  if (code === line.amount.currency) {
    badLeg(line.account, 'revalues the currency of its own amount');
  }
  if (line.book !== undefined || isMarked(line)) {
    badLeg(line.account, 'has revalues beside a book, an output or a spend');
  }
  return Object.freeze({ ...line, revalues: code });
}

/** Whether `entry` voids or expires a hold: it has nothing but its header. */
function releases({ follows }: Transaction): boolean {
  return follows?.kind === 'voids' || follows?.kind === 'expires';
}

function pendingCopy(value: unknown): NonNullable<Transaction['pending']> {
  // plain, or a Date or a Map would make a hold that never expires
  const { expires } = fields(plain(value, 'pending'), 'pending', ['expires']);
  return Object.freeze(
    expires === undefined ? {} : { expires: instant(expires, 'pending.expires') },
  );
}

/** A number of units at a scale: a sum of amounts of one currency. */
interface Sum {
  readonly units: bigint;
  readonly scale: number;
}

const NOTHING: Sum = { units: 0n, scale: 0 };

/** `units` at `scale`, at the larger one. */
function rescaled({ units, scale: from }: Sum, scale: number): bigint {
  return units * 10n ** BigInt(scale - from);
}

function plus(left: Sum, right: Sum): Sum {
  const scale = Math.max(left.scale, right.scale);
  return { units: rescaled(left, scale) + rescaled(right, scale), scale };
}

function less(left: Sum, right: Sum): boolean {
  const scale = Math.max(left.scale, right.scale);
  return rescaled(left, scale) < rescaled(right, scale);
}

/** An amount as a sum, times `sign`. */
function sumOf(amount: Money, sign = 1n): Sum {
  return { units: sign * toScaledUnits(amount), scale: amount.scale };
}

/** Throws unless every currency sums to zero, legs of different scales summed exactly. */
function checkBalance(legs: readonly Pick<Leg, 'amount'>[], what?: string): void {
  const sums = new Map<string, Sum>();
  for (const { amount } of legs) {
    sums.set(amount.currency, plus(sums.get(amount.currency) ?? NOTHING, sumOf(amount)));
  }
  const imbalances: Money[] = [];
  for (const [currency, { units, scale }] of sums) {
    if (units !== 0n) {
      imbalances.push(Object.freeze(fromMinor(units, currency, scale)));
    }
  }
  if (imbalances.length > 0) {
    const error = new UnbalancedTransactionError(imbalances);
    if (what !== undefined) {
      error.message = error.message.replace('Unbalanced transaction', what);
    }
    throw error;
  }
}

/**
 * Throws unless a transaction with books has them on every leg in another currency than theirs, all
 * in one, and they sum to zero. `leg()` has checked each book against its own amount. A leg with
 * `revalues` is in the books' currency.
 */
function checkBooks(legs: readonly Leg[]): void {
  const currency = bookCurrency(legs);
  if (currency === undefined) {
    return;
  }
  const books: Pick<Leg, 'amount'>[] = [];
  for (const { account, amount, book, revalues } of legs) {
    if (book === undefined) {
      if (amount.currency !== currency) {
        if (revalues !== undefined) {
          throw new RangeError(`Books are in ${currency} and ${amount.currency}`);
        }
        badLeg(account, 'has no book');
      }
    } else if (book.currency !== currency) {
      throw new RangeError(`Books are in ${currency} and ${book.currency}`);
    } else {
      books.push({ amount: book });
    }
  }
  checkBalance(books, 'Unbalanced book values');
}

/**
 * The books' currency, which a book or a leg with `revalues` names; all of a checked transaction
 * name one.
 */
function bookCurrency(legs: readonly Leg[]): string | undefined {
  const line = legs.find(({ book, revalues }) => book !== undefined || revalues !== undefined);
  return line && (line.book ?? line.amount).currency;
}

/** Whether two books are both left out, or equal in value and currency. */
function sameBook(left: Money | undefined, right: Money | undefined): boolean {
  return left && right ? equals(left, right) : left === right;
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
export function rateCopy(value: unknown, depth: number): RateJSON {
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

/**
 * The fields of a transaction without its legs and notes, checked. A builder that takes no
 * `follows` or `pending` passes `built`: the check of its fields has read them, and a getter that
 * gave `undefined` there is not asked again.
 */
export function header(
  source: Values,
  built?: boolean,
): Omit<Transaction, 'legs' | 'residuals' | 'rates'> {
  const { id, effective, recorded, key, description, metadata } = source;
  const follows = built ? undefined : source['follows'];
  const pending = built ? undefined : source['pending'];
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
  if (pending !== undefined) {
    result.pending = pendingCopy(pending);
    const { expires } = result.pending;
    // both are toISOString's form, which sorts as time does
    if (expires !== undefined && result.recorded !== undefined && expires <= result.recorded) {
      throw new RangeError('A hold must expire after it is recorded');
    }
  }
  if (description !== undefined && string(description, 'description') !== '') {
    result.description = description as string;
  }
  Object.assign(result, optionalMetadata(metadata));
  return result;
}

/**
 * The rules of a transaction, applied to a transaction-like value from anywhere. It returns a frozen
 * copy that shares nothing with `value`, each field of which was read once.
 */
export function check(value: unknown): Transaction {
  const source = fields(value, 'the transaction', TRANSACTION);
  const head = header(source);
  const { legs, residuals, rates } = source;
  const lines = list(legs, 'legs').map((item) => {
    const { account, amount, book, revalues, output, spends } = fields(item, 'a leg', LEG);
    return revaluing(marked(leg(account, amount, book), output, spends), revalues);
  });
  const spent = spentIds(lines);
  const seen = new Set<string>();
  for (const id of spent) {
    if (seen.has(id)) {
      throw new RangeError(`Two legs spend the output ${JSON.stringify(id)}`);
    }
    seen.add(id);
  }
  const notes = residuals === undefined ? [] : list(residuals, 'residuals').map(noteCopy);
  const used = rates === undefined ? [] : list(rates, 'rates').map((item) => rateCopy(item, 0));
  if (used.length > 0 && head.follows?.kind === 'reverses') {
    throw new RangeError('A reversal has no rates');
  }
  const kind = head.follows?.kind;
  if (head.pending && (head.follows || notes.length > 0)) {
    throw new RangeError('A hold follows nothing and has no residuals');
  }
  if (releases(head as Transaction)) {
    if (lines.length > 0 || notes.length > 0 || used.length > 0) {
      throw new RangeError('A void or expiry has no legs, residuals or rates');
    }
  } else if (lines.length === 0 && (notes.length === 0 || kind === 'captures')) {
    throw new RangeError(
      kind === 'captures' ? 'A capture needs a leg' : 'A transaction needs a leg or a residual',
    );
  }
  if (head.pending && lines.some((line) => line.revalues !== undefined)) {
    throw new RangeError("A hold can't have a leg with revalues");
  }
  checkBalance(lines);
  checkBooks(lines);
  return Object.freeze({
    ...head,
    legs: Object.freeze(lines),
    ...(notes.length === 0 ? {} : { residuals: Object.freeze(notes) }),
    ...(used.length === 0 ? {} : { rates: Object.freeze(used) }),
  });
}

/** A leg that debits `account` by a positive `amount`, carried at `book` in the books' currency. */
export function debit(account: string, amount: Money, book?: Money): Leg {
  const checked = leg(account, amount);
  if (toScaledUnits(checked.amount) < 0n) {
    throw new RangeError('A debit needs a positive amount');
  }
  if (book === undefined) {
    return checked;
  }
  const carried = amountCopy(book, 'book');
  if (toScaledUnits(carried) < 0n) {
    throw new RangeError('A book is given positive or zero');
  }
  return leg(checked.account, checked.amount, carried);
}

/**
 * A leg that credits `account` by a positive `amount`: the leg's amount is its negation, and so is
 * its book.
 */
export function credit(account: string, amount: Money, book?: Money): Leg {
  const { account: name, amount: value, book: carried } = debit(account, amount, book);
  return leg(name, negate(value), carried && negate(carried));
}

/**
 * A transaction of `legs`, or an error: `UnbalancedTransactionError` unless each currency sums to
 * zero. The result is a copy, frozen at every depth.
 */
export function transaction(legs: readonly Leg[], about: TransactionFields): Transaction {
  const source = fields(about, 'the fields', FIELDS);
  const { id, effective, recorded, key, follows, description, metadata } = source;
  const { pending, residuals, rates } = source;
  const given = { id, effective, recorded, key, follows, description, metadata, pending };
  return check({ ...given, residuals, rates, legs });
}

/** The legs that undo those of `entry`: negated, what it made now spent and what it spent made. */
function undone({ id, legs }: Transaction): Leg[] {
  return legs.map(({ account, amount, book, revalues, output, spends }, index) => {
    const line = {
      account,
      amount: negate(amount),
      ...(book && { book: negate(book) }),
      ...(revalues && { revalues }),
    };
    if (output !== undefined) {
      return { ...line, spends: { id: `${id}:${index}`, ...output } };
    }
    return spends === undefined ? line : { ...line, output: optionalMetadata(spends.metadata) };
  });
}

/**
 * The transaction that undoes `entry`: its legs and residuals negated, in order, with `follows`
 * naming its id.
 * Nothing else is taken from it. A journal refuses one whose `effective` is before `entry`'s when
 * it is posted, not here.
 */
export function reversal(
  entry: Transaction,
  about: Omit<TransactionFields, 'follows' | 'pending' | 'residuals' | 'rates'>,
): Transaction {
  const target = check(entry);
  if (target.pending !== undefined || releases(target)) {
    throw new RangeError("A hold, void or expiry can't be reversed");
  }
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
    legs: undone(target),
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
  const head = header(source, true);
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

/** Throws a TypeError unless `rounding` is left out, a mode or a policy. */
export function checkRounding(rounding: unknown): void {
  if (rounding !== undefined && typeof rounding !== 'string' && typeof rounding !== 'function') {
    throw new TypeError('rounding must be a mode or a policy');
  }
}

/**
 * A `Rate` as a transaction keeps it, read from its toJSON() once, and what to convert at: what is
 * converted is what is kept.
 */
export function rateOf(rate: unknown): { readonly kept: RateJSON; readonly at: Rate } {
  const write = object(rate, 'rate')['toJSON'];
  if (typeof write !== 'function') {
    throw new TypeError('rate must be a Rate');
  }
  const kept = rateCopy(write.call(rate), 0);
  if (kept.from === kept.to) {
    throw new RangeError(`A rate from ${kept.from} to itself`);
  }
  return { kept, at: { from: kept.from, to: kept.to, ratio: ratio(kept.rate) } as Rate };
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
  const { kept, at } = rateOf(rate);
  checkRounding(rounding);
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
    ...header(source, true),
    legs,
    // exact - posted on trading, whose leg is the value negated
    residuals: residual.isZero() ? [] : [{ account: noteTo, on: hub, amount: residual.negate() }],
    rates: [kept],
  });
}

/** A checked leg as JSON, its marks copied, since they are frozen. */
function legJSON({ account, amount, book, ...marks }: Leg): TransactionJSON['legs'][number] {
  const copies = JSON.parse(JSON.stringify(marks)) as Pick<Leg, 'output' | 'spends'>;
  return { account, amount: amount.toJSON(), ...(book && { book: book.toJSON() }), ...copies };
}

/** The JSON form of a transaction, which is checked first. */
export function transactionToJSON(entry: Transaction): TransactionJSON {
  const { legs, residuals, rates, follows, pending, metadata, ...rest } = check(entry);
  return {
    version: 1,
    ...rest,
    ...(follows === undefined ? {} : { follows: { ...follows } }),
    ...(pending === undefined ? {} : { pending: { ...pending } }),
    ...(metadata === undefined ? {} : { metadata: { ...metadata } }),
    legs: legs.map(legJSON),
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
  const source = fields(parsed, 'the JSON', JSON_TRANSACTION);
  const { id, effective, recorded, key, follows, description, metadata } = source;
  const { pending, legs, residuals, rates } = source;
  return check({
    pending,
    rates,
    id,
    effective,
    recorded,
    key,
    follows,
    description,
    metadata,
    legs: list(legs, 'legs').map((item) => {
      const { account, amount, book, revalues, output, spends } = fields(item, 'a leg', LEG);
      const carried = book === undefined ? undefined : readAmount(book);
      return { account, amount: readAmount(amount), book: carried, revalues, output, spends };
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
  /** One row per account and currency that a posted leg has, by account and then currency. */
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

/** A quantity of one currency and what it is carried at in the books' currency. */
export interface Carrying {
  readonly quantity: Money;
  readonly book: Money;
}

/**
 * What `sold` of a quantity carried at `book` cost: book × sold ÷ quantity, rounded once, at the
 * currency's exponent or the book's scale if that is finer. `sold` is positive and so is the cost,
 * or zero, for an asset and a liability alike, and selling the whole quantity takes the whole book.
 * No expectation guards it: the sale keeps this figure whatever is stored in between.
 */
export function averageCost(of: Carrying, sold: Money, rounding?: RoundingMode): Money {
  const source = fields(of, 'what is carried', ['quantity', 'book']);
  const quantity = amountCopy(source['quantity'], 'quantity');
  const book = amountCopy(source['book'], 'book');
  const part = amountCopy(sold, 'sold');
  // a policy would pick its own scale and step, and could round past the book
  const mode = (rounding as unknown) ?? undefined;
  if (mode !== undefined && typeof mode !== 'string') {
    throw new TypeError('rounding must be a mode');
  }
  const held = toScaledUnits(quantity);
  if (toScaledUnits(book) * held < 0n) {
    throw new RangeError('The book has the other sign than the quantity');
  }
  const whole = held < 0n ? negate(quantity) : quantity;
  // throws for another currency, and for a quantity of zero
  const share = exact(part).ratioOf(whole);
  if (share.num <= 0n || share.num > share.den) {
    throw new RangeError('sold must be more than zero and at most the quantity');
  }
  const scale = Math.max(currencyExponent(book.currency), book.scale);
  return Object.freeze(
    exact(held < 0n ? negate(book) : book)
      .multiply(share)
      .round(mode as RoundingMode | undefined, scale),
  );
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
  /**
   * The sums of the posted legs in `currency` of `account` alone, not those under it: their amounts
   * and their books, to which the legs that revalue `currency` add their amounts. `undefined` if a
   * leg in `currency` has no book, since the cost isn't known then. With `at`, of the legs the
   * bounds include, as `balance` reads them. A journal without `book` refuses the question, as
   * does one asked about its books' currency.
   */
  carrying(account: string, currency: string, at?: Bounds): Carrying | undefined;
  /**
   * The balance less the legs of open holds that lower it, those against the normal side of
   * `account`, each in full: what a capture may still take. A hold that has expired counts until
   * its expiry or void is posted. Legs with `revalues`, which move no money, are left out.
   */
  available(account: string): MoneyBag;
  /**
   * The holds with no capture, void or expiry, in the order stored, expired ones included. With
   * `at`, as the books stood.
   */
  holds(at?: Bounds): readonly Transaction[];
  /**
   * The outputs of `account` and everything under it that are neither spent nor locked by a hold,
   * in the order stored.
   */
  unspent(account: string, currency?: string): readonly Output[];
  /** By effective key: `key`, or the id of a transaction without one. */
  get(key: string): Transaction | undefined;
  byId(id: string): Transaction | undefined;
  /** In the order stored, holds, voids and expiries among them. */
  transactions(): readonly Transaction[];
  lastRecorded(): string | undefined;
  /** In the normal sign of `account`, with everything under it. Holds are left out. */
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
  readonly reason:
    | 'id'
    | 'key'
    | 'recorded'
    | 'account'
    | 'book'
    | 'follows'
    | 'output'
    | 'carried'
    | 'floor';
  constructor(reason: LedgerConflictError['reason'], message: string) {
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

/** What a chart gives the accounts under a prefix; at least one of the three. */
export interface ChartEntry {
  readonly type?: AccountType;
  /**
   * The least that may be available in each account, in its normal sign; a currency not listed is
   * floored at zero. A negative figure allows an overdraft.
   */
  readonly floor?: readonly Money[];
  /** Whether these accounts hold outputs: they take output and spend legs, and no others. */
  readonly outputs?: boolean;
}

type Floor = ReadonlyMap<string, Money>;

/**
 * The chart as a tree of segments, so that looking an account up takes time in proportion to its
 * name: cutting and hashing each of its prefixes would be quadratic in the segments.
 */
interface Tree<T> {
  readonly has: T;
  readonly under: Map<string, Tree<T>>;
}

type ChartNode = Tree<{ type?: AccountType; floor?: Floor; outputs?: boolean }>;

interface Chart {
  readonly root: ChartNode;
  /** Whether any entry has a floor. */
  readonly floored: boolean;
  /** Whether any entry has `outputs: true`. */
  readonly holding: boolean;
}

/** The node of the prefix `name`, made if it isn't there. */
function nodeOf<T>(root: Tree<T>, name: string, empty: () => T): Tree<T> {
  let node = root;
  for (const segment of name.split(':')) {
    let next = node.under.get(segment);
    if (next === undefined) {
      next = { has: empty(), under: new Map() };
      node.under.set(segment, next);
    }
    node = next;
  }
  return node;
}

const nothingSet = (): ChartNode['has'] => ({});

/** A frozen copy of a floor, one amount for a currency. */
function floorCopy(value: unknown, what: string): Floor {
  const amounts = list(value, what).map((item) => amountCopy(item));
  const floor = new Map(amounts.map((amount) => [amount.currency, amount]));
  if (floor.size !== amounts.length) {
    throw new RangeError(`${what} has a currency twice`);
  }
  return floor;
}

/** The default prefixes with the caller's added, each property in the place of theirs. */
function chartTree(chart: unknown): Chart {
  const root: ChartNode = { has: {}, under: new Map() };
  let floored = false;
  let holding = false;
  for (const [name, type] of DEFAULT_CHART) {
    nodeOf(root, name, nothingSet).has.type = type;
  }
  const source = chart === undefined ? {} : plain(chart, 'chart');
  for (const name of Object.keys(source)) {
    const entry = source[name];
    if (entry === undefined) {
      continue;
    }
    accountName(name);
    const what = `chart entry ${JSON.stringify(name)}`;
    const { type, floor, outputs } = fields(entry, what, ['type', 'floor', 'outputs']);
    if (type === undefined && floor === undefined && outputs === undefined) {
      throw new TypeError(`${what} needs a type, a floor or outputs`);
    }
    const node = nodeOf(root, name, nothingSet);
    if (type !== undefined) {
      const given = string(type, `the type of ${what}`);
      if (!ACCOUNT_TYPES.includes(given)) {
        throw new RangeError(`Unknown account type ${JSON.stringify(given)} of ${what}`);
      }
      node.has.type = given as AccountType;
    }
    if (floor !== undefined) {
      node.has.floor = floorCopy(floor, `the floor of ${what}`);
      floored = true;
    }
    if (outputs !== undefined) {
      if (typeof outputs !== 'boolean') {
        throw new TypeError(`outputs of ${what} must be a boolean`);
      }
      node.has.outputs = outputs;
      holding ||= outputs;
    }
  }
  return { root, floored, holding };
}

/** For each property, what the longest prefix of whole segments that has it gives. */
function lookUp({ root }: Chart, account: string): ChartNode['has'] {
  let node = root;
  const found: ChartNode['has'] = {};
  for (const segment of account.split(':')) {
    const next = node.under.get(segment);
    if (next === undefined) {
      break;
    }
    node = next;
    Object.assign(found, node.has);
  }
  return found;
}

/** 1 for a debit-normal type, -1 for a credit-normal one. */
function signOf(type: AccountType): bigint {
  return type === 'asset' || type === 'expense' ? 1n : -1n;
}

/** Whether a leg is against the normal side of `type`. */
function lowers(type: AccountType, { amount }: Leg): boolean {
  return signOf(type) * toScaledUnits(amount) < 0n;
}

/** What one account has of one currency. */
interface Share {
  readonly account: string;
  readonly currency: string;
  /** In the account's normal sign. */
  readonly sum: Sum;
  readonly floor: Floor;
}

/**
 * What `entry` adds to what is available in each account that has a floor, by its exact name: its
 * net there, or, for a hold, its lowering legs alone.
 */
function shares(chart: Chart, entry: Transaction): Map<string, Share> {
  const found = new Map<string, Share>();
  if (!chart.floored) {
    return found;
  }
  for (const line of entry.legs) {
    const { account, amount } = line;
    const { type, floor } = lookUp(chart, account);
    if (
      line.revalues !== undefined ||
      type === undefined ||
      floor === undefined ||
      (entry.pending !== undefined && !lowers(type, line))
    ) {
      continue;
    }
    const { currency } = amount;
    const key = JSON.stringify([account, currency]);
    const sum = plus(found.get(key)?.sum ?? NOTHING, sumOf(amount, signOf(type)));
    found.set(key, { account, currency, sum, floor });
  }
  return found;
}

/**
 * The shares that lower what is available, which floors are asked about: none for what follows
 * another transaction, which corrects or completes what was already asked about.
 */
function taken(chart: Chart, entry: Transaction): [string, Share][] {
  return entry.follows === undefined
    ? Array.from(shares(chart, entry)).filter(([, { sum }]) => sum.units < 0n)
    : [];
}

/** The key a transaction is stored under. */
function keyOf({ key, id }: Transaction): string {
  return key ?? id;
}

/** Whether two copies of metadata have the same pairs. */
function sameMetadata(
  before: Readonly<Record<string, string>> = {},
  after: Readonly<Record<string, string>> = {},
): boolean {
  const names = Object.keys(before);
  return (
    names.length === Object.keys(after).length &&
    names.every((name) => Object.hasOwn(after, name) && after[name] === before[name])
  );
}

/** Whether two checked legs agree: account, value and what they make or spend. */
function sameLeg(stored: Leg, given: Leg): boolean {
  return (
    stored.account === given.account &&
    equals(stored.amount, given.amount) &&
    sameBook(stored.book, given.book) &&
    stored.revalues === given.revalues &&
    !stored.output === !given.output &&
    stored.spends?.id === given.spends?.id &&
    sameMetadata(
      (stored.output ?? stored.spends)?.metadata,
      (given.output ?? given.spends)?.metadata,
    )
  );
}

function sameLegs(stored: readonly Leg[], given: readonly Leg[]): boolean {
  return (
    stored.length === given.length && stored.every((line, index) => sameLeg(line, given[index]!))
  );
}

/** Whether two checked transactions agree in all but id, `key` and `recorded`. */
function sameContent(stored: Transaction, given: Transaction): boolean {
  return (
    stored.effective === given.effective &&
    stored.follows?.id === given.follows?.id &&
    stored.follows?.kind === given.follows?.kind &&
    (stored.pending === undefined) === (given.pending === undefined) &&
    stored.pending?.expires === given.pending?.expires &&
    stored.description === given.description &&
    sameMetadata(stored.metadata, given.metadata) &&
    sameLegs(stored.legs, given.legs) &&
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

/** Whether, for each account, currency and side, `capture` takes no more than `hold` has. */
function within(capture: Transaction, hold: Transaction): boolean {
  const totals = ({ legs }: Transaction) => {
    const sums = new Map<string, Sum>();
    for (const { account, amount } of legs) {
      const owed = toScaledUnits(amount) > 0n;
      const key = JSON.stringify([account, amount.currency, owed]);
      sums.set(key, plus(sums.get(key) ?? NOTHING, sumOf(amount, owed ? 1n : -1n)));
    }
    return sums;
  };
  const held = totals(hold);
  return Array.from(totals(capture)).every(([key, sum]) => !less(held.get(key) ?? NOTHING, sum));
}

/** Why `given` doesn't reverse `target`, or resolve it as a hold. */
function objection(given: Transaction, target: Transaction, named: string): string | undefined {
  const { kind } = given.follows!;
  if (kind === 'reverses') {
    if (!sameLegs(undone(target), given.legs)) {
      return `The legs are not those of ${named} reversed`;
    }
    return sameNotes(target.residuals, given.residuals, (amount) => amount.negate())
      ? undefined
      : `The residuals are not those of ${named} reversed`;
  }
  const { expires } = target.pending!;
  const late = expires !== undefined && given.recorded! >= expires;
  if (kind === 'captures' && target.legs.some(isMarked) && !sameLegs(target.legs, given.legs)) {
    return `A capture of ${named}, which has outputs or spends, has exactly its legs`;
  }
  // a hold has no such leg, and one moves no money: within() would count it as what is held
  if (kind === 'captures' && given.legs.some((line) => line.revalues !== undefined)) {
    return `A capture of ${named} can't have a leg with revalues`;
  }
  if (kind === 'captures' && !within(given, target)) {
    return `The capture takes more than ${named} holds`;
  }
  if (kind === 'captures' && late) {
    return `${named} expired at ${expires}`;
  }
  return kind === 'expires' && !late ? `${named} doesn't expire by ${given.recorded}` : undefined;
}

/** Throws unless `given`, which `follows` something, may do to what was found what it says. */
function checkFollows(given: Transaction, { target, targetFollowedBy }: Found): void {
  const { kind, id } = given.follows!;
  const named = JSON.stringify(id);
  const reverses = kind === 'reverses';
  let why: string | undefined;
  if (target === undefined) {
    why = `No transaction ${named} is stored`;
  } else if (reverses ? target.pending !== undefined || releases(target) : !target.pending) {
    why = reverses
      ? `A hold, void or expiry can't be reversed: ${named}`
      : `Transaction ${named} is not a hold`;
  } else if (targetFollowedBy !== undefined) {
    why = `Transaction ${named} already has ${KINDS[targetFollowedBy.follows!.kind]}`;
  } else if (given.effective < target.effective) {
    why = `Transaction ${named} can't have ${KINDS[kind]} effective before ${target.effective}`;
  } else {
    why = objection(given, target, named);
  }
  if (why !== undefined) {
    throw new LedgerConflictError('follows', why);
  }
}

/** An output as a journal or a store has it. */
interface Standing {
  readonly output: Output;
  /** The id of the transaction that spent it. */
  spentBy?: string | undefined;
  /** The id of the hold that locks it. */
  lockedBy?: string | undefined;
}

/** Why `line` of `given` can't spend what stands under the id it names. */
function unspendable(given: Transaction, line: Leg, found: Standing | undefined) {
  if (found === undefined) {
    return 'not stored';
  }
  const { output, spentBy, lockedBy } = found;
  if (spentBy !== undefined) {
    return `spent by ${JSON.stringify(spentBy)}`;
  }
  // a capture spends what its own hold locks
  if (
    lockedBy !== undefined &&
    !(given.follows?.kind === 'captures' && given.follows.id === lockedBy)
  ) {
    return `locked by the hold ${JSON.stringify(lockedBy)}`;
  }
  if (line.account !== output.account) {
    return `of ${output.account}, not of ${line.account}`;
  }
  if (!equals(line.amount, negate(output.amount))) {
    return `${output.amount}, which a spend takes whole and not as ${line.amount}`;
  }
  if (!sameBook(line.book && negate(line.book), output.book)) {
    return 'of another book value than the leg has';
  }
  if (!sameMetadata(output.metadata, line.spends!.metadata)) {
    return 'of other metadata than the leg has';
  }
  return given.effective < output.effective
    ? `effective ${output.effective}, after the transaction`
    : undefined;
}

/**
 * What a commit of the checked `given` does: the rules `journal()` and `checkCommit` share.
 * `spendable` says what stands under an output id, `carried` what is stored for the pair and
 * currency of an expectation, and `standing` what is
 * available in a share's account, in its normal sign; without it, as in a replay, no floor is asked.
 */
function decide(
  chart: Chart,
  given: Transaction,
  found: Found,
  expected: readonly Carried[],
  spendable: (id: string) => Standing | undefined,
  carried: (of: Carried) => ExactMoney,
  standing: ((key: string, of: Share) => Sum) | undefined,
  books: string | undefined,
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
    if (lookUp(chart, account).type === undefined) {
      throw new LedgerConflictError('account', `No prefix of the chart types ${account}`);
    }
  }
  for (const line of given.legs) {
    const { type, outputs = false } = lookUp(chart, line.account);
    if (outputs !== isMarked(line)) {
      const why = outputs ? 'takes only outputs and spends' : 'is no account of outputs';
      throw new LedgerConflictError('account', `${line.account} ${why}`);
    }
    if (line.revalues !== undefined && type !== 'asset' && type !== 'liability') {
      const why = `Only an asset or a liability is revalued: ${line.account} is ${type}`;
      throw new LedgerConflictError('account', why);
    }
    if (line.output && lowers(type!, line)) {
      const why = `An output of ${line.account} has the sign of its ${type} account`;
      throw new LedgerConflictError('account', why);
    }
  }
  const noted = (given.residuals ?? [])
    .flatMap(({ on, account }) => [on, account])
    .find((name) => lookUp(chart, name).outputs);
  if (noted !== undefined) {
    const why = `A residual can't be on or to ${noted}, an account of outputs`;
    throw new LedgerConflictError('account', why);
  }
  const carries = bookCurrency(given.legs);
  if (carries !== undefined && carries !== books) {
    throw new LedgerConflictError(
      'book',
      `The books are in ${books ?? 'no currency'}, not ${carries}`,
    );
  }
  if (given.follows !== undefined) {
    checkFollows(given, found);
  }
  for (const line of given.legs) {
    if (line.spends) {
      const why = unspendable(given, line, spendable(line.spends.id));
      if (why !== undefined) {
        const named = JSON.stringify(line.spends.id);
        throw new LedgerConflictError('output', `Can't spend output ${named}: it is ${why}`);
      }
    }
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
  if (standing !== undefined) {
    for (const [key, share] of taken(chart, given)) {
      const { account, currency, sum, floor } = share;
      const left = plus(standing(key, share), sum);
      const least = floor.get(currency) ?? fromMinor(0, currency);
      if (less(left, sumOf(least))) {
        const would = fromMinor(left.units, currency, left.scale);
        throw new LedgerConflictError(
          'floor',
          `${account} would have ${would} available, below its floor of ${least}`,
        );
      }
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
  chart: Chart,
  given: Transaction,
  value: unknown,
  expected: readonly Carried[],
): Found & {
  readonly carried: ReadonlyMap<string, ExactMoney>;
  readonly available: ReadonlyMap<string, Sum>;
  readonly outputs: ReadonlyMap<string, Standing>;
  readonly books: string | undefined;
} {
  const source = fields(value, 'found', [
    'byKey',
    'byId',
    'target',
    'targetFollowedBy',
    'lastRecorded',
    'carried',
    'supports',
    'available',
    'outputs',
    'book',
  ]);
  const { byKey, byId, target, targetFollowedBy, lastRecorded, carried, supports } = source;
  const { available, outputs, book } = source;
  const books = book === undefined ? undefined : currencyName(book, 'found.book');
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
    available: new Map<string, Sum>(),
    outputs: new Map<string, Standing>(),
    books,
  };
  const held = [found.byKey, found.byId, found.target, found.targetFollowedBy].filter(
    (entry) => entry !== undefined,
  );
  const entries = [given, ...held];
  const needs = {
    residuals: expected.length > 0 || entries.some((entry) => entry.residuals !== undefined),
    rates: entries.some((entry) => entry.rates !== undefined),
    pending: entries.some(
      ({ pending, follows }) =>
        pending !== undefined || (follows !== undefined && follows.kind !== 'reverses'),
    ),
    floors: chart.floored,
    outputs: chart.holding || entries.some((entry) => entry.legs.some(isMarked)),
    book: books !== undefined || entries.some((entry) => bookCurrency(entry.legs) !== undefined),
    revalues: entries.some((entry) => entry.legs.some((line) => line.revalues !== undefined)),
  };
  // a store that does not list a feature would drop what it names, or check no expectation
  const needed = (feature: (typeof FEATURES)[number]): void => {
    if (!features.includes(feature)) {
      throw new RangeError(
        `The store does not support '${feature}': list it in found.supports once it does`,
      );
    }
  };
  for (const feature of FEATURES) {
    if (needs[feature]) {
      needed(feature);
    }
  }
  const refuse = (what: string): never => {
    throw new RangeError(`found ${what}`);
  };
  // by exact account and currency, one for each at most, and only for those of the legs
  const pairs = new Set(
    given.legs.map(({ account, amount }) => JSON.stringify([account, amount.currency])),
  );
  for (const item of available === undefined ? [] : list(available, 'found.available')) {
    const { account, amount } = fields(item, 'an entry of found.available', AVAILABLE);
    const name = accountName(account);
    const stands = amountCopy(amount);
    const key = JSON.stringify([name, stands.currency]);
    if (!pairs.delete(key)) {
      refuse(`available has ${name} in ${stands.currency} twice, or for no leg`);
    }
    found.available.set(key, sumOf(stands));
  }
  for (const [key, { account, currency }] of taken(chart, given)) {
    if (!found.available.has(key)) {
      refuse(`available lacks ${account} in ${currency}`);
    }
  }
  // one for each output spent at most, and only for those
  const spent = new Set(spentIds(given.legs));
  for (const item of outputs === undefined ? [] : list(outputs, 'found.outputs')) {
    const { output, spentBy, lockedBy } = fields(item, 'found.outputs', STANDING);
    const stands: Standing = {
      output: outputCopy(output),
      spentBy: spentBy === undefined ? undefined : nonEmpty(spentBy, 'spentBy'),
      lockedBy: lockedBy === undefined ? undefined : nonEmpty(lockedBy, 'lockedBy'),
    };
    const { id } = stands.output;
    if (!spent.delete(id)) {
      refuse(`outputs has ${id} twice, or for no spend`);
    }
    if (stands.output.book !== undefined) {
      needed('book');
    }
    found.outputs.set(id, stands);
  }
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
 * lists 'rates', and one that keeps `pending` and lets one transaction follow a hold lists
 * 'pending'. One that keeps a table of outputs lists 'outputs' and loads into `outputs` each one
 * that `entry` spends and that is stored. For a chart with floors it lists 'floors' and loads into
 * `available` what stands, by exact account name, in each account and currency whose available
 * `entry` lowers. One that keeps each leg's book, in its outputs too, lists 'book', and one that
 * has books in a currency names it in `book`. One that keeps each leg's `revalues`, and leaves
 * those legs out of what is available, lists 'revalues'.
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
    readonly supports?:
      | readonly ('residuals' | 'rates' | 'pending' | 'floors' | 'outputs' | 'book' | 'revalues')[]
      | undefined;
    /** The currency of the store's book values; left out, it keeps none. */
    readonly book?: string | undefined;
    /** What stands before `entry`, for the outputs it spends that are stored. */
    readonly outputs?:
      | readonly {
          readonly output: Output;
          readonly spentBy?: string | undefined;
          readonly lockedBy?: string | undefined;
        }[]
      | undefined;
    /** By exact account name, in its normal sign, as it stands before `entry`. */
    readonly available?:
      | readonly { readonly account: string; readonly amount: Money }[]
      | undefined;
  },
  chart?: Readonly<Record<string, ChartEntry>>,
  expect?: Expectations,
): 'write' | 'duplicate' {
  const tree = chartTree(chart);
  const given = check(entry);
  const expected = expectedCarried(expect);
  const held = foundCopy(tree, given, found, expected);
  return decide(
    tree,
    given,
    held,
    expected,
    (id) => held.outputs.get(id),
    (one) => held.carried.get(pairKey(one))!,
    (key) => held.available.get(key)!,
    held.books,
  );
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

/** What the legs of one account and currency sum to, and whether one of them has no book. */
interface Carry {
  quantity: Sum;
  book: Sum;
  unknown: boolean;
}

/** Adds a posted leg to `sums`: one with `revalues` is a book alone. */
function carry(
  sums: Carry = { quantity: NOTHING, book: NOTHING, unknown: false },
  { amount, book, revalues }: Leg,
): Carry {
  if (revalues !== undefined) {
    sums.book = plus(sums.book, sumOf(amount));
    return sums;
  }
  sums.quantity = plus(sums.quantity, sumOf(amount));
  if (book === undefined) {
    sums.unknown = true;
  } else {
    sums.book = plus(sums.book, sumOf(book));
  }
  return sums;
}

/** A stored output, with its place in the order stored. */
interface Held extends Standing {
  readonly place: number;
}

/** The unspent outputs by the segments of their account, with no empty branch. */
type Holdings = Tree<Map<string, Held>>;

function shelve(root: Holdings, held: Held): void {
  nodeOf(root, held.output.account, () => new Map()).has.set(held.output.id, held);
}

/** Takes an output out, and the branches it leaves empty, so that no walk meets them. */
function unshelve(root: Holdings, { output }: Held): void {
  const path: [Holdings, string][] = [];
  let node = root;
  for (const segment of output.account.split(':')) {
    const next = node.under.get(segment);
    if (next === undefined) {
      return;
    }
    path.push([node, segment]);
    node = next;
  }
  node.has.delete(output.id);
  for (let at = path.length - 1; at >= 0 && node.has.size + node.under.size === 0; at--) {
    const [parent, segment] = path[at]!;
    parent.under.delete(segment);
    node = parent;
  }
}

/** What is unspent in `account` and under it, in the order stored; a loop, for a long name. */
function unspentUnder(root: Holdings, account: string, currency: string | undefined): Output[] {
  let top: Holdings | undefined = root;
  for (const segment of account.split(':')) {
    top = top?.under.get(segment);
  }
  const found: Held[] = [];
  const next = top === undefined ? [] : [top];
  for (let node = next.pop(); node !== undefined; node = next.pop()) {
    for (const held of node.has.values()) {
      if (currency === undefined || held.output.amount.currency === currency) {
        found.push(held);
      }
    }
    for (const child of node.under.values()) {
      next.push(child);
    }
  }
  return found.sort((left, right) => left.place - right.place).map((held) => held.output);
}

/**
 * A journal of `history`, stored as `post` stores it, typed by `chart` over the default prefixes
 * assets, liabilities, equity, income and expenses.
 */
export function journal(options?: {
  /** The currency of the legs' book values. Without one, a transaction with books is refused. */
  readonly book?: string;
  readonly chart?: Readonly<Record<string, ChartEntry>>;
  readonly history?: readonly Transaction[];
}): Journal {
  const { book, chart, history } =
    options === undefined ? {} : fields(options, 'the options', ['book', 'chart', 'history']);
  const books = book === undefined ? undefined : currencyName(book, 'book');
  const tree = chartTree(chart);
  const stored: Transaction[] = [];
  const ids = new Map<string, Transaction>();
  const keys = new Map<string, Transaction>();
  // by the id followed, so that posting a reversal does not search the history
  const followers = new Map<string, Transaction>();
  const carriedSums: Sums = new Map();
  // by account and currency: what posted legs sum to, and whether one of them has no book
  const carriedSoFar = new Map<string, Carry>();
  // by id, in the order stored
  const open = new Map<string, Transaction>();
  // what is available in each account with a floor, in its normal sign, kept as entries are stored
  const standing = new Map<string, Sum>();
  // every output stored, by id, and the unspent and unlocked ones by account
  const outputs = new Map<string, Held>();
  const free: Holdings = { has: new Map(), under: new Map() };

  /** Lifts the locks of a resolved hold, locks or spends what `entry` spends, adds what it makes. */
  function move(entry: Transaction, resolved: Transaction | undefined): void {
    for (const id of resolved === undefined ? [] : spentIds(resolved.legs)) {
      const held = outputs.get(id)!;
      held.lockedBy = undefined;
      shelve(free, held);
    }
    for (const id of spentIds(entry.legs)) {
      const held = outputs.get(id)!;
      held[entry.pending === undefined ? 'spentBy' : 'lockedBy'] = entry.id;
      unshelve(free, held);
    }
    for (const output of outputsMadeBy(entry)) {
      const held = { output, place: outputs.size };
      outputs.set(output.id, held);
      shelve(free, held);
    }
  }

  /** Adds what `entry` adds to `standing`, or takes it off. */
  function count(entry: Transaction, times: 1n | -1n): void {
    for (const [key, { sum }] of shares(tree, entry)) {
      const added = { units: times * sum.units, scale: sum.scale };
      standing.set(key, plus(standing.get(key) ?? NOTHING, added));
    }
  }

  function store(
    entry: Transaction,
    expect: Expectations | undefined,
    replay: boolean,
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
    const decided = decide(
      tree,
      given,
      found,
      expected,
      (id) => outputs.get(id),
      (one) => carriedSum(carriedSums, one),
      replay ? undefined : (key) => standing.get(key) ?? NOTHING,
      books,
    );
    if (decided === 'duplicate') {
      return { transaction: byKey!, duplicate: true };
    }
    stored.push(given);
    ids.set(given.id, given);
    keys.set(keyOf(given), given);
    if (named !== undefined) {
      followers.set(named, given);
    }
    count(given, 1n);
    let resolved: Transaction | undefined;
    if (given.pending !== undefined) {
      open.set(given.id, given);
    } else if (named !== undefined && given.follows!.kind !== 'reverses') {
      count(found.target!, -1n);
      open.delete(named);
      resolved = found.target;
    }
    move(given, resolved);
    if (books !== undefined && given.pending === undefined) {
      for (const line of given.legs) {
        const key = JSON.stringify([line.account, line.revalues ?? line.amount.currency]);
        carriedSoFar.set(key, carry(carriedSoFar.get(key), line));
      }
    }
    for (const note of given.residuals ?? []) {
      addNote(carriedSums, note);
    }
    return { transaction: given, duplicate: false };
  }

  /** Which transactions the bounds include; `undefined` if there is none. */
  function boundsOf(bounds: unknown): ((entry: Transaction) => boolean) | undefined {
    const { effective, recorded } =
      bounds === undefined ? {} : fields(bounds, 'at', ['effective', 'recorded']);
    const upTo = effective === undefined ? undefined : day(effective, 'at.effective');
    const known = recorded === undefined ? undefined : instant(recorded, 'at.recorded');
    return upTo === undefined && known === undefined
      ? undefined
      : (entry) =>
          (upTo === undefined || entry.effective <= upTo) &&
          (known === undefined || entry.recorded! <= known);
  }

  /** The posted legs that `included` takes, all of them without it, in the order stored. */
  function legsAt(included?: (entry: Transaction) => boolean): Leg[] {
    const legs: Leg[] = [];
    for (const entry of stored) {
      if (entry.pending === undefined && (included === undefined || included(entry))) {
        for (const line of entry.legs) {
          legs.push(line);
        }
      }
    }
    return legs;
  }

  /** The type of an account asked for. */
  function typed(account: unknown): AccountType {
    const { type } = lookUp(tree, accountName(account));
    if (type === undefined) {
      throw new RangeError(`No prefix of the chart types ${account as string}`);
    }
    return type;
  }

  /** The legs on `account` and under it, summed in the normal sign of `type`. */
  function summed(account: string, type: AccountType, legs: readonly Leg[]): MoneyBag {
    const under = `${account}:`;
    const sums = sumByCurrency(
      legs
        .filter((line) => line.account === account || line.account.startsWith(under))
        .map((line) => line.amount),
    );
    if (signOf(type) < 0n) {
      for (const [currency, sum] of sums) {
        sums.set(currency, negate(sum));
      }
    }
    return new MoneyBag(sums);
  }

  function balance(account: string, bounds?: Bounds): MoneyBag {
    const type = typed(account);
    return summed(account, type, legsAt(boundsOf(bounds)));
  }

  function available(account: string): MoneyBag {
    const type = typed(account);
    // a revaluation moves no money, so it gives none and takes none
    const legs = legsAt().filter((line) => line.revalues === undefined);
    for (const hold of open.values()) {
      for (const line of hold.legs) {
        if (lowers(type, line)) {
          legs.push(line);
        }
      }
    }
    return summed(account, type, legs);
  }

  function holds(bounds?: Bounds): readonly Transaction[] {
    const included = boundsOf(bounds);
    return Object.freeze(
      included === undefined
        ? [...open.values()]
        : stored.filter((entry) => {
            const resolved = followers.get(entry.id);
            return (
              entry.pending !== undefined &&
              included(entry) &&
              (resolved === undefined || !included(resolved))
            );
          }),
    );
  }

  function carried(on: string, account: string, currency: string): ExactMoney {
    for (const name of [on, account]) {
      typed(name);
    }
    const code = currencyName(currency, 'currency');
    return carriedSum(carriedSums, { account, on, amount: new ExactMoney(code, 0, 1) });
  }

  function carrying(account: string, currency: string, at?: Bounds): Carrying | undefined {
    if (books === undefined) {
      throw new RangeError('The journal has no book');
    }
    typed(account);
    const code = currencyName(currency, 'currency');
    if (code === books) {
      throw new RangeError(`${code} is the books' currency`);
    }
    const included = boundsOf(at);
    let sums: Carry | undefined;
    if (included === undefined) {
      sums = carriedSoFar.get(JSON.stringify([account, code]));
    } else {
      // the sums kept are of everything stored: within bounds the history is read
      for (const line of legsAt(included)) {
        if (line.account === account && (line.revalues ?? line.amount.currency) === code) {
          sums = carry(sums, line);
        }
      }
    }
    if (sums?.unknown) {
      return undefined;
    }
    const asMoney = (sum: Sum, of: string): Money => {
      const scale = Math.max(sum.scale, currencyExponent(of));
      return Object.freeze(fromMinor(rescaled(sum, scale), of, scale));
    };
    return Object.freeze({
      quantity: asMoney(sums?.quantity ?? NOTHING, code),
      book: asMoney(sums?.book ?? NOTHING, books),
    });
  }

  function unspent(account: string, currency?: string): readonly Output[] {
    typed(account);
    if (currency !== undefined) {
      currencyName(currency, 'currency');
    }
    return Object.freeze(unspentUnder(free, account, currency));
  }

  function trialBalance(at?: Bounds): TrialBalance {
    const accounts = new Map<string, Money[]>();
    for (const { account, amount } of legsAt(boundsOf(at))) {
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
    post: (entry, expect) => store(entry, expect, false),
    available,
    holds,
    unspent,
    get: (key) => keys.get(string(key, 'key')),
    byId: (id) => ids.get(string(id, 'id')),
    transactions: () => Object.freeze([...stored]),
    lastRecorded: () => stored.at(-1)?.recorded,
    balance,
    trialBalance,
    carried,
    carrying,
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
    // no expectations and no floors: they held, or did not, when each was first stored
    for (const entry of entries) {
      store(entry, undefined, true);
    }
  }
  return made;
}
