// every ISO 4217 code: this file builds Money from /fn-level modules, which don't register them
import '../src/plugins/iso.js';
import { describe, expect, it } from 'vitest';
import { addTax, fromMinor, money, ratio, toDecimal, RoundingError } from '../src/fn.js';
import {
  fromKlarna,
  fromKlarnaTaxRate,
  isKlarnaCurrency,
  klarnaExponent,
  toKlarna,
  toKlarnaTaxRate,
  KLARNA_EXPONENTS,
} from '../src/klarna.js';

describe('Klarna', () => {
  // the data-types page and the Payments API field descriptions
  it('documented examples: USD 1000, GBP 500, EUR 50, SEK 100, 25 EUR = 2500, 2000 = 20 EUR', () => {
    expect(toDecimal(fromKlarna(1000, 'USD'))).toBe('10.00');
    expect(toDecimal(fromKlarna(500, 'GBP'))).toBe('5.00');
    expect(toDecimal(fromKlarna(50, 'EUR'))).toBe('0.50');
    expect(toDecimal(fromKlarna(100, 'SEK'))).toBe('1.00');
    expect(toKlarna(money('25', 'EUR'))).toBe(2500);
    expect(toKlarna(money('20', 'EUR'))).toBe(2000);
  });
  it('HUF is in fillér, as ISO 4217 says', () => {
    expect(toKlarna(money('1000', 'HUF'))).toBe(100000);
    expect(toDecimal(fromKlarna(100000, 'HUF'))).toBe('1000.00');
  });
  it('more decimals than the currency has need a rounding mode', () => {
    const tooPrecise = money('10.005', 'EUR', { scale: 3 });
    expect(() => toKlarna(tooPrecise)).toThrow(RoundingError);
    expect(toKlarna(tooPrecise, { rounding: 'halfEven' })).toBe(1000);
  });
  it('discount order lines are negative; zero passes', () => {
    expect(toKlarna(money('-5', 'EUR'))).toBe(-500);
    expect(toDecimal(fromKlarna(-500, 'EUR'))).toBe('-5.00');
    expect(toKlarna(money('0', 'SEK'))).toBe(0);
    expect(toKlarna(money('-0.004', 'EUR', { scale: 3 }), { rounding: 'halfEven' })).toBe(0);
  });
  it('amounts beyond a safe integer throw', () => {
    expect(() => toKlarna(fromMinor(2n ** 60n, 'EUR'))).toThrow(/too large/);
    expect(() => fromKlarna(2 ** 53, 'EUR')).toThrow(RangeError);
  });
  it('only the local currencies of the purchase countries', () => {
    expect(isKlarnaCurrency('sek')).toBe(true);
    expect(isKlarnaCurrency('JPY')).toBe(false);
    expect(() => toKlarna(money('1', 'JPY'))).toThrow(/not a Klarna purchase currency/);
    expect(() => fromKlarna(1, 'BRL')).toThrow(/not a Klarna purchase currency/);
    expect(Object.keys(KLARNA_EXPONENTS).toSorted()).toEqual(
      'AUD CAD CHF CZK DKK EUR GBP HUF MXN NOK NZD PLN RON SEK USD'.split(' '),
    );
    expect(klarnaExponent('huf')).toBe(2);
  });
});

// Payments API, order_lines[].tax_rate: {"type": "integer", "minimum": 0, "maximum": 10000} "Tax
// rate of the order line. Non-negative value. The percentage value is represented with two implicit
// decimals. I.e 2000 = 20%."
describe('Klarna tax_rate', () => {
  it('2000 = 20%, both ways', () => {
    expect(toKlarnaTaxRate(20)).toBe(2000);
    expect(toKlarnaTaxRate('20')).toBe(2000);
    expect(toKlarnaTaxRate(20n)).toBe(2000);
    expect(toKlarnaTaxRate('12.5')).toBe(1250);
    expect(toKlarnaTaxRate(0.2)).toBe(20);
    expect(toKlarnaTaxRate(ratio(1, 4))).toBe(25);
    expect(fromKlarnaTaxRate(2000)).toBe('20.00');
    expect(fromKlarnaTaxRate(1250n)).toBe('12.50');
    expect(fromKlarnaTaxRate(5)).toBe('0.05');
  });
  it('the rate read goes into addTax', () => {
    const { tax } = addTax(money('10', 'EUR'), fromKlarnaTaxRate(2000));
    expect(toDecimal(tax)).toBe('2.00');
  });
  it('0 and 100 percent are the limits', () => {
    expect(toKlarnaTaxRate(0)).toBe(0);
    expect(toKlarnaTaxRate(-0)).toBe(0);
    expect(toKlarnaTaxRate('100')).toBe(10000);
    expect(fromKlarnaTaxRate(0)).toBe('0.00');
    expect(fromKlarnaTaxRate(-0)).toBe('0.00');
    expect(fromKlarnaTaxRate(10000)).toBe('100.00');
    for (const percent of ['-0.01', '100.01', -1, 101]) {
      expect(() => toKlarnaTaxRate(percent)).toThrow(RangeError);
    }
    for (const rate of [-1, 10001, -1n, 10001n, 2n ** 64n]) {
      expect(() => fromKlarnaTaxRate(rate)).toThrow(RangeError);
    }
  });
  it('refuses a rate finer than a hundredth of a percent', () => {
    for (const percent of ['12.345', ratio(1, 3), 0.1 + 0.2]) {
      expect(() => toKlarnaTaxRate(percent)).toThrow(RangeError);
    }
  });
  it('refuses what is not an integer from Klarna', () => {
    for (const rate of [2000.5, Number.NaN, Infinity, 2 ** 53]) {
      expect(() => fromKlarnaTaxRate(rate)).toThrow(RangeError);
    }
    expect(() => fromKlarnaTaxRate('2000' as unknown as number)).toThrow(TypeError);
  });
  it('every rate survives the round trip', () => {
    const changed: number[] = [];
    for (let rate = 0; rate <= 10000; rate++) {
      if (toKlarnaTaxRate(fromKlarnaTaxRate(rate)) !== rate) {
        changed.push(rate);
      }
    }
    expect(changed).toEqual([]);
  });
});
