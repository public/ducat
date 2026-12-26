// `@ducatjs/money/ledger`: transactions that balance in every currency
// (docs/explanation/ledger-design.md). Free functions and plain data: no Money method, clock,
// randomness or global state. Every rule is applied to values as JavaScript can make them, since a
// journal and a store apply the same rules again to transactions they didn't build.
import { MoneyBag, sumByCurrency } from './bag.js';
import { currencyExponent } from './currency.js';
import { parseDecimal } from './decimal.js';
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
} from './money.js';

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
  } = { id: string(id, 'id'), effective: day(effective, 'effective'), legs: [] };
  if (result.id === '') {
    throw new RangeError('id is empty');
  }
  if (recorded !== undefined) {
    result.recorded = instant(recorded, 'recorded');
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
   * Stores a copy of `entry`, or returns the stored transaction with its id and content, with
   * `duplicate: true`. A refusal stores nothing.
   */
  post(entry: Transaction): { transaction: Transaction; duplicate: boolean };
  /** By effective key, which is the id. */
  get(key: string): Transaction | undefined;
  byId(id: string): Transaction | undefined;
  /** In the order stored. */
  transactions(): readonly Transaction[];
  lastRecorded(): string | undefined;
  /** In the normal sign of `account`, with everything under it. */
  balance(account: string, at?: Bounds): MoneyBag;
  trialBalance(at?: Bounds): TrialBalance;
}

/** Thrown when a journal refuses a transaction because of what it already holds. */
export class LedgerConflictError extends Error {
  override name = 'LedgerConflictError';
  readonly reason: 'key' | 'recorded' | 'account';
  constructor(reason: 'key' | 'recorded' | 'account', message: string) {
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

/** Whether two checked transactions agree in all but id and `recorded`. */
function sameContent(stored: Transaction, given: Transaction): boolean {
  const before = stored.metadata ?? {};
  const after = given.metadata ?? {};
  const names = Object.keys(before);
  return (
    stored.effective === given.effective &&
    stored.description === given.description &&
    names.length === Object.keys(after).length &&
    names.every((name) => Object.hasOwn(after, name) && after[name] === before[name]) &&
    stored.legs.length === given.legs.length &&
    stored.legs.every((line, index) => {
      const other = given.legs[index]!;
      return line.account === other.account && equals(line.amount, other.amount);
    })
  );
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

  function find(id: string): Transaction | undefined {
    return ids.get(string(id, 'id'));
  }

  function post(entry: Transaction): { transaction: Transaction; duplicate: boolean } {
    const given = check(entry);
    const before = ids.get(given.id);
    if (before !== undefined) {
      if (!sameContent(before, given)) {
        throw new LedgerConflictError(
          'key',
          `Another transaction has the key ${JSON.stringify(given.id)}`,
        );
      }
      return { transaction: before, duplicate: true };
    }
    const { recorded } = given;
    if (recorded === undefined) {
      throw new RangeError('A journal needs recorded');
    }
    const last = stored.at(-1)?.recorded;
    // both are toISOString's form, which sorts as time does
    if (last !== undefined && recorded < last) {
      throw new LedgerConflictError('recorded', `recorded ${recorded} is before ${last}`);
    }
    for (const { account } of given.legs) {
      if (typeOf(types, account) === undefined) {
        throw new LedgerConflictError('account', `No prefix of the chart types ${account}`);
      }
    }
    stored.push(given);
    ids.set(given.id, given);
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
    get: find,
    byId: find,
    transactions: () => Object.freeze([...stored]),
    lastRecorded: () => stored.at(-1)?.recorded,
    balance,
    trialBalance,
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
    for (const entry of entries) {
      post(entry);
    }
  }
  return made;
}
