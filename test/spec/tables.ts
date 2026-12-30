// ducat's side of each table operation in @ducatjs/money-spec (spec/README.md, "Table operations").
// Each one checks every row of a table and returns the mismatches; test/spec.test.ts runs them.
// Where ducat has several input forms for the same value (number, bigint and decimal-string
// weights), every form is checked, since each takes its own code path.
// every ISO 4217 code: these build Money from /fn-level modules, which don't register them
import '../../src/plugins/iso.js';
import { ratio, type Ratio } from '../../src/decimal.js';
import { spellOut, type SpelloutRules } from '../../src/rbnf.js';
import { german } from '../../src/words/de.js';
import { english } from '../../src/words/en.js';
import { spanish } from '../../src/words/es.js';
import { french } from '../../src/words/fr.js';
import { italian } from '../../src/words/it.js';
import { dutch } from '../../src/words/nl.js';
import { portuguese } from '../../src/words/pt.js';
import { xirr, xnpv, xnpvBounds } from '../../src/excel.js';
import {
  addTaxExact,
  exact,
  extractTaxExact,
  multiplyExact,
  type ExactMoney,
} from '../../src/exact.js';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import {
  averageCost,
  checkCommit,
  journal,
  LedgerConflictError,
  transactionFromJSON,
  type Journal,
  settle,
  exchange,
  transactionToJSON,
  type Carried,
  type Expectations,
  type Output,
} from '../../src/ledger.js';
import {
  buy,
  newestFirst,
  oldestFirst,
  provenance,
  select,
  selectExact,
  sell,
} from '../../src/utxo.js';
import { revalue } from '../../src/revalue.js';
import { reconcile, settlement } from '../../src/reconcile.js';
import { invoice } from '../../src/invoice.js';
import { parseCamt053 } from '../../src/statements.js';
import { parseMt940 } from '../../src/mt940.js';
import { parseOfx } from '../../src/ofx.js';
import {
  assess,
  levyRule,
  type Assessment,
  type Conversion,
  type LevyCell,
  type LevyTotal,
} from '../../src/levies.js';
import { convertDetailed } from '../../src/convert.js';
import {
  CASH_RULES,
  cashPolicy,
  cashRound,
  cashRule,
  cashUnit,
  currencyDigits,
  type CashRoundOptions,
} from '../../src/cash.js';
import { currencyFromNumeric, minorUnit, numericCode } from '../../src/currencies.js';
import { currencyExponent, ISO_EXPONENTS } from '../../src/currency.js';
import { jsonFromDriver, jsonToDriver } from '../../src/sql.js';
import {
  cryptoUnit,
  defineCryptoCurrencies,
  fromBaseUnits,
  toBaseUnits,
} from '../../src/crypto.js';
import { defineHistoricCurrencies, historicCurrency } from '../../src/historic.js';
import { adyenExponent, fromAdyen, toAdyen } from '../../src/adyen.js';
import { braintreeExponent, fromBraintree, toBraintree } from '../../src/braintree.js';
import {
  CHECKOUT_RULES,
  checkoutExponent,
  fromCheckout,
  toCheckoutAmount,
} from '../../src/checkout.js';
import { fromKlarna, klarnaExponent, toKlarna } from '../../src/klarna.js';
import { fromPayPal, paypalExponent, toPayPalValue } from '../../src/paypal.js';
import { STRIPE_RULES, fromStripe, stripeExponent, toStripeAmount } from '../../src/stripe.js';
import {
  currencyTerritories,
  territoryCurrencies,
  type TerritoryOptions,
} from '../../src/territories.js';
import { discountedSumExact, interestExact, type DayCount } from '../../src/finance.js';
import {
  average,
  divideToIntegral,
  ratioAdd,
  ratioCompare,
  ratioComplement,
  ratioDivide,
  ratioMultiply,
  ratioNegate,
  ratioOf,
  ratioSubtract,
  remainder,
  trimScale,
} from '../../src/math.js';
import { assertScale, roundingPolicy } from '../../src/policy.js';
import { priceEnding, tieredPrice, type PriceTier, type TiersMode } from '../../src/pricing.js';
import {
  exchangeRate,
  RateExpiredError,
  rateFromJSON,
  type Rate,
  type RateInfo,
  type RateJSON,
  type RateQuote,
} from '../../src/rate.js';
import {
  chain as chainProviders,
  identity,
  rateOf,
  rateTable,
  RateUnavailableError,
  reversed,
  via as viaBase,
  type RateProvider,
  type RateTableSpec,
} from '../../src/provider.js';
import { bag, sortByValue } from '../../src/bag.js';
import { parseEcbCsv, parseEcbSdmxCsv, parseEcbSdmxDecimals, parseEcbXml } from '../../src/ecb.js';
import { parseBankOfCanadaJson } from '../../src/boc.js';
import { parseFedH10Csv } from '../../src/fed.js';
import { parseBankOfEnglandCsv } from '../../src/boe.js';
import { parseHmrcMonthlyCsv } from '../../src/hmrc.js';
import { rateFromQuote, rateHistory } from '../../src/history.js';
import { stripeImpliedRate, stripeRate } from '../../src/stripe-fx.js';
import { adyenRate, type AdyenSettlementRow } from '../../src/adyen-fx.js';
import type { RateTable } from '../../src/provider.js';
import {
  fromDineroObject,
  fromGoogleMoney,
  fromIso20022Amount,
  fromMinorUnits,
  toDineroObject,
  toGoogleMoney,
  toIso20022Amount,
  toMinorUnits,
  type WireReadOptions,
} from '../../src/wire.js';
import { format, formatToParts, type FormatOptions } from '../../src/format.js';
import { parse, parseMoney, type ParseMoneyOptions, type ParseOptions } from '../../src/parse.js';
import {
  addTax,
  allocate,
  chunk,
  convert,
  CurrencyMismatchError,
  discount,
  divide,
  extractTax,
  fromMinor,
  instalments,
  multiply,
  percentage,
  round,
  roundToIncrement,
  money,
  RoundingError,
  schedule,
  toScale,
  type Money,
  type Remainder,
  type RoundingMode,
  type RoundingPolicy,
  type Tranche,
} from '../../src/fn.js';

type Row = Readonly<Record<string, unknown>>;

/** A table this runner checks row by row. */
export interface CheckedTable {
  /** the row fields that hold expected results (a corruption test changes them) */
  readonly expects: readonly string[];
  /** the mismatches in one row, described; `parameters` are the table's */
  checkRow(row: Row, index: number, parameters: Row): string[];
  /** checks on the table as a whole (that it has both throwing and returning rows, say) */
  checkTable?(rows: readonly Row[]): string[];
}

/**
 * A table whose rows an existing test file checks, with the comparison spec/README.md states for
 * the operation; the runner checks that the file exists and reads that vector file by name.
 */
export interface DelegatedTable {
  readonly runBy: string;
}

export type TableOperation = CheckedTable | DelegatedTable;

const FINANCE_ORACLE = 'test/finance.oracle.test.ts';
const EXCEL_ORACLE = 'test/excel.oracle.test.ts';
const EXCEL = 'test/excel.test.ts';

const eur = (minor: string): Money<'EUR'> => fromMinor(BigInt(minor), 'EUR');
const minors = (parts: Money<string>[]): string[] => parts.map((part) => String(part.minor));

const ROUNDING_MODES: RoundingMode[] = [
  'halfEven',
  'halfExpand',
  'halfTrunc',
  'halfCeil',
  'halfFloor',
  'expand',
  'trunc',
  'ceil',
  'floor',
  'unnecessary',
];

// --- allocation --------------------------------------------------------------------------------------

const REMAINDERS: Remainder[] = ['largest', 'first', 'last', 'toFirst', 'toLast'];

function checkAllocation(row: Row): string[] {
  const amountMinor = row['amount'] as string;
  const weights = row['weights'] as string[];
  const amount = fromMinor(BigInt(amountMinor), 'EUR');
  // number weights take the fast path when the products fit in a double; bigint and decimal-string
  // weights always take the bigint path
  const weightForms = {
    number: weights.map(Number),
    bigint: weights.map(BigInt),
    decimal: weights.map((weight) => `${weight}.0`),
  };

  const mismatches: string[] = [];
  for (const strategy of REMAINDERS) {
    const expected = (row[strategy] as string[]).join();
    for (const [form, formWeights] of Object.entries(weightForms)) {
      const parts = allocate(amount, formWeights, { remainder: strategy });
      const actual = parts.map((part) => String(part.minor)).join();
      if (actual !== expected) {
        mismatches.push(
          `${amountMinor} by [${weights}] ${strategy} (${form}): ${actual}, expected ${expected}`,
        );
      }
    }
  }
  return mismatches;
}

type InstalmentMode = 'first' | 'last' | 'toFirst' | 'toLast';

function checkInstalments(row: Row): string[] {
  const total = row['total'] as string;
  const count = row['count'] as number;
  const unit = row['unit'] as string;
  const mismatches: string[] = [];
  for (const mode of ['first', 'last', 'toFirst', 'toLast'] as InstalmentMode[]) {
    const parts = instalments(eur(total), count, { unit: eur(unit), remainder: mode });
    const actual = minors(parts).join();
    if (actual !== (row[mode] as string[]).join()) {
      mismatches.push(`${total} x${count} unit ${unit} ${mode}: ${actual}`);
    }
  }
  return mismatches;
}

function checkChunk(row: Row): string[] {
  const total = row['total'] as string;
  const max = row['max'] as string;
  const actual = minors(chunk(eur(total), eur(max))).join();
  return actual === (row['chunks'] as string[]).join() ? [] : [`${total} by ${max}: ${actual}`];
}

type TrancheRow = { amount: string } | { percent: string; cap?: string } | { rest: true };

function checkSchedule(row: Row): string[] {
  const rowTranches = row['tranches'] as TrancheRow[];
  const tranches: Tranche<'EUR'>[] = rowTranches.map((tranche) => {
    if ('amount' in tranche) {
      return { amount: eur(tranche.amount) };
    }
    if ('percent' in tranche) {
      return tranche.cap === undefined
        ? { percent: tranche.percent }
        : { percent: tranche.percent, cap: eur(tranche.cap) };
    }
    return { rest: true };
  });

  let actual: string;
  try {
    actual = minors(schedule(eur(row['total'] as string), tranches)).join();
  } catch (error) {
    if (!(error instanceof RangeError)) {
      throw error;
    }
    actual = 'throws';
  }
  const result = row['result'] as string[] | null;
  const expected = result === null ? 'throws' : result.join();
  if (actual === expected) {
    return [];
  }
  return [`${row['total']} ${JSON.stringify(rowTranches)}: ${actual}, expected ${expected}`];
}

function hasBothOutcomes(rows: readonly Row[], field: string): string[] {
  const throwing = rows.some((row) => row[field] === null);
  const returning = rows.some((row) => row[field] !== null);
  return throwing && returning ? [] : [`expected rows that throw and rows that return (${field})`];
}

