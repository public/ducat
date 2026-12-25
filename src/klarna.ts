/**
 * Klarna's amount view (Klarna Payments and Order Management; https://docs.klarna.com/acquirer/klarna/get-started/integration-resilience/data-types/,
 * encoded in data/klarna.json). Amounts (`order_amount`, `unit_price`, `total_amount`, ...) are
 * integers "in minor units according to the ISO 4217 standard", in the one local currency of each
 * purchase country: 25 EUR -> 2500, 1000 HUF -> 100000 (fillér; PayPal sends HUF without decimals).
 */
import { KLARNA_EXPONENTS } from './generated/klarna.js';
import { describeFactor, formatScaled, ratio, type Factor } from './decimal.js';
import { type CurrencyInput, type Money } from './money.js';
import { fromProcessorAmount, toProcessorAmount } from './processor.js';
import type { RoundingMode } from './rounding.js';

export { KLARNA_EXPONENTS };

/** The ISO 4217 exponent of a Klarna purchase currency; throws for any other currency. */
export function klarnaExponent(currency: string): number {
  const exponent = KLARNA_EXPONENTS[currency.toUpperCase()];
  if (exponent === undefined) {
    throw new RangeError(`${currency} is not a Klarna purchase currency`);
  }
  return exponent;
}

/** Whether the currency is one of Klarna's purchase currencies (case-insensitive). */
export function isKlarnaCurrency(currency: string): boolean {
  return KLARNA_EXPONENTS[currency.toUpperCase()] !== undefined;
}

/** Options for the Klarna amount: how to round when Klarna needs a coarser amount. */
export interface KlarnaAmountOptions {
  /**
   * How to round when the value has more decimals than the currency (default 'unnecessary': throw).
   */
  readonly rounding?: RoundingMode;
}

/**
 * The integer to send in any Klarna amount field: toKlarna(money('25', 'EUR')) === 2500.
 * A bare number, because Klarna gives the currency once per order (`purchase_currency`).
 * Negative amounts pass through: discount order lines are negative ("Negative when type is
 * discount"), though `order_amount` itself must be non-negative.
 */
export function toKlarna(money: Money, options?: KlarnaAmountOptions): number {
  const rounding = options?.rounding ?? 'unnecessary';
  return toProcessorAmount('Klarna', money, klarnaExponent(money.currency), 1, rounding);
}

/** Reads a Klarna amount field: fromKlarna(2500, 'EUR') is 25.00 EUR. */
export function fromKlarna<C extends CurrencyInput>(
  amount: number | bigint,
  currency: C,
): Money<Uppercase<C>> {
  const code = currency.toUpperCase() as Uppercase<C>;
  return fromProcessorAmount('Klarna', amount, code, klarnaExponent(code));
}

// An order line's tax_rate: {"type": "integer", "minimum": 0, "maximum": 10000} "The percentage
// value is represented with two implicit decimals. I.e 2000 = 20%." (data/klarna.json)

/**
 * The integer to send as an order line's `tax_rate`: toKlarnaTaxRate('12.5') === 1250. `percent` is
 * a percentage, as `addTax` takes it, not a fraction: 20 is 20 % (2000), and 0.2 is 0.2 % (20).
 * Exact: throws RangeError outside 0 to 100 or with more than two decimals.
 */
export function toKlarnaTaxRate(percent: Factor): number {
  const { num, den } = ratio(percent);
  const hundredths = num * 100n;
  const rate = hundredths / den;
  if (hundredths % den !== 0n || rate < 0n || rate > 10000n) {
    throw new RangeError(`tax_rate must be 0 to 100%, 2 decimals, got ${describeFactor(percent)}`);
  }
  return Number(rate);
}

/**
 * Reads an order line's `tax_rate` as a percentage, not a fraction, with both implicit decimals:
 * fromKlarnaTaxRate(2000) === '20.00' (20 %). Pass it to `addTax` or `extractTax` as it is. Throws
 * RangeError for a value that isn't an integer from 0 to 10000.
 */
export function fromKlarnaTaxRate(rate: number | bigint): string {
  if (typeof rate !== 'number' && typeof rate !== 'bigint') {
    throw new TypeError(`Invalid tax_rate ${String(rate)}`);
  }
  if ((typeof rate !== 'bigint' && !Number.isInteger(rate)) || rate < 0 || rate > 10000) {
    throw new RangeError(`tax_rate must be 0 to 10000, got ${rate}`);
  }
  return formatScaled(rate, 2);
}
