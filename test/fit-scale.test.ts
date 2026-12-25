import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { fromMinor, money } from '../src/index.js';
import { fitScale, trimScale } from '../src/math.js';
import '../src/plugins/math.js';

const at = (amount: string, scale: number, currency = 'EUR') => money(amount, currency, { scale });

describe('fitScale', () => {
  it('pads to the currency’s exponent', () => {
    expect(fitScale(at('1500', 0)).toString()).toBe('1500.00 EUR');
    expect(fitScale(at('1.5', 1)).toString()).toBe('1.50 EUR');
    expect(at('1500', 0).fitScale().toString()).toBe('1500.00 EUR');
  });

  it('trims to the minimum, and keeps digits that matter', () => {
    expect(fitScale(at('1.5', 8)).toString()).toBe('1.50 EUR');
    expect(fitScale(at('1.2345', 4)).toString()).toBe('1.2345 EUR');
    expect(fitScale(at('1.234500', 6)).toString()).toBe('1.2345 EUR');
  });

  it('handles zero and negative amounts', () => {
    expect(fitScale(at('0', 0)).toString()).toBe('0.00 EUR');
    expect(fitScale(at('0', 8)).toString()).toBe('0.00 EUR');
    expect(fitScale(at('-3', 0)).toString()).toBe('-3.00 EUR');
    expect(fitScale(at('-1.5', 8)).toString()).toBe('-1.50 EUR');
  });

  it('follows the currency’s exponent', () => {
    expect(fitScale(at('1500.000', 3, 'JPY')).toString()).toBe('1500 JPY');
    expect(fitScale(at('1500', 0, 'JPY')).toString()).toBe('1500 JPY');
    expect(fitScale(at('1.5', 1, 'KWD')).toString()).toBe('1.500 KWD');
    expect(fitScale(at('1.5', 6, 'KWD')).toString()).toBe('1.500 KWD');
  });

  it('takes a minimum below or above the exponent', () => {
    expect(fitScale(at('1500', 2), 0).toString()).toBe('1500 EUR');
    expect(fitScale(at('1.50', 2), 1).toString()).toBe('1.5 EUR');
    expect(fitScale(at('1.5', 1), 4).toString()).toBe('1.5000 EUR');
  });

  it('works with bigint amounts, and pads across 2^53', () => {
    const large = fromMinor(10n ** 30n, 'EUR', 8);
    expect(fitScale(large).toString()).toBe('10000000000000000000000.00 EUR');
    expect(fitScale(large).minor).toBe(10n ** 24n);

    const edge = fromMinor(Number.MAX_SAFE_INTEGER, 'EUR', 0);
    expect(fitScale(edge).minor).toBe(900_719_925_474_099_100n);
    expect(fitScale(fitScale(edge), 0).minor).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('returns the value itself when the scale is already right', () => {
    for (const value of [at('1.50', 2), at('1.2345', 4), at('1500', 0, 'JPY')]) {
      expect(fitScale(value)).toBe(value);
      expect(trimScale(value)).toBe(value);
    }
  });

  it.each([-1, 1.5, 1001, NaN])('refuses the minimum %d as trimScale does', (minimum) => {
    const value = at('1.5', 1);
    expect(() => trimScale(value, minimum)).toThrow(RangeError);
    let message = '';
    try {
      trimScale(value, minimum);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(() => fitScale(value, minimum)).toThrow(RangeError);
    expect(() => fitScale(value, minimum)).toThrow(message);
  });

  it('is the smallest exact scale at least the minimum', () => {
    const scales = fc.integer({ min: 0, max: 20 });
    fc.assert(
      fc.property(fc.bigInt(), scales, scales, (units, scale, minimum) => {
        const value = fromMinor(units, 'EUR', scale);
        const fitted = fitScale(value, minimum);
        expect(fitted.equals(value)).toBe(true);
        expect(fitted.scale).toBe(Math.max(minimum, trimScale(value, 0).scale));
      }),
    );
  });
});