// --- cash --------------------------------------------------------------------------------------------

function checkIncrement(row: Row): string[] {
  const amount = row['amount'] as string;
  const step = row['step'] as string;
  const mismatches: string[] = [];
  for (const mode of ROUNDING_MODES) {
    let actual: string | null;
    try {
      actual = String(roundToIncrement(eur(amount), eur(step), mode).minor);
    } catch (error) {
      if (!(error instanceof RoundingError)) {
        throw error;
      }
      actual = null;
    }
    if (actual !== row[mode]) {
      mismatches.push(`${amount} to ${step} ${mode}: ${actual}`);
    }
  }
  return mismatches;
}

// --- Excel's XNPV and XIRR -----------------------------------------------------------------------------

/** The rows' day numbers count from this date. */
const DAY_ZERO = Date.UTC(2001, 0, 1);
const dateOf = (day: number): string =>
  new Date(DAY_ZERO + day * 86_400_000).toISOString().slice(0, 10);

function flowsOf(row: Row): { values: Money[]; dates: string[] } {
  const currency = row['currency'] as string;
  return {
    values: (row['values'] as string[]).map((minor): Money => fromMinor(BigInt(minor), currency)),
    dates: (row['days'] as number[]).map(dateOf),
  };
}

const fraction = (value: Ratio): string => `${value.num}/${value.den}`;

/** The result, or null where it throws a RangeError. */
function attempt<T>(run: () => T): T | null {
  try {
    return run();
  } catch (error) {
    if (error instanceof RangeError) {
      return null;
    }
    throw error;
  }
}

function checkXnpv(row: Row, index: number): string[] {
  const { values, dates } = flowsOf(row);
  const [numerator, denominator] = row['rate'] as [string, string];
  const rate = ratio(BigInt(numerator), BigInt(denominator));
  const mismatches: string[] = [];

  const bounds = attempt(() =>
    xnpvBounds(rate, values, dates, { digits: row['digits'] as number }),
  );
  const actualBounds =
    bounds === null
      ? null
      : { lower: fraction(bounds.lower), upper: fraction(bounds.upper), exact: bounds.exact };
  if (JSON.stringify(actualBounds) !== JSON.stringify(row['bounds'])) {
    mismatches.push(`row ${index} bounds: ${JSON.stringify(actualBounds)}`);
  }

  const rounded = row['rounded'] as Partial<Record<RoundingMode, string | null>>;
  for (const [mode, want] of Object.entries(rounded)) {
    const result = attempt(() => xnpv(rate, values, dates, {}, mode as RoundingMode));
    const actual = result === null ? null : result.toMinor().toString();
    if (actual !== want) {
      mismatches.push(`row ${index} ${mode}: ${actual} != ${want}`);
    }
  }
  return mismatches;
}

function checkXirr(row: Row, index: number): string[] {
  const { values, dates } = flowsOf(row);
  const result = attempt(() => xirr(values, dates, { digits: row['digits'] as number }));
  const actual = result === null ? null : BigInt(result.lower.replace('.', '')).toString();
  return actual === row['lower'] ? [] : [`row ${index}: ${actual}, expected ${row['lower']}`];
}

// --- money in minor units, from Python's decimal -----------------------------------------------------

/** The amount in minor units at its own scale. */
const minorOf = (amount: Money): string => amount.toScaledUnits().toString();

/** One minor.* operation: ducat's results by field name, compared exactly with the row's. */
function minorOperation(
  expects: readonly string[],
  compute: (amount: Money, row: Row) => Record<string, string>,
): CheckedTable {
  return {
    expects,
    checkRow(row: Row): string[] {
      const amount = fromMinor(BigInt(row['minor'] as string), row['currency'] as string);
      const actual = compute(amount, row);
      const differs = Object.entries(actual).some(([field, value]) => row[field] !== value);
      return differs ? [`${JSON.stringify(row)} -> got ${JSON.stringify(actual)}`] : [];
    },
  };
}

const modeOf = (row: Row) => row['mode'] as RoundingMode;

// --- exact amounts and rates, from Python's fractions ------------------------------------------------

/** An exact value as the spec writes a rational: reduced `num/den`, or the integer alone. */
function rationalOf(num: bigint, den: bigint): string {
  return den === 1n ? String(num) : `${num}/${den}`;
}

const exactText = (amount: ExactMoney<string>) => rationalOf(amount.num, amount.den);

/** A table whose rows are compared field by field, as text; `null` stands for a RoundingError. */
function exactOperation(
  expects: readonly string[],
  compute: (row: Row) => Record<string, string | null>,
): CheckedTable {
  return {
    expects,
    checkRow(row: Row): string[] {
      const actual = compute(row);
      const differs = Object.entries(actual).some(([field, value]) => row[field] !== value);
      return differs ? [`${JSON.stringify(row)} -> got ${JSON.stringify(actual)}`] : [];
    },
  };
}

/** The money's decimal, or null for a RoundingError (no finite decimal form). */
function decimalOrNull(build: () => Money<string>): string | null {
  try {
    return build().toDecimal();
  } catch (error) {
    if (error instanceof RoundingError) {
      return null;
    }
    throw error;
  }
}

/** The chain of rates along `via`: rates[i] takes via[i] to via[i + 1]. */
function chainOf(row: Row): Rate<string, string> {
  const via = row['via'] as string[];
  const rates = (row['rates'] as string[]).map((rate, index) =>
    exchangeRate(via[index]!, via[index + 1]!, rate),
  );
  return rates.slice(1).reduce((chain, next) => chain.andThen(next), rates[0]!);
}
const text = (row: Row, field: string) => row[field] as string;

// --- rounding policies, pricing and math, from Python's fractions ------------------------------------

/** A decimal in major units as Money at the scale its fraction digits give ('12.340' is scale 3). */
function moneyOf(amount: string, currency: string): Money<string> {
  const [whole, places = ''] = amount.split('.');
  return fromMinor(BigInt(`${whole}${places}`), currency, places.length);
}

function policyOf(row: Row): RoundingPolicy {
  const options = row['policy'] as {
    scale?: number;
    increment: number;
    rounding: RoundingMode;
    currency?: string;
  };
  return roundingPolicy(options);
}

/** The result, or null where it throws an error of `kind` (the spec's null for that kind). */
function orNull<T>(kind: new (...args: never[]) => Error, run: () => T): T | null {
  try {
    return run();
  } catch (error) {
    if (error instanceof kind) {
      return null;
    }
    throw error;
  }
}

/** A table whose rows are compared field by field as JSON text. */
function fieldsOperation(
  expects: readonly string[],
  compute: (row: Row) => Record<string, unknown>,
): CheckedTable {
  return {
    expects,
    checkRow(row: Row): string[] {
      const actual = compute(row);
      const differs = Object.entries(actual).some(
        ([field, value]) => JSON.stringify(row[field]) !== JSON.stringify(value),
      );
      return differs ? [`${JSON.stringify(row)} -> got ${JSON.stringify(actual)}`] : [];
    },
  };
}

const amountOf = (row: Row, field = 'amount') => moneyOf(text(row, field), text(row, 'currency'));
const byPolicy = (run: () => Money<string>) =>
  orNull(CurrencyMismatchError, () => run().toDecimal());
const ratioText = ({ num, den }: Ratio) => rationalOf(num, den);

function checkTiered(row: Row): Record<string, unknown> {
  const currency = text(row, 'currency');
  const tiers = (row['tiers'] as Row[]).map((tier): PriceTier<string> => {
    const priced: { upTo: string | null; unitAmount?: Money; flatAmount?: Money } = {
      upTo: tier['upTo'] as string | null,
    };
    if (tier['unitAmount'] !== undefined) {
      priced.unitAmount = moneyOf(tier['unitAmount'] as string, currency);
    }
    if (tier['flatAmount'] !== undefined) {
      priced.flatAmount = moneyOf(tier['flatAmount'] as string, currency);
    }
    return priced;
  });
  const result = orNull(RangeError, () =>
    tieredPrice(text(row, 'quantity'), {
      mode: row['mode'] as TiersMode,
      tiers,
      rounding: row['rounding'] as RoundingMode,
      ...(row['beyondLastTier'] === undefined
        ? {}
        : { beyondLastTier: row['beyondLastTier'] as 'throw' | 'cap' }),
      ...(row['chargeQuantity'] === undefined
        ? {}
        : { chargeQuantity: row['chargeQuantity'] as string }),
    }),
  );
  if (result === null) {
    return { total: null, exact: null, lines: null };
  }
  return {
    total: String(result.total.minor),
    exact: exactText(result.exact),
    lines: result.lines.map((line) => ({
      tier: line.tier,
      quantity: line.quantity,
      exact: exactText(line.exact),
      amount: String(line.amount.minor),
    })),
  };
}

// --- currency data and cash rules, from data/ ---------------------------------------------------------

/**
 * CLDR's cash fractions, which ducat reads only in test/cash-cldr.test.ts (to check its cash rules
 * against them) and doesn't expose: the `cldr` field of `currency.figures` is held to the data file
 * itself, the one field here that doesn't exercise ducat.
 */
const CLDR_CASH = JSON.parse(
  readFileSync(new URL('../../data/cldr-cash.json', import.meta.url), 'utf8'),
).currencies as Record<string, unknown>;

function territoryOptions(row: Row): TerritoryOptions {
  return {
    ...(row['on'] === undefined ? {} : { on: row['on'] as string }),
    ...(row['includeNonTender'] === undefined
      ? {}
      : { includeNonTender: row['includeNonTender'] as boolean }),
  };
}

function cashOptions(row: Row): CashRoundOptions {
  return {
    ...(row['country'] === undefined ? {} : { country: row['country'] as string }),
    ...(row['rounding'] === undefined ? {} : { rounding: row['rounding'] as RoundingMode }),
    ...(row['includeUnverified'] === undefined
      ? {}
      : { includeUnverified: row['includeUnverified'] as boolean }),
  };
}

let cryptoDefined = false;

/** The crypto codes, registered once (no other table uses them). */
function withCrypto(): void {
  if (!cryptoDefined) {
    defineCryptoCurrencies();
    cryptoDefined = true;
  }
}

// --- payment processors, from data/ --------------------------------------------------------------------

let historicDefined = false;

/** The historic codes some processors still list (Braintree's HRK, Stripe's ANG), registered once. */
function withHistoric(): void {
  if (!historicDefined) {
    defineHistoricCurrencies();
    historicDefined = true;
  }
}

const PROCESSOR_EXPONENT: Record<string, (currency: string) => number> = {
  stripe: stripeExponent,
  adyen: adyenExponent,
  checkout: checkoutExponent,
  paypal: paypalExponent,
  braintree: braintreeExponent,
  klarna: klarnaExponent,
};

