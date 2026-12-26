// `@ducatjs/money/ledger`: transactions that balance in every currency
// (docs/explanation/ledger-design.md). Free functions and plain data: no Money method, clock,
// randomness or state. Every rule is applied to values as JavaScript can make them, since a journal
// and a store apply the same rules again to transactions they didn't build.
import { currencyExponent } from './currency.js';
import { parseDecimal } from './decimal.js';
import { fromMinor, isMoney, money, toScaledUnits, type Money, type MoneyJSON } from './money.js';

/** One line of a transaction. A positive amount is a debit, a negative one a credit. */
export interface Leg {
  readonly account: string;
  readonly amount: Money;
}

export interface TransactionFields {
  readonly id: string;
  /** 'YYYY-MM-DD': the day the transaction counts in the books. */
  readonly effective: string;
  /** 'YYYY-MM-DDTHH:mm:ss.sssZ': when the books learned of it. */
  readonly recorded?: string;
  readonly description?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface Transaction extends TransactionFields {
  readonly legs: readonly Leg[];
}

/** The JSON form, version 1, which later releases keep reading. */
export interface TransactionJSON extends TransactionFields {
  readonly version: 1;
  readonly legs: readonly { readonly account: string; readonly amount: MoneyJSON }[];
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

const FIELDS = ['id', 'effective', 'recorded', 'description', 'metadata'];
const TRANSACTION = [...FIELDS, 'legs'];
const LEG = ['account', 'amount'];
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
 * A copy of the legs, the length and each index read once, so that what is checked is what is kept:
 * an array's iterator, which a subclass or a Proxy can change, is not asked. A hole is `undefined`.
 */
function list(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError('legs must be an array');
  }
  const items = Array.from({ length: value.length }, (_, index) => (value as unknown[])[index]);
  if (items.length === 0) {
    throw new RangeError('A transaction needs legs');
  }
  return items;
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

/** Whether `text` is an instant as toISOString writes one: a real day and time, years 0 to 9999. */
function isInstant(text: string): boolean {
  const time = Date.parse(text);
  // Date rolls 30 February and 24:00 over, so only the form it writes back is real.
  return text.length === 24 && !Number.isNaN(time) && new Date(time).toISOString() === text;
}

function metadataCopy(value: unknown): Readonly<Record<string, string>> | undefined {
  const source = object(value, 'metadata');
  // A Map or a class instance has no own keys to copy: refuse it rather than empty it. The
  // prototype of the prototype is null for a plain object of any realm.
  const prototype = Object.getPrototypeOf(source) as object | null;
  if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
    throw new TypeError('metadata must be a plain object');
  }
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

/**
 * The rules of a transaction, applied to a transaction-like value from anywhere. It returns a frozen
 * copy that shares nothing with `value`, each field of which was read once.
 */
function check(value: unknown): Transaction {
  const source = fields(value, 'the transaction', TRANSACTION);
  const { id, effective, recorded, description, metadata } = source;
  const result: {
    -readonly [K in keyof Transaction]: Transaction[K];
  } = { id: string(id, 'id'), effective: string(effective, 'effective'), legs: [] };
  if (result.id === '') {
    throw new RangeError('id is empty');
  }
  // the first 24 characters of the appended text are the date itself only if it has 10
  if (!isInstant(`${result.effective}T00:00:00.000Z`)) {
    throw new RangeError(`effective must be a real date as 'YYYY-MM-DD'`);
  }
  if (recorded !== undefined) {
    result.recorded = string(recorded, 'recorded');
    if (!isInstant(result.recorded)) {
      throw new RangeError(`recorded must be a real time as 'YYYY-MM-DDTHH:mm:ss.sssZ'`);
    }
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
  result.legs = Object.freeze(
    list(source.legs).map((item) => {
      const { account, amount } = fields(item, 'a leg', LEG);
      return leg(account, amount);
    }),
  );
  checkBalance(result.legs);
  return Object.freeze(result);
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
  const { id, effective, recorded, description, metadata } = fields(about, 'the fields', FIELDS);
  return check({ id, effective, recorded, description, metadata, legs });
}

/** The JSON form of a transaction, which is checked first. */
export function transactionToJSON(entry: Transaction): TransactionJSON {
  const { legs, metadata, ...rest } = check(entry);
  return {
    version: 1,
    ...rest,
    ...(metadata === undefined ? {} : { metadata: { ...metadata } }),
    legs: legs.map(({ account, amount }) => ({ account, amount: amount.toJSON() })),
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
  const { id, effective, recorded, description, metadata, legs } = fields(
    parsed,
    'the JSON',
    JSON_TRANSACTION,
  );
  return check({
    id,
    effective,
    recorded,
    description,
    metadata,
    legs: list(legs).map((item) => {
      const { account, amount } = fields(item, 'a leg', LEG);
      return { account, amount: readAmount(amount) };
    }),
  });
}