/** The error kind the spec names for an error ducat throws (RoundingError is a RangeError). */
function errorKind(error: unknown): string {
  if (error instanceof RoundingError) {
    return 'rounding';
  }
  if (error instanceof SyntaxError) {
    return 'syntax';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  throw error;
}

function toWire(row: Row): string | number {
  const amount = moneyOf(text(row, 'amount'), text(row, 'currency'));
  const rounding = (row['rounding'] as RoundingMode | undefined) ?? 'unnecessary';
  switch (text(row, 'processor')) {
    case 'stripe':
      return toStripeAmount(amount, { payout: row['payout'] === true, rounding });
    case 'adyen':
      return toAdyen(amount, rounding).value;
    case 'checkout':
      return toCheckoutAmount(amount, { standalone: row['standalone'] === true, rounding });
    case 'paypal':
      return toPayPalValue(amount, { rounding });
    case 'braintree':
      return toBraintree(amount, { rounding });
    default:
      return toKlarna(amount, { rounding });
  }
}

function fromWire(row: Row): Money<string> {
  const [currency, wire] = [text(row, 'currency'), text(row, 'wire')];
  switch (text(row, 'processor')) {
    case 'stripe':
      return fromStripe(BigInt(wire), currency);
    case 'adyen':
      return fromAdyen({ value: BigInt(wire), currency });
    case 'checkout':
      return fromCheckout(BigInt(wire), currency);
    case 'paypal':
      return fromPayPal({ currency_code: currency, value: wire });
    case 'braintree':
      return fromBraintree(wire, currency);
    default:
      return fromKlarna(BigInt(wire), currency);
  }
}

// --- rate metadata, providers and bags, from the convert reference ------------------------------

interface RateSpec {
  from: string;
  to: string;
  rate: string;
  info?: RateInfo;
}

const rateOfSpec = (spec: RateSpec): Rate => exchangeRate(spec.from, spec.to, spec.rate, spec.info);

/** The outcome the spec names for an error ducat throws. */
function outcome(error: unknown): string {
  if (error instanceof RateUnavailableError) {
    return 'unavailable';
  }
  if (error instanceof RateExpiredError) {
    return 'expired';
  }
  if (error instanceof RoundingError) {
    return 'rounding';
  }
  if (error instanceof CurrencyMismatchError) {
    return 'mismatch';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  throw error;
}

/** `fields` on success, or every one of `nulls` null with the error's outcome. */
function attemptOutcome(
  nulls: readonly string[],
  run: () => Record<string, unknown>,
): Record<string, unknown> {
  try {
    return { ...run(), error: null };
  } catch (error) {
    return { ...Object.fromEntries(nulls.map((field) => [field, null])), error: outcome(error) };
  }
}

function tableOf(spec: Row): ReturnType<typeof rateTable> {
  if (spec['list'] !== undefined) {
    return rateTable((spec['list'] as RateSpec[]).map(rateOfSpec));
  }
  const { rates, ...header } = spec['table'] as Row & { rates: [string, unknown][] };
  const entries = rates.map(([code, entry]) => [
    code,
    entry !== null && typeof entry === 'object' ? rateOfSpec(entry as RateSpec) : entry,
  ]);
  return rateTable({ ...header, rates: Object.fromEntries(entries) } as RateTableSpec);
}

function providerOf(spec: Row): RateProvider {
  if (spec['table'] !== undefined || spec['list'] !== undefined) {
    return tableOf(spec);
  }
  if (spec['identity'] === true) {
    return identity();
  }
  if (spec['chain'] !== undefined) {
    return chainProviders(...(spec['chain'] as Row[]).map(providerOf));
  }
  if (spec['reversed'] !== undefined) {
    return reversed(providerOf(spec['reversed'] as Row));
  }
  return viaBase(text(spec, 'via'), providerOf(spec['of'] as Row));
}

const asOfQuery = (row: Row) =>
  row['asOf'] === undefined ? undefined : { asOf: text(row, 'asOf') };

const itemsOf = (row: Row) =>
  (row['items'] as [string, string][]).map(([amount, currency]) => moneyOf(amount, currency));

function derive(row: Row): RateJSON {
  let rate = rateOfSpec(row['rate'] as RateSpec);
  for (const step of row['steps'] as Row[]) {
    switch (step['op']) {
      case 'inverse':
        rate = rate.inverse();
        break;
      case 'andThen':
        rate = rate.andThen(rateOfSpec(step['rate'] as RateSpec));
        break;
      case 'withMargin':
        rate = rate.withMargin(text(step, 'margin'));
        break;
      default:
        rate = rate.round(step['places'] as number, step['rounding'] as RoundingMode);
    }
  }
  return rate.toJSON();
}

/**
 * Runs `run` with the clock fixed at `now`: `new Date()` and `Date.now()` give that instant. A
 * `Date` subclass rather than vitest's fake timers, which `bun test` doesn't support the same way,
 * so the rows run alike on Node, Bun and Deno. ducat reads the clock only through `new Date()`.
 */
function atClock<T>(now: string, run: () => T): T {
  const RealDate = globalThis.Date;
  const fixed = new RealDate(now).getTime();
  class FixedDate extends RealDate {
    constructor(value?: number | string | Date) {
      super(value === undefined ? fixed : value);
    }
    static override now(): number {
      return fixed;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  try {
    return run();
  } finally {
    globalThis.Date = RealDate;
  }
}

/** A conversion with strictValidity, with the clock at the row's `now`. */
function strictConvert(row: Row): string {
  const rate = rateOfSpec(row['rate'] as RateSpec);
  const amount = moneyOf(text(row, 'amount'), rate.from);
  const rounding = row['rounding'] as RoundingMode;
  return atClock(text(row, 'now'), () =>
    rate.convert(amount, rounding, { strictValidity: true }).toDecimal(),
  );
}

// --- rate sources, from spec/fixtures ------------------------------------------------------------

const fixtureText = (path: string) =>
  readFileSync(new URL(`../../spec/fixtures/${path}`, import.meta.url), 'utf8');

const sourceText = (row: Row) =>
  row['fixture'] === undefined ? text(row, 'text') : fixtureText(text(row, 'fixture'));

const SOURCE_PARSERS: Record<string, (input: string, options: never) => RateTable[]> = {
  ecbXml: parseEcbXml,
  ecbCsv: parseEcbCsv,
  ecbSdmx: parseEcbSdmxCsv,
  boc: parseBankOfCanadaJson,
  fed: (input) => parseFedH10Csv(input),
  boe: parseBankOfEnglandCsv,
  hmrc: parseHmrcMonthlyCsv,
};

/** The row's file through its parser, with its options (`decimals` as pairs, or from a file). */
function parseSource(row: Row): RateTable[] {
  const options: Record<string, unknown> = { ...(row['options'] as Row | undefined) };
  if (options['decimalsFrom'] !== undefined) {
    options['decimals'] = parseEcbSdmxDecimals(fixtureText(options['decimalsFrom'] as string));
    delete options['decimalsFrom'];
  } else if (Array.isArray(options['decimals'])) {
    options['decimals'] = Object.fromEntries(options['decimals'] as [string, number][]);
  }
  return SOURCE_PARSERS[text(row, 'parser')]!(sourceText(row), options as never);
}

function tableJson(table: RateTable): Record<string, unknown> {
  const json: Record<string, unknown> = { base: table.base };
  for (const key of ['asOf', 'availableAt', 'validUntil'] as const) {
    if (table[key] !== undefined) {
      json[key] = table[key];
    }
  }
  json['missing'] = table.missing ?? [];
  json['rates'] = table.rates.map((rate) => rate.toJSON());
  return json;
}

/** The kind the spec names for a parser's error. */
function parseOutcome(error: unknown): string {
  if (error instanceof SyntaxError) {
    return 'syntax';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  throw error;
}

function attemptParse(
  nulls: readonly string[],
  run: () => Record<string, unknown>,
): Record<string, unknown> {
  try {
    return { ...run(), error: null };
  } catch (error) {
    return {
      ...Object.fromEntries(nulls.map((field) => [field, null])),
      error: parseOutcome(error),
    };
  }
}

interface StripeRow {
  amount: number;
  currency: string;
  exchange_rate?: string | null;
  created?: number;
}

const stripeTransaction = (row: Row) => {
  const { exchange_rate: rate, ...rest } = row['transaction'] as StripeRow;
  return { ...rest, exchange_rate: rate === undefined || rate === null ? null : Number(rate) };
};

// --- wire formats ------------------------------------------------------------------------------

/** The kind the spec names for a wire error (RoundingError is a RangeError, so it comes first). */
function wireOutcome(error: unknown): string {
  if (error instanceof RoundingError) {
    return 'rounding';
  }
  if (error instanceof SyntaxError) {
    return 'syntax';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  throw error;
}

function wireOperation(field: string, run: (row: Row) => unknown): TableOperation {
  return fieldsOperation([field, 'error'], (row) => {
    withHistoric();
    try {
      return { [field]: run(row), error: null };
    } catch (error) {
      return { [field]: null, error: wireOutcome(error) };
    }
  });
}

const wireMoney = (row: Row) => moneyOf(text(row, 'amount'), text(row, 'currency'));
const wireRounding = (row: Row) => (row['rounding'] as RoundingMode | undefined) ?? 'unnecessary';
const readOptions = (row: Row) => row['options'] as WireReadOptions | undefined;

const WIRE_OPERATIONS: Record<string, TableOperation> = {
  'wire.toGoogle': wireOperation('wire', (row) => toGoogleMoney(wireMoney(row), wireRounding(row))),
  'wire.fromGoogle': wireOperation('amount', (row) =>
    fromGoogleMoney(row['wire'] as never, readOptions(row)).toDecimal(),
  ),
  'wire.toIso20022': wireOperation('wire', (row) =>
    toIso20022Amount(
      wireMoney(row),
      wireRounding(row),
      row['writeScale'] === undefined ? undefined : { scale: row['writeScale'] as number },
    ),
  ),
  'wire.fromIso20022': wireOperation('amount', (row) =>
    fromIso20022Amount(row['wire'] as never, readOptions(row)).toDecimal(),
  ),
  'wire.toMinorUnits': wireOperation('wire', (row) =>
    toMinorUnits(wireMoney(row), wireRounding(row)),
  ),
  'wire.fromMinorUnits': wireOperation('amount', (row) =>
    fromMinorUnits(row['wire'] as never).toDecimal(),
  ),
  'wire.toDinero': wireOperation('wire', (row) => toDineroObject(wireMoney(row))),
  'wire.fromDinero': wireOperation('amount', (row) =>
    fromDineroObject(row['wire'] as never).toDecimal(),
  ),
};

/** The kind the spec names for a money JSON column's error. */
function moneyJsonOutcome(error: unknown): string {
  if (error instanceof CurrencyMismatchError) {
    return 'currency-mismatch';
  }
  if (error instanceof TypeError) {
    return 'type';
  }
  return wireOutcome(error);
}

const columnOf = (row: Row) => row['column'] as string | undefined;

/** moneyJson's writer and reader (src/sql.ts), on a TEXT column's value. */
const MONEY_JSON_OPERATIONS: Record<string, TableOperation> = {
  'wire.toMoneyJson': fieldsOperation(['wire', 'error'], (row) => {
    try {
      return { wire: jsonToDriver(wireMoney(row), columnOf(row)), error: null };
    } catch (error) {
      return { wire: null, error: moneyJsonOutcome(error) };
    }
  }),
  'wire.fromMoneyJson': fieldsOperation(['amount', 'currency', 'error'], (row) => {
    try {
      const read = jsonFromDriver(text(row, 'wire'), columnOf(row));
      return { amount: read.toDecimal(), currency: read.currency, error: null };
    } catch (error) {
      return { amount: null, currency: null, error: moneyJsonOutcome(error) };
    }
  }),
};

// --- format and parse ---------------------------------------------------------------------------

/** The kind the spec names for a format or parse error (RoundingError is a RangeError). */
function intlOutcome(error: unknown): string {
  if (error instanceof RoundingError) {
    return 'rounding';
  }
  if (error instanceof SyntaxError) {
    return 'syntax';
  }
  if (error instanceof TypeError) {
    return 'type';
  }
  if (error instanceof RangeError) {
    return 'range';
  }
  throw error;
}

function intlOperation(
  fields: readonly string[],
  run: (row: Row) => Record<string, unknown>,
): TableOperation {
  return fieldsOperation([...fields, 'error'], (row) => {
    try {
      return { ...run(row), error: null };
    } catch (error) {
      return {
        ...Object.fromEntries(fields.map((field) => [field, null])),
        error: intlOutcome(error),
      };
    }
  });
}

const FORMAT_OPERATIONS: Record<string, TableOperation> = {
  'format.money': intlOperation(['text', 'parts'], (row) => {
    const amount = wireMoney(row);
    const options = row['options'] as FormatOptions | undefined;
    const locale = text(row, 'locale');
    return {
      text: format(amount, locale, options),
      parts: formatToParts(amount, locale, options),
    };
  }),
  'parse.money': intlOperation(['amount'], (row) => ({
    amount: parse(
      text(row, 'input'),
      text(row, 'currency'),
      text(row, 'locale'),
      row['options'] as ParseOptions | undefined,
    ).toDecimal(),
  })),
  'parse.detect': intlOperation(['money'], (row) => {
    const found = parseMoney(
      text(row, 'input'),
      text(row, 'locale'),
      row['options'] as ParseMoneyOptions | undefined,
    );
    return { money: { amount: found.toDecimal(), currency: found.currency } };
  }),
};

const SOURCE_OPERATIONS: Record<string, TableOperation> = {
  'source.parse': fieldsOperation(['days', 'error'], (row) =>
    attemptParse(['days'], () => ({ days: parseSource(row).map((table) => table.asOf) })),
  ),
  'source.table': fieldsOperation(['table'], (row) => ({
    table: tableJson(parseSource(row)[row['index'] as number]!),
  })),
  'source.sdmxDecimals': fieldsOperation(['decimals', 'error'], (row) =>
    attemptParse(['decimals'], () => ({
      decimals: Object.entries(parseEcbSdmxDecimals(sourceText(row))),
    })),
  ),
  'history.fromQuote': fieldsOperation(['rate', 'error'], (row) =>
    attemptParse(['rate'], () => ({
      rate: rateFromQuote(
        text(row, 'from'),
        text(row, 'to'),
        row['quote'] as RateQuote,
        row['info'] as RateInfo | undefined,
      ).toJSON(),
    })),
  ),
  'history.lookup': fieldsOperation(['rate', 'skipped'], (row) => {
    const options = row['lookback'] === undefined ? {} : { lookback: row['lookback'] as number };
    const history = rateHistory(parseSource(row['tables'] as Row), options);
    const found = history.lookup(text(row, 'from'), text(row, 'to'), asOfQuery(row));
    return {
      rate: found.rate?.toJSON() ?? null,
      skipped: found.skipped.map((fallback) => [fallback.day, fallback.reason]),
    };
  }),
  'fx.stripeRate': fieldsOperation(['rate', 'error'], (row) =>
    attemptParse(['rate'], () => ({
      rate: stripeRate(text(row, 'from'), stripeTransaction(row))?.toJSON() ?? null,
    })),
  ),
  'fx.stripeImplied': fieldsOperation(['rate', 'error'], (row) =>
    attemptParse(['rate'], () => ({
      rate: stripeImpliedRate(
        moneyOf(text(row, 'amount'), text(row, 'currency')),
        stripeTransaction(row),
      ).toJSON(),
    })),
  ),
  'fx.adyenRate': fieldsOperation(['rate'], (row) => ({
    rate: adyenRate(row['row'] as AdyenSettlementRow)?.toJSON() ?? null,
  })),
};

const RATE_OPERATIONS: Record<string, TableOperation> = {
  'rate.derive': fieldsOperation(['json', 'error'], (row) =>
    attemptOutcome(['json'], () => ({ json: derive(row) })),
  ),
  'rate.validity': fieldsOperation(['expired', 'available'], (row) => {
    const info: { availableAt?: string; validUntil?: string } = {};
    if (row['availableAt'] !== undefined) {
      info.availableAt = text(row, 'availableAt');
    }
    if (row['validUntil'] !== undefined) {
      info.validUntil = text(row, 'validUntil');
    }
    const rate = exchangeRate('EUR', 'USD', '1.1', info);
    const at = text(row, 'at');
    return { expired: rate.isExpired(at), available: rate.isAvailable(at) };
  }),
  'rate.fromJSON': fieldsOperation(['want', 'error'], (row) =>
    attemptOutcome(['want'], () => ({ want: rateFromJSON(row['json'] as RateJSON).toJSON() })),
  ),
  'rate.strictConvert': fieldsOperation(['want', 'error'], (row) =>
    attemptOutcome(['want'], () => ({ want: strictConvert(row) })),
  ),
  'provider.table': fieldsOperation(['header', 'pairs', 'error'], (row) =>
    attemptOutcome(['header', 'pairs'], () => {
      const table = tableOf(row);
      const header: Record<string, unknown> = {};
      for (const key of ['base', 'asOf', 'availableAt', 'validUntil', 'missing'] as const) {
        if (table[key] !== undefined) {
          header[key] = table[key];
        }
      }
      return { header, pairs: table.rates.map((rate) => `${rate.from}/${rate.to}`) };
    }),
  ),
  'provider.rate': fieldsOperation(['rate', 'error'], (row) =>
    attemptOutcome(['rate'], () => ({
      rate: rateOf(
        providerOf(row['provider'] as Row),
        text(row, 'from'),
        text(row, 'to'),
        asOfQuery(row),
      ).toJSON(),
    })),
  ),
  'provider.convert': fieldsOperation(['want', 'error'], (row) =>
    attemptOutcome(['want'], () => {
      const options: { asOf?: string; scale?: number } = {};
      if (row['asOf'] !== undefined) {
        options.asOf = text(row, 'asOf');
      }
      if (row['resultScale'] !== undefined) {
        options.scale = row['resultScale'] as number;
      }
      const amount = moneyOf(text(row, 'amount'), text(row, 'currency'));
      const provider = providerOf(row['provider'] as Row);
      const rounding = row['rounding'] as RoundingMode;
      return { want: convert(amount, text(row, 'to'), provider, rounding, options).toDecimal() };
    }),
  ),
  'bag.total': fieldsOperation(['totals', 'exact', 'total', 'error'], (row) => {
    const held = bag(...itemsOf(row));
    const totals = held.values().map((money) => [money.currency, money.toDecimal()]);
    const provider = providerOf(row['provider'] as Row);
    const to = text(row, 'to');
    const options: { asOf?: string; scale?: number } = {};
    if (row['asOf'] !== undefined) {
      options.asOf = text(row, 'asOf');
    }
    if (row['resultScale'] !== undefined) {
      options.scale = row['resultScale'] as number;
    }
    return {
      totals,
      ...attemptOutcome(['exact', 'total'], () => ({
        exact: exactText(held.exactTotal(to, provider, options)),
        total: held.total(to, provider, row['rounding'] as RoundingMode, options).toDecimal(),
      })),
    };
  }),
  'bag.sort': fieldsOperation(['order', 'error'], (row) =>
    attemptOutcome(['order'], () => {
      const items = itemsOf(row);
      const options: { base: string; asOf?: string } = { base: text(row, 'base') };
      if (row['asOf'] !== undefined) {
        options.asOf = text(row, 'asOf');
      }
      const sorted = sortByValue(items, providerOf(row['provider'] as Row), options);
      return { order: sorted.map((money) => items.indexOf(money)) };
    }),
  ),
};

// --- spelling out numbers, from ICU ------------------------------------------------------------------

const SPELLOUT_RULES: Record<string, SpelloutRules> = {
  en: english,
  de: german,
  fr: french,
  es: spanish,
  it: italian,
  pt: portuguese,
  nl: dutch,
};

function checkSpellOut(row: Row, _index: number, parameters: Row): string[] {
  const locale = parameters['locale'] as string;
  const ruleSet = parameters['ruleSet'] as string;
  const number = row['number'] as string;
  const actual = spellOut(BigInt(number), SPELLOUT_RULES[locale]!, ruleSet);
  return actual === row['words'] ? [] : [`${locale} ${ruleSet} ${number}: ${actual}`];
}

// --- the ledger's journal, from a model in Python ----------------------------------------------------

// an exact amount of a row, in the form a transaction's JSON writes a residual's
function ledgerExact(value: unknown): ExactMoney {
  const { amount, currency } = value as { amount: string; currency: string };
  const [num, den] = /^-?\d+\/[1-9]\d*$/.test(amount) ? amount.split('/') : [];
  if (num === undefined || den === undefined) {
    throw new RangeError(`no exact amount: ${amount}`);
  }
  return exact(fromMinor(BigInt(num), currency, 0)).divide(BigInt(den));
}

// Money of a row's JSON, at the decimals written or the currency's exponent; other shapes go through
function ledgerMoney(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const { amount, currency } = value as { amount?: unknown; currency?: unknown };
  if (typeof amount !== 'string' || typeof currency !== 'string') {
    return value;
  }
  const scale = Math.max(currencyExponent(currency), amount.split('.')[1]?.length ?? 0);
  return money(amount, currency, { scale });
}

// a row's chart with each floor's amounts built
function ledgerChart(value: unknown): Parameters<typeof checkCommit>[2] {
  if (value === undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(value as Row).map(([name, entry]) => {
      const { floor } = entry as { floor?: unknown };
      return [
        name,
        Array.isArray(floor) ? { ...(entry as Row), floor: floor.map(ledgerMoney) } : entry,
      ];
    }),
  ) as Parameters<typeof checkCommit>[2];
}

// what stands before a commit, with each amount built
function ledgerAvailable(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item: unknown) =>
        typeof item === 'object' && item !== null && 'amount' in item
          ? { ...item, amount: ledgerMoney(item.amount) }
          : item,
      )
    : value;
}

// what a row expects or found, with each amount built; other shapes go through as they are
function ledgerEntries(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item: unknown) =>
        typeof item === 'object' && item !== null && 'amount' in item
          ? { ...item, amount: ledgerExact(item.amount) }
          : item,
      )
    : value;
}

function ledgerExpect(value: unknown): Expectations | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const expect = value as Row;
  return (
    'carried' in expect ? { ...expect, carried: ledgerEntries(expect['carried']) } : expect
  ) as Expectations;
}

const noteText = ({ num, den }: ExactMoney) => `${num}/${den}`;

/** What a call returns, or the error it throws as the spec names it. */
function ledgerOutcome<T>(call: () => T): T | { error: string } {
  try {
    return call();
  } catch (error) {
    if (error instanceof LedgerConflictError) {
      return { error: error.reason };
    }
    if (error instanceof TypeError || error instanceof RangeError) {
      return { error: error instanceof TypeError ? 'type' : 'range' };
    }
    throw error;
  }
}

const specMoney = (amount: Money) => ({ ...amount.toJSON(), scale: amount.scale });

function journalResults(books: Journal, row: Row): Row {
  const queries = row['balanceQueries'] as readonly Row[];
  return {
    stored: books.transactions().map((entry) => entry.id),
    keys: books.transactions().map((entry) => entry.key ?? entry.id),
    // what get() finds by each of the model's keys
    found: (row['keys'] as readonly string[]).map((key) => books.get(key)?.id),
    lastRecorded: books.lastRecorded() ?? null,
    balances: queries.map(({ account, ...at }) =>
      ledgerOutcome(() =>
        books
          .balance(account as string, at)
          .values()
          .map(specMoney),
      ),
    ),
    ...(row['carryingQueries'] === undefined
      ? {}
      : {
          carrying: (row['carryingQueries'] as readonly Row[]).map(({ account, currency, at }) =>
            ledgerOutcome(() => {
              const bounds = at as Parameters<Journal['carrying']>[2];
              const sums = books.carrying(account as string, currency as string, bounds);
              return sums === undefined
                ? null
                : { quantity: specMoney(sums.quantity), book: specMoney(sums.book) };
            }),
          ),
        }),
    ...(row['carriedQueries'] === undefined
      ? {}
      : {
          carried: (row['carriedQueries'] as readonly Row[]).map(({ on, account, currency }) =>
            ledgerOutcome(() =>
              noteText(books.carried(on as string, account as string, currency as string)),
            ),
          ),
        }),
    trialBalances: (row['trialQueries'] as readonly Row[]).map((at) =>
      ledgerOutcome(() => {
        const { rows, totals } = books.trialBalance(at);
        const columns = <T extends { debit: Money; credit: Money }>(line: T) => ({
          ...line,
          debit: specMoney(line.debit),
          credit: specMoney(line.credit),
        });
        return { rows: rows.map(columns), totals: totals.map(columns) };
      }),
    ),
  };
}

function provenanceResults(books: Journal, row: Row): Row {
  if (row['provenanceQueries'] === undefined) {
    return {};
  }
  return {
    provenance: (row['provenanceQueries'] as readonly string[]).map((id) =>
      ledgerOutcome(() =>
        provenance(books, id).map((step) => ({
          output: specOutput(step.output),
          transaction: step.transaction.id,
          inputs: [...step.inputs],
        })),
      ),
    ),
  };
}

const specOutput = (output: Output) => ({
  ...output,
  amount: specMoney(output.amount),
  ...(output.book === undefined ? {} : { book: specMoney(output.book) }),
});

// what is available in each account asked for, the open holds at each pair of bounds and what is
// unspent
function journalStep(books: Journal, row: Row): Row {
  return {
    available: (row['availableQueries'] as readonly string[]).map((account) =>
      ledgerOutcome(() => books.available(account).values().map(specMoney)),
    ),
    holds: (row['holdsQueries'] as readonly Row[]).map((at) =>
      ledgerOutcome(() => books.holds(at).map((entry) => entry.id)),
    ),
    ...(row['unspentQueries'] === undefined
      ? {}
      : {
          unspent: (row['unspentQueries'] as readonly Row[]).map(({ account, currency }) =>
            ledgerOutcome(() =>
              books.unspent(account as string, currency as string | undefined).map(specOutput),
            ),
          ),
        }),
  };
}

function checkJournal(row: Row): string[] {
  const chart = ledgerChart(row['chart']);
  const history = (row['history'] as readonly unknown[] | undefined)?.map((json) =>
    transactionFromJSON(json),
  );
  const options = {
    ...(chart && { chart }),
    ...(row['book'] === undefined ? {} : { book: row['book'] as string }),
  };
  const books = journal({ ...options, ...(history && { history }) });
  const returned: (string | null)[] = [];
  const steps: Row[] = [];
  const stepped = row['steps'] !== undefined;
  const expects = (row['expects'] ?? []) as readonly unknown[];
  const outcomes = (row['post'] as readonly unknown[]).map((json, index) => {
    const posted = ledgerOutcome(() =>
      books.post(transactionFromJSON(json), ledgerExpect(expects[index])),
    );
    if (stepped) {
      steps.push(journalStep(books, row));
    }
    if ('error' in posted) {
      returned.push(null);
      return posted.error;
    }
    returned.push(posted.transaction.id);
    // what is returned is what is stored, for a duplicate too
    if (books.byId(posted.transaction.id) !== posted.transaction) {
      return 'not the stored transaction';
    }
    return posted.duplicate ? 'duplicate' : 'stored';
  });
  const replayed = journal({ ...options, history: books.transactions() });
  const expected: Row = {
    ...row,
    found: row['stored'],
    // a replay ends where the journal did
    last: (row['steps'] as readonly Row[] | undefined)?.at(-1),
  };
  const results: [string, Row][] = [
    [
      '',
      {
        outcomes,
        returned,
        ...(stepped ? { steps } : {}),
        ...journalResults(books, row),
        ...provenanceResults(books, row),
      },
    ],
    [
      'replayed: ',
      {
        ...(stepped ? { last: journalStep(replayed, row) } : {}),
        ...journalResults(replayed, row),
        ...provenanceResults(replayed, row),
      },
    ],
  ];
  return results.flatMap(([prefix, result]) =>
    Object.entries(result)
      .filter(([field, value]) => !isDeepStrictEqual(value, expected[field]))
      .map(
        ([field, value]) =>
          `${prefix}${String(row['description'])}: ${field} ${JSON.stringify(value)}`,
      ),
  );
}

// the found transactions of a row are JSON, which is how a store holds them
function checkCommitRow(row: Row): string[] {
  const { lastRecorded, carried, supports, available, outputs, book, ...stored } = row[
    'found'
  ] as Row;
  const decided = ledgerOutcome(() => {
    const found = Object.fromEntries(
      Object.entries(stored).map(([name, json]) => [name, transactionFromJSON(json)]),
    );
    return checkCommit(
      transactionFromJSON(row['transaction']),
      {
        ...found,
        ...(lastRecorded === undefined ? {} : { lastRecorded: lastRecorded as string }),
        ...(carried === undefined ? {} : { carried: ledgerEntries(carried) as Carried[] }),
        ...(supports === undefined ? {} : { supports: supports as ('residuals' | 'rates')[] }),
        ...(available === undefined ? {} : { available: ledgerAvailable(available) as never }),
        ...(outputs === undefined ? {} : { outputs: ledgerFoundOutputs(outputs) as never }),
        ...(book === undefined ? {} : { book: book as string }),
      },
      ledgerChart(row['chart']),
      ledgerExpect(row['expect']),
    );
  });
  const result = typeof decided === 'string' ? decided : decided.error;
  return result === row['result'] ? [] : [`${String(row['description'])}: ${result}`];
}

// an output's JSON holds Money's, at the decimals written
function ledgerOutput(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('amount' in value)) {
    return value;
  }
  return {
    ...value,
    amount: ledgerMoney(value.amount),
    ...('book' in value ? { book: ledgerMoney(value.book) } : {}),
  };
}

function ledgerFoundOutputs(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item: Row) =>
        'output' in item ? { ...item, output: ledgerOutput(item['output']) } : item,
      )
    : value;
}

const ledgerList = (value: unknown) => (Array.isArray(value) ? value.map(ledgerOutput) : value);

// a row's fields of buy() or sell(), with its Money and its lots built
function ledgerBuilder(value: unknown): Row {
  const fields = { ...(value as Row) };
  for (const name of ['amount', 'cost', 'proceeds']) {
    if (name in fields) {
      fields[name] = ledgerMoney(fields[name]);
    }
  }
  if ('lots' in fields) {
    fields['lots'] = ledgerList(fields['lots']);
  }
  return fields;
}

function checkBuyRow(row: Row): string[] {
  const made = ledgerOutcome(() => ({
    transaction: transactionToJSON(buy(ledgerBuilder(row['fields']) as never)),
  }));
  return sameAsJSON(made, row);
}

function checkSellRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const { transaction, cost, gain } = sell(ledgerBuilder(row['fields']) as never);
    return {
      transaction: transactionToJSON(transaction),
      cost: specMoney(cost),
      gain: specMoney(gain),
    };
  });
  return sameAsJSON(made, row);
}

// as JSON, in which the row's Money has no scale
function sameAsJSON(made: unknown, row: Row): string[] {
  const actual = JSON.parse(JSON.stringify(made)) as unknown;
  return isDeepStrictEqual(actual, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(actual)}`];
}

function checkRevalueRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const { balances, rates, ...rest } = row['fields'] as Row;
    const transaction = revalue({
      ...rest,
      ...(balances === undefined ? {} : { balances: ledgerBalances(balances) }),
      ...(rates === undefined ? {} : { rates: ledgerRates(rates) }),
    } as never);
    return { transaction: transaction === undefined ? null : transactionToJSON(transaction) };
  });
  return sameAsJSON(made, row);
}

// each balance's Money built, anything else left as it is written
function ledgerBalances(value: unknown): unknown {
  return Array.isArray(value)
    ? value.map((item: Row) => ({
        ...item,
        ...('quantity' in item ? { quantity: ledgerMoney(item['quantity']) } : {}),
        ...('book' in item ? { book: ledgerMoney(item['book']) } : {}),
      }))
    : value;
}

function ledgerRates(value: unknown): unknown {
  return Array.isArray(value) ? value.map((item) => rateFromJSON(item as RateJSON)) : value;
}

// an entry's Money and rate built, anything else left as it is written
function ledgerEntry(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) {
    return value;
  }
  const entry = { ...(value as Row) };
  for (const name of ['amount', 'settled', 'fee', 'net']) {
    if (name in entry) {
      entry[name] = ledgerMoney(entry[name]);
    }
  }
  if ('rate' in entry) {
    entry['rate'] = rateFromJSON(entry['rate'] as RateJSON);
  }
  return entry;
}

function ledgerEntryList(value: unknown): unknown {
  return Array.isArray(value) ? value.map(ledgerEntry) : value;
}

function checkReconcileRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const { totals, ...rest } = reconcile(
      ledgerEntryList(row['ours']) as never,
      ledgerEntryList(row['theirs']) as never,
    );
    return {
      ...rest,
      totals: {
        settled: totals.settled.values(),
        fee: totals.fee.values(),
        net: totals.net.values(),
      },
    };
  });
  return sameAsJSON(made, row);
}

function checkSettlementRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const { theirs, ours, fees, ...rest } = row['fields'] as Row;
    const transaction = settlement({
      ...rest,
      ...(theirs === undefined ? {} : { theirs: ledgerEntry(theirs) }),
      ...(ours === undefined ? {} : { ours: ledgerEntry(ours) }),
      ...(fees === undefined
        ? {}
        : {
            fees: Array.isArray(fees)
              ? fees.map((part: unknown) =>
                  typeof part === 'object' && part !== null && 'amount' in part
                    ? { ...part, amount: ledgerMoney(part.amount) }
                    : part,
                )
              : fees,
          }),
    } as never);
    return { transaction: transaction === undefined ? null : transactionToJSON(transaction) };
  });
  return sameAsJSON(made, row);
}

// a vector's assessment: Money and ExactMoney built, Rate JSON as a Rate, anything else left as is
function invoiceAssessment(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const row = value as Row;
  const out: Record<string, unknown> = { ...row };
  if (Array.isArray(row['lines'])) {
    out['lines'] = row['lines'].map((item: unknown) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return item;
      }
      const line = { ...(item as Row) };
      if ('net' in item) {
        line['net'] = ledgerMoney((item as Row)['net']);
      }
      return line;
    });
  }
  if (Array.isArray(row['totals'])) {
    out['totals'] = row['totals'].map((item: unknown) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return item;
      }
      const total = { ...(item as Row) };
      if ('amount' in item) {
        total['amount'] = ledgerMoney((item as Row)['amount']);
      }
      if ('residual' in item) {
        total['residual'] = invoiceExact((item as Row)['residual']);
      }
      return total;
    });
  }
  if (Array.isArray(row['conversions'])) {
    out['conversions'] = row['conversions'].map((item: unknown) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return item;
      }
      const conversion = { ...(item as Row) };
      if ('rate' in item) {
        conversion['rate'] = invoiceRate((item as Row)['rate']);
      }
      return conversion;
    });
  }
  for (const name of ['net', 'adjustment', 'payable']) {
    if (name in row) {
      out[name] = ledgerMoney(row[name]);
    }
  }
  return out;
}

function invoiceExact(value: unknown): ExactMoney {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('a residual must be an object');
  }
  const row = value as Row;
  if (Object.keys(row).some((name) => name !== 'amount' && name !== 'currency')) {
    throw new TypeError('a residual has an unknown field');
  }
  const { amount, currency } = row;
  if (typeof amount !== 'string' || typeof currency !== 'string') {
    throw new TypeError('a residual needs amount and currency strings');
  }
  if (!/^-?(?:0|[1-9][0-9]*)\/(?:0|[1-9][0-9]*)$/.test(amount)) {
    throw new RangeError('a residual is a fraction');
  }
  const [num, den] = amount.split('/') as [string, string];
  return exact(fromMinor(BigInt(num), currency, 0)).divide(BigInt(den));
}

function invoiceRate(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return value;
  }
  const rate = value as Row;
  return typeof rate['from'] === 'string' &&
    typeof rate['to'] === 'string' &&
    typeof rate['rate'] === 'string'
    ? rateFromJSON(rate as unknown as RateJSON)
    : value;
}

function checkStatementRow(
  read: (input: string) => unknown,
  key: 'xml' | 'text',
): (row: Row) => string[] {
  return (row) => checkStatement(row, () => read(row[key] as string));
}

function checkStatement(row: Row, read: () => unknown): string[] {
  let made: unknown;
  try {
    made = { statements: read() };
  } catch (error) {
    if (error instanceof SyntaxError) {
      made = { error: 'syntax' };
    } else if (error instanceof TypeError) {
      made = { error: 'type' };
    } else if (error instanceof RangeError) {
      made = { error: 'range' };
    } else {
      throw error;
    }
  }
  return sameAsJSON(made, row);
}

function checkInvoiceRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const given = row['fields'];
    let assessment: unknown;
    let about: unknown = given;
    if (typeof given === 'object' && given !== null && !Array.isArray(given)) {
      const { assessment: a, ...rest } = given as Row;
      assessment = 'assessment' in given ? invoiceAssessment(a) : undefined;
      about = rest;
    }
    const transaction = invoice(assessment as never, about as never);
    return { transaction: transaction === undefined ? null : transactionToJSON(transaction) };
  });
  return sameAsJSON(made, row);
}

const checkOrderRow =
  (order: typeof oldestFirst) =>
  (row: Row): string[] => {
    const made = ledgerOutcome(() =>
      order(ledgerList(row['outputs']) as Output[]).map(({ id }) => id),
    );
    return sameAsJSON(made, row);
  };

function checkSelectRow(row: Row): string[] {
  const selected = ledgerOutcome(() => {
    const result = select(
      ledgerList(row['unspent']) as Output[],
      ledgerMoney(row['target']) as Money,
      row['strategy'] as 'inOrder',
    );
    return result === undefined
      ? null
      : { inputs: result.inputs.map(({ id }) => id), change: specMoney(result.change) };
  });
  return isDeepStrictEqual(selected, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(selected)}`];
}

function checkSelectExactRow(row: Row): string[] {
  const selected = ledgerOutcome(() => {
    const { inputs, finished } = selectExact(
      ledgerList(row['unspent']) as Output[],
      ledgerMoney(row['target']) as Money,
      row['limit'] as number | undefined,
    );
    return { ...(inputs === undefined ? {} : { inputs: inputs.map(({ id }) => id) }), finished };
  });
  return isDeepStrictEqual(selected, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(selected)}`];
}

function checkAverageCostRow(row: Row): string[] {
  const cost = ledgerOutcome(() => {
    const of = row['of'] as Row;
    return specMoney(
      averageCost(
        {
          ...of,
          quantity: ledgerMoney(of['quantity']) as Money,
          book: ledgerMoney(of['book']) as Money,
        },
        ledgerMoney(row['sold']) as Money,
        row['rounding'] as 'trunc' | undefined,
      ),
    );
  });
  return isDeepStrictEqual(cost, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(cost)}`];
}

function checkSettleRow(row: Row): string[] {
  const settled = ledgerOutcome(() => {
    const result = settle({
      ...(row['fields'] as { id: string; effective: string }),
      on: row['on'] as string,
      account: row['account'] as string,
      carried: ledgerExact(row['carried']),
    });
    if (result === undefined) {
      return null;
    }
    const { transaction, expect } = result;
    return {
      transaction: transactionToJSON(transaction),
      expect: {
        carried: expect.carried!.map(({ on, account, amount }) => ({
          account,
          on,
          amount: { amount: noteText(amount), currency: amount.currency },
        })),
      },
    };
  });
  // as JSON, in which the row's Money has no scale
  const actual = JSON.parse(JSON.stringify(settled)) as unknown;
  return isDeepStrictEqual(actual, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(actual)}`];
}

function checkExchangeRow(row: Row): string[] {
  const made = ledgerOutcome(() => {
    const { amount, rate, ...rest } = row['fields'] as Row;
    const { amount: written, currency } = amount as { amount: string; currency: string };
    const scale = Math.max(currencyExponent(currency), written.split('.')[1]?.length ?? 0);
    const transaction = exchange({
      ...(rest as { from: string; to: string; trading: string; account: string; id: string }),
      effective: rest['effective'] as string,
      amount: money(written, currency, { scale }),
      rate: rateFromJSON(rate as RateJSON),
    });
    return { transaction: transactionToJSON(transaction) };
  });
  // as JSON, in which the row's Money has no scale
  const actual = JSON.parse(JSON.stringify(made)) as unknown;
  return isDeepStrictEqual(actual, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(actual)}`];
}

// an exact value as the levies vectors write it: major units, reduced
const levyExact = ({ num, den }: { num: bigint; den: bigint }) => `${num}/${den}`;

function assessmentJSON(assessment: Assessment) {
  const { rule, lines, totals, conversions, net, gross, adjustment, payable } = assessment;
  const total = ({ id, base, rate, exact: value, amount, residual }: LevyTotal) => ({
    id,
    base: base.toJSON(),
    rate,
    exact: levyExact(value),
    amount: amount.toJSON(),
    residual: levyExact(residual),
  });
  const cell = (one: LevyCell) => ({
    ...total(one),
    ...(one.quantities === undefined ? {} : { quantities: one.quantities }),
    decided: {
      ...(one.decided.when === undefined
        ? {}
        : {
            when: one.decided.when.map(({ met, compared }) => ({
              met,
              compared: { amount: levyExact(compared), currency: compared.currency },
            })),
          }),
      ...(one.decided.picks === undefined ? {} : { picks: one.decided.picks }),
      ...(one.decided.bound === undefined ? {} : { bound: one.decided.bound }),
    },
  });
  const conversion = (one: Conversion) => {
    const rate = { from: one.rate.from, to: one.rate.to };
    return one.what === 'threshold' || one.what === 'perUnit'
      ? { ...one, rate }
      : {
          ...one,
          from: one.from.toJSON(),
          rate,
          amount: one.amount.toJSON(),
          residual: levyExact(one.residual),
        };
  };
  return {
    ...(rule === undefined ? {} : { rule }),
    lines: lines.map((line) => ({
      id: line.id,
      net: line.net.toJSON(),
      netResidual: levyExact(line.netResidual),
      levies: line.levies.map(cell),
      gross: line.gross.toJSON(),
    })),
    totals: totals.map(total),
    conversions: conversions.map(conversion),
    net: net.toJSON(),
    gross: gross.toJSON(),
    adjustment: adjustment.toJSON(),
    payable: payable.toJSON(),
  };
}

/** The document with each amount as Money, at the decimals written if more than the currency's. */
function levyDocument(document: Row): unknown {
  const amount = (value: unknown) => {
    if (typeof value !== 'object' || value === null) {
      return value;
    }
    const { amount: decimal, currency } = value as { amount: string; currency: string };
    const decimals = decimal.split('.')[1]?.length ?? 0;
    return money(decimal, currency, { scale: Math.max(decimals, currencyExponent(currency)) });
  };
  const line = (value: unknown) => {
    const { amounts } = (value ?? {}) as Row;
    return typeof amounts !== 'object' || amounts === null
      ? value
      : {
          ...(value as Row),
          amounts: Object.fromEntries(
            Object.entries(amounts).map(([name, one]) => [name, amount(one)]),
          ),
        };
  };
  // a vector writes each Rate as { from, to, rate }; anything else is handed over as it is
  const rate = (value: unknown) =>
    Object.keys((value ?? {}) as Row).join() === 'from,to,rate'
      ? rateFromJSON(value as RateJSON)
      : value;
  const { lines, rates } = document;
  return Array.isArray(lines)
    ? {
        ...document,
        lines: lines.map(line),
        ...(Array.isArray(rates) ? { rates: rates.map(rate) } : {}),
      }
    : document;
}

function checkLevyRuleRow(row: Row): string[] {
  const result = ledgerOutcome(() => (levyRule(row['rule']), 'ok'));
  return isDeepStrictEqual(result, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(result)}`];
}

function checkAssessRow(row: Row): string[] {
  let result: unknown;
  try {
    result = assessmentJSON(
      assess(row['rule'] as never, levyDocument(row['document'] as Row) as never),
    );
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof RangeError)) {
      throw error;
    }
    const kind = error instanceof TypeError ? 'type' : 'range';
    result = { error: error instanceof RoundingError ? 'rounding' : kind };
  }
  return isDeepStrictEqual(result, row['result'])
    ? []
    : [`${String(row['description'])}: ${JSON.stringify(result)}`];
}

export const TABLE_OPERATIONS: Record<string, TableOperation> = {
  'levies.levyRule': { expects: ['result'], checkRow: checkLevyRuleRow },
  'levies.assess': { expects: ['result'], checkRow: checkAssessRow },
  'ledger.journal': {
    expects: [
      'outcomes',
      'returned',
      'stored',
      'keys',
      'lastRecorded',
      'balances',
      'trialBalances',
    ],
    checkRow: checkJournal,
  },
  'ledger.checkCommit': { expects: ['result'], checkRow: checkCommitRow },
  'ledger.averageCost': { expects: ['result'], checkRow: checkAverageCostRow },
  'ledger.settle': { expects: ['result'], checkRow: checkSettleRow },
  'ledger.exchange': { expects: ['result'], checkRow: checkExchangeRow },
  'ledger.select': { expects: ['result'], checkRow: checkSelectRow },
  'ledger.selectExact': { expects: ['result'], checkRow: checkSelectExactRow },
  'ledger.buy': { expects: ['result'], checkRow: checkBuyRow },
  'ledger.sell': { expects: ['result'], checkRow: checkSellRow },
  'ledger.revalue': { expects: ['result'], checkRow: checkRevalueRow },
  'ledger.reconcile': { expects: ['result'], checkRow: checkReconcileRow },
  'ledger.settlement': { expects: ['result'], checkRow: checkSettlementRow },
  'ledger.invoice': { expects: ['result'], checkRow: checkInvoiceRow },
  'ledger.parseCamt053': { expects: ['result'], checkRow: checkStatementRow(parseCamt053, 'xml') },
  'ledger.parseMt940': { expects: ['result'], checkRow: checkStatementRow(parseMt940, 'text') },
  'ledger.parseOfx': { expects: ['result'], checkRow: checkStatementRow(parseOfx, 'text') },
  'ledger.oldestFirst': { expects: ['result'], checkRow: checkOrderRow(oldestFirst) },
  'ledger.newestFirst': { expects: ['result'], checkRow: checkOrderRow(newestFirst) },
  ...RATE_OPERATIONS,
  ...SOURCE_OPERATIONS,
  ...WIRE_OPERATIONS,
  ...MONEY_JSON_OPERATIONS,
  ...FORMAT_OPERATIONS,
  'allocate.byRemainder': { expects: REMAINDERS, checkRow: checkAllocation },
  'instalments.byRemainder': {
    expects: ['first', 'last', 'toFirst', 'toLast'],
    checkRow: checkInstalments,
  },
  chunk: { expects: ['chunks'], checkRow: checkChunk },
  schedule: {
    expects: ['result'],
    checkRow: checkSchedule,
    checkTable: (rows) => hasBothOutcomes(rows, 'result'),
  },
  'roundToIncrement.byMode': { expects: ROUNDING_MODES, checkRow: checkIncrement },
  'xnpv.scaled': { expects: ['bounds', 'rounded'], checkRow: checkXnpv },
  'exact.divideRound': exactOperation(['rounded', 'residual'], (row) => {
    const amount = fromMinor(BigInt(text(row, 'minor')), text(row, 'currency'));
    const { value, residual } = exact(amount)
      .divide(text(row, 'divisor'))
      .roundWithResidual(modeOf(row));
    return { rounded: String(value.minor), residual: exactText(residual) };
  }),
  'exact.toMoney': exactOperation(['money'], (row) => ({
    money: decimalOrNull(() =>
      exact(fromMinor(BigInt(text(row, 'num')), text(row, 'currency'), 0))
        .divide(text(row, 'den'))
        .toMoney(),
    ),
  })),
  'exact.addTax': exactOperation(['tax', 'gross'], (row) => {
    const amount = fromMinor(BigInt(text(row, 'minor')), text(row, 'currency'));
    const { tax, gross } = addTaxExact(amount, text(row, 'percent'));
    return { tax: exactText(tax), gross: exactText(gross) };
  }),
  'exact.extractTax': exactOperation(['net', 'tax'], (row) => {
    const amount = fromMinor(BigInt(text(row, 'minor')), text(row, 'currency'));
    const { net, tax } = extractTaxExact(amount, text(row, 'percent'));
    return { net: exactText(net), tax: exactText(tax) };
  }),
  'exact.multiplyExact': exactOperation(['want'], (row) => ({
    want: decimalOrNull(() =>
      multiplyExact(
        fromMinor(BigInt(text(row, 'minor')), text(row, 'currency')),
        text(row, 'factor'),
      ),
    ),
  })),
  'rate.inverse': exactOperation(['inverse'], (row) => {
    const { num, den } = exchangeRate('EUR', 'USD', text(row, 'rate')).inverse().ratio;
    return { inverse: rationalOf(num, den) };
  }),
  'rate.chain': exactOperation(['composite'], (row) => {
    const { num, den } = chainOf(row).ratio;
    return { composite: rationalOf(num, den) };
  }),
  'rate.convert': exactOperation(['want', 'residual'], (row) => {
    const via = row['via'] as string[];
    const amount = fromMinor(BigInt(text(row, 'minor')), via[0]!);
    const { value, residual } = convertDetailed(amount, chainOf(row), modeOf(row));
    return { want: String(value.minor), residual: exactText(residual) };
  }),
  'minor.multiply': minorOperation(['want'], (amount, row) => ({
    want: minorOf(multiply(amount, text(row, 'factor'), modeOf(row))),
  })),
  'minor.divide': minorOperation(['want'], (amount, row) => ({
    want: minorOf(divide(amount, text(row, 'divisor'), modeOf(row))),
  })),
  'minor.toScale': minorOperation(['want'], (amount, row) => ({
    want: minorOf(toScale(amount, row['scale'] as number, modeOf(row))),
  })),
  'minor.convert': minorOperation(['want'], (amount, row) => ({
    want: minorOf(convert(amount, text(row, 'to'), text(row, 'rate'), modeOf(row))),
  })),
  'minor.percentage': minorOperation(['want'], (amount, row) => ({
    want: minorOf(percentage(amount, text(row, 'percent'), modeOf(row))),
  })),
  'minor.discount': minorOperation(['want'], (amount, row) => ({
    want: minorOf(discount(amount, text(row, 'percent'), modeOf(row))),
  })),
  'minor.addTax': minorOperation(['tax', 'gross'], (amount, row) => {
    const breakdown = addTax(amount, text(row, 'percent'), modeOf(row));
    return { tax: minorOf(breakdown.tax), gross: minorOf(breakdown.gross) };
  }),
  'minor.extractTax': minorOperation(['net', 'tax'], (amount, row) => {
    const breakdown = extractTax(amount, text(row, 'percent'), modeOf(row));
    return { net: minorOf(breakdown.net), tax: minorOf(breakdown.tax) };
  }),
  'finance.yearFraction': { runBy: FINANCE_ORACLE },
  'finance.interest': { runBy: FINANCE_ORACLE },
  'finance.compound': { runBy: FINANCE_ORACLE },
  'finance.amortise': { runBy: FINANCE_ORACLE },
  'finance.npv': { runBy: FINANCE_ORACLE },
  'finance.irr': { runBy: FINANCE_ORACLE },
  'finance.irrBracketed': { runBy: FINANCE_ORACLE },
  'finance.proration': { runBy: FINANCE_ORACLE },
  'finance.paymentDates': { runBy: FINANCE_ORACLE },
  'excel.annuities': { runBy: EXCEL_ORACLE },
  'excel.nper': { runBy: EXCEL_ORACLE },
  'excel.rate': { runBy: EXCEL_ORACLE },
  'excel.xnpv': { runBy: EXCEL_ORACLE },
  'excel.xirr': { runBy: EXCEL_ORACLE },
  'spreadsheet.npv': { runBy: EXCEL },
  'spreadsheet.irr': { runBy: EXCEL },
  'spreadsheet.periodicRate': { runBy: EXCEL },
  'spreadsheet.annualRate': { runBy: EXCEL },
  'spreadsheet.fv': { runBy: EXCEL },
  'spreadsheet.pv': { runBy: EXCEL },
  'spreadsheet.pmt': { runBy: EXCEL },
  'spreadsheet.nper': { runBy: EXCEL },
  'spreadsheet.rate': { runBy: EXCEL },
  'spreadsheet.xnpv': { runBy: EXCEL },
  'spreadsheet.xirr': { runBy: EXCEL },
  'spreadsheet.edge.fv': { runBy: EXCEL },
  'spreadsheet.edge.pv': { runBy: EXCEL },
  'spreadsheet.edge.pmt': { runBy: EXCEL },
  'spreadsheet.edge.nper': { runBy: EXCEL },
  'spreadsheet.edge.rate': { runBy: EXCEL },
  'spreadsheet.edge.xnpv': { runBy: EXCEL },
  'spreadsheet.edge.xirr': { runBy: EXCEL },
  'excelExample.npv': { runBy: EXCEL },
  'excelExample.irr': { runBy: EXCEL },
  'excelExample.rri': { runBy: EXCEL },
  'excelExample.effect': { runBy: EXCEL },
  'excelExample.fv': { runBy: EXCEL },
  'excelExample.pv': { runBy: EXCEL },
  'excelExample.pmt': { runBy: EXCEL },
  'excelExample.nper': { runBy: EXCEL },
  'excelExample.rate': { runBy: EXCEL },
  'excelExample.xnpv': { runBy: EXCEL },
  'excelExample.xirr': { runBy: EXCEL },
  'words.spellOut': { expects: ['words'], checkRow: checkSpellOut },
  'processor.rule': fieldsOperation(['exponent', 'multiple', 'contextMultiple'], (row) => {
    const [processor, currency] = [text(row, 'processor'), text(row, 'currency')];
    const exponent = orNull(RangeError, () => PROCESSOR_EXPONENT[processor]!(currency));
    if (exponent === null) {
      return { exponent: null, multiple: null, contextMultiple: null };
    }
    const tables: Record<string, Readonly<Record<string, readonly number[]>>> = {
      stripe: STRIPE_RULES,
      checkout: CHECKOUT_RULES,
    };
    const rule = tables[processor]?.[currency.toUpperCase()];
    return {
      exponent,
      multiple: rule?.[1] ?? 1,
      contextMultiple: rule?.[2] ?? 1,
    };
  }),
  'processor.toWire': fieldsOperation(['wire', 'error'], (row) => {
    withHistoric();
    try {
      return { wire: String(toWire(row)), error: null };
    } catch (error) {
      return { wire: null, error: errorKind(error) };
    }
  }),
  'processor.fromWire': fieldsOperation(['amount', 'error'], (row) => {
    withHistoric();
    try {
      return { amount: fromWire(row).toDecimal(), error: null };
    } catch (error) {
      return { amount: null, error: errorKind(error) };
    }
  }),
  'currency.figures': fieldsOperation(['iso', 'historic', 'cldr', 'cash', 'minorUnit'], (row) => {
    const code = text(row, 'code');
    const numeric = numericCode(code);
    const isoExponents: Readonly<Record<string, number>> = ISO_EXPONENTS;
    const exponent = Object.hasOwn(isoExponents, code) ? isoExponents[code]! : null;
    const old = historicCurrency(code);
    return {
      iso: numeric === undefined ? null : { exponent, numeric },
      historic:
        old === undefined
          ? null
          : {
              exponent: old.exponent,
              name: old.name,
              numeric: old.numeric ?? null,
              withdrawn: old.withdrawn ?? null,
            },
      cldr: Object.hasOwn(CLDR_CASH, code) ? CLDR_CASH[code] : null,
      cash: CASH_RULES.filter((rule) => rule.currency === code).map((rule) => ({
        increment: rule.increment,
        countries: rule.countries,
        verified: rule.verified,
        rounding: rule.rounding ?? 'halfExpand',
      })),
      minorUnit: exponent === null ? null : minorUnit(code),
    };
  }),
  'currency.fromNumeric': fieldsOperation(['currency'], (row) => {
    try {
      return { currency: currencyFromNumeric(text(row, 'numeric')) ?? null };
    } catch (error) {
      if (error instanceof RangeError) {
        return { currency: 'throws' };
      }
      throw error;
    }
  }),
  'territory.currencies': fieldsOperation(['currencies'], (row) => ({
    currencies: orNull(RangeError, () =>
      territoryCurrencies(text(row, 'territory'), territoryOptions(row)).map((use) => ({
        currency: use.currency,
        from: use.from ?? null,
        to: use.to ?? null,
        tender: use.tender,
      })),
    ),
  })),
  'currency.territories': fieldsOperation(['territories'], (row) => ({
    territories: currencyTerritories(text(row, 'currency'), territoryOptions(row)),
  })),
  'crypto.unit': fieldsOperation(['unit'], (row) => {
    const unit = cryptoUnit(text(row, 'code'));
    return {
      unit:
        unit === undefined
          ? null
          : {
              name: unit.name,
              decimals: unit.decimals,
              baseUnit: unit.baseUnit ?? null,
              network: unit.network,
              contract: unit.contract ?? null,
            },
    };
  }),
  'crypto.toBaseUnits': fieldsOperation(['baseUnits'], (row) => {
    withCrypto();
    const amount = moneyOf(text(row, 'amount'), text(row, 'code'));
    return { baseUnits: orNull(RoundingError, () => String(toBaseUnits(amount))) };
  }),
  'crypto.fromBaseUnits': fieldsOperation(['amount'], (row) => {
    withCrypto();
    return {
      amount: orNull(SyntaxError, () =>
        fromBaseUnits(text(row, 'units'), text(row, 'code')).toDecimal(),
      ),
    };
  }),
  'cash.rule': fieldsOperation(['rule', 'cashUnit', 'cashDigits', 'policy'], (row) => {
    const currency = text(row, 'currency');
    const options = cashOptions(row);
    // the rule cashUnit, currencyDigits and cashPolicy apply: cashRule's, unless it is unverified
    // and includeUnverified is false
    const found = cashRule(currency, options.country);
    const rule =
      found === undefined || (options.includeUnverified === false && !found.verified)
        ? null
        : found;
    const policy = orNull(RangeError, () => cashPolicy(currency, options));
    return {
      rule:
        rule === null
          ? null
          : {
              increment: rule.increment,
              countries: rule.countries,
              verified: rule.verified,
              rounding: rule.rounding ?? 'halfExpand',
            },
      cashUnit: cashUnit(currency, options),
      cashDigits: currencyDigits(currency, { ...options, usage: 'cash' }),
      policy:
        policy === null
          ? null
          : { scale: policy.scale, increment: policy.increment, rounding: policy.rounding },
    };
  }),
  'cash.round': fieldsOperation(['cashRound', 'policy'], (row) => {
    const amount = amountOf(row);
    const options = cashOptions(row);
    return {
      cashRound: cashRound(amount, options).toDecimal(),
      policy: orNull(RangeError, () =>
        round(amount, cashPolicy(text(row, 'currency'), options)).toDecimal(),
      ),
    };
  }),
  'policy.multiply': fieldsOperation(['want'], (row) => ({
    want: byPolicy(() => multiply(amountOf(row), text(row, 'factor'), policyOf(row))),
  })),
  'policy.divide': fieldsOperation(['want'], (row) => ({
    want: byPolicy(() => divide(amountOf(row), text(row, 'divisor'), policyOf(row))),
  })),
  'policy.round': fieldsOperation(['want'], (row) => ({
    want: byPolicy(() => round(amountOf(row), policyOf(row))),
  })),
  'policy.convert': fieldsOperation(['want'], (row) => ({
    want: byPolicy(() => convert(amountOf(row), text(row, 'to'), text(row, 'rate'), policyOf(row))),
  })),
  'policy.tax': fieldsOperation(['percentage', 'discount', 'addTax', 'extractTax'], (row) => {
    const amount = amountOf(row);
    const percent = text(row, 'percent');
    const policy = policyOf(row);
    return {
      percentage: byPolicy(() => percentage(amount, percent, policy)),
      discount: byPolicy(() => discount(amount, percent, policy)),
      addTax: orNull(CurrencyMismatchError, () => {
        const { tax, gross } = addTax(amount, percent, policy);
        return { tax: tax.toDecimal(), gross: gross.toDecimal() };
      }),
      extractTax: orNull(CurrencyMismatchError, () => {
        const { net, tax } = extractTax(amount, percent, policy);
        return { net: net.toDecimal(), tax: tax.toDecimal() };
      }),
    };
  }),
  'policy.exactRound': fieldsOperation(['want', 'residual'], (row) => {
    const amount = exact(fromMinor(BigInt(text(row, 'num')), text(row, 'currency'), 0)).divide(
      text(row, 'den'),
    );
    const rounded = orNull(CurrencyMismatchError, () => amount.roundWithResidual(policyOf(row)));
    return {
      want: rounded === null ? null : rounded.value.toDecimal(),
      residual: rounded === null ? null : exactText(rounded.residual),
    };
  }),
  'policy.check': fieldsOperation(['valid'], (row) => ({
    valid: orNull(RangeError, () => (assertScale(amountOf(row), policyOf(row)), true)) ?? false,
  })),
  'pricing.priceEnding': fieldsOperation(['want'], (row) => {
    const rule = priceEnding({
      ending: text(row, 'ending'),
      step: text(row, 'step'),
      rounding: modeOf(row),
    });
    return { want: orNull(RangeError, () => rule(amountOf(row)).toDecimal()) };
  }),
  'pricing.tiered': fieldsOperation(['total', 'exact', 'lines'], checkTiered),
  'math.average': fieldsOperation(['want'], (row) => ({
    want: average(
      (row['amounts'] as string[]).map((amount) => moneyOf(amount, text(row, 'currency'))),
      modeOf(row),
    ).toDecimal(),
  })),
  'math.ratioOf': fieldsOperation(['ratio'], (row) => ({
    ratio: orNull(RangeError, () => ratioText(ratioOf(amountOf(row), amountOf(row, 'other')))),
  })),
  'math.divideToIntegral': fieldsOperation(['quotient', 'remainder'], (row) => {
    const [amount, divisor] = [amountOf(row), amountOf(row, 'divisor')];
    return {
      quotient: orNull(RangeError, () => String(divideToIntegral(amount, divisor))),
      remainder: orNull(RangeError, () => remainder(amount, divisor).toDecimal()),
    };
  }),
  'math.trimScale': fieldsOperation(['want'], (row) => ({
    want: trimScale(amountOf(row), row['minimumScale'] as number | undefined).toDecimal(),
  })),
  'math.ratio': fieldsOperation(
    ['sum', 'difference', 'product', 'quotient', 'compare', 'negation', 'complement'],
    (row) => {
      const [left, right] = [text(row, 'left'), text(row, 'right')];
      return {
        sum: ratioText(ratioAdd(left, right)),
        difference: ratioText(ratioSubtract(left, right)),
        product: ratioText(ratioMultiply(left, right)),
        quotient: orNull(RangeError, () => ratioText(ratioDivide(left, right))),
        compare: ratioCompare(left, right),
        negation: ratioText(ratioNegate(left)),
        complement: ratioText(ratioComplement(left)),
      };
    },
  ),
  'finance.interestExact': fieldsOperation(['want'], (row) => {
    const principal = fromMinor(BigInt(text(row, 'principal')), text(row, 'currency'));
    const period = {
      from: text(row, 'from'),
      to: text(row, 'to'),
      dayCount: row['dayCount'] as DayCount,
      ...(row['maturity'] === undefined ? {} : { maturity: row['maturity'] as boolean }),
    };
    return { want: exactText(interestExact(principal, text(row, 'rate'), period)) };
  }),
  'finance.discountedSumExact': fieldsOperation(['want'], (row) => {
    const flows = (row['flows'] as string[]).map((flow) =>
      fromMinor(BigInt(flow), text(row, 'currency')),
    );
    return {
      want: orNull(RangeError, () => exactText(discountedSumExact(text(row, 'rate'), flows))),
    };
  }),
  'xirr.floor': {
    expects: ['lower'],
    checkRow: checkXirr,
    checkTable: (rows) => {
      const returning = rows.filter((row) => row['lower'] !== null).length;
      return returning > 20 ? [] : [`only ${returning} rows with a rate`];
    },
  },
};
