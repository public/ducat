// A currency that isn't a string (plain JavaScript, unchecked JSON) is refused: looked up as a key,
// ['EUR'] would find "EUR" and the Money would hold the array itself.
import { describe, expect, it } from 'vitest';
import { fromAdyen } from '../src/adyen.js';
import { fromBraintree } from '../src/braintree.js';
import { fromCheckout } from '../src/checkout.js';
import { convert, convertDetailed } from '../src/convert.js';
import { exact, sumExact } from '../src/exact.js';
import { fixed } from '../src/fixed.js';
import '../src/plugins/fixed-money.js';
import {
  currencyExponent,
  defineCurrency,
  fromMinor,
  isCurrency,
  money,
  sum,
  tryMoney,
  zero,
} from '../src/index.js';
import { fromKlarna } from '../src/klarna.js';
import { fromPayPal } from '../src/paypal.js';
import { parse } from '../src/parse.js';
import { roundingPolicy } from '../src/policy.js';
import { exchangeRate } from '../src/rate.js';
import { fromStripe } from '../src/stripe.js';
import { fromDineroObject, fromMinorUnits } from '../src/wire.js';

const NOT_STRINGS: [string, unknown][] = [
  ['an array', ['EUR']],
  ['a boxed string', new String('EUR')],
  ['an object with toString', { toString: () => 'EUR', toUpperCase: () => ['EUR'] }],
  ['an object without a prototype', Object.create(null)],
  ['a symbol', Symbol('EUR')],
  ['a number', 978],
  ['null', null],
  ['undefined', undefined],
];

// a policy with its own scale never needs the currency's exponent
const fourDecimals = roundingPolicy({ scale: 4, rounding: 'halfEven' });
const eur = money('1', 'EUR');

// every public way to choose the currency of a new value
const CONSTRUCTORS: Record<string, (currency: never) => unknown> = {
  money: (c) => money('1', c),
  'money with a scale': (c) => money(1, c, { scale: 2 }),
  fromMinor: (c) => fromMinor(1, c),
  zero: (c) => zero(c),
  'sum of an empty list': (c) => sum([], c),
  parse: (c) => parse('1.00', c, 'en'),
  'Fixed#toMoney': (c) => fixed('1').toMoney(c),
  'convert with a bare rate': (c) => convert(eur, c, '1.1'),
  'convert with a bare rate and a policy': (c) => convert(eur, c, '1.1', fourDecimals),
  'Rate#convert': (c) => exchangeRate('EUR', c, '1.1').convert(eur),
  'Rate#convert with a policy': (c) => exchangeRate('EUR', c, '1.1').convert(eur, fourDecimals),
  'ExactMoney#convert': (c) => exact(eur).convert(exchangeRate('EUR', c, '1.1')),
  convertDetailed: (c) =>
    convertDetailed(eur, exchangeRate('EUR', c, '1.1'), 'halfEven', { scale: 4 }),
  'sumExact of an empty list': (c) => sumExact([], c),
};

describe('a currency that is not a string', () => {
  it.each(NOT_STRINGS)('%s: every constructor throws, saying so', (_, currency) => {
    // what each constructor did, so that a failure names it
    const outcomes = Object.entries(CONSTRUCTORS)
      // null or undefined reads as left out, so sumExact's own message applies
      .filter(([name]) => !(currency == null && name.startsWith('sum')))
      .map(([name, construct]) => {
        try {
          construct(currency as never);
          return [name, 'no error'];
        } catch (error) {
          const { message } = error as Error;
          // parse() hands the code to Intl first, which may refuse it in its own words
          const expected =
            name === 'parse' ||
            (error instanceof RangeError && message === 'Unknown currency: not a string');
          return [name, expected ? 'refused' : String(error)];
        }
      });
    expect(outcomes).toStrictEqual(outcomes.map(([name]) => [name, 'refused']));
  });

  // These look at the code themselves first (a table of their own, a shape check, toUpperCase), so
  // some refuse it in their own words, and toUpperCase turns a boxed string into a string.
  it.each(NOT_STRINGS)('%s: the readers never hand it to a Money', (_, currency) => {
    const c = currency as never;
    for (const read of [
      () => fromStripe(100, c),
      () => fromAdyen({ value: 100, currency: c }),
      () => fromPayPal({ value: '1.00', currency_code: c }),
      () => fromCheckout(100, c),
      () => fromBraintree('1.00', c),
      () => fromKlarna(100, c),
      () => fromMinorUnits({ value: 1, currency: c }),
      () => fromDineroObject({ amount: 1, currency: c, precision: 2 }),
    ]) {
      let value: { currency: unknown } | undefined;
      try {
        value = read();
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        continue;
      }
      expect(typeof value.currency).toBe('string');
    }
  });

  it.each(NOT_STRINGS)('%s: is no currency, and tryMoney gives undefined', (_, currency) => {
    expect(isCurrency(currency as never)).toBe(false);
    expect(tryMoney('1', currency as never)).toBeUndefined();
  });
});

// as keys they read as "QQQ" and would redefine it, past the check for another exponent
describe('defineCurrency with a code that is not a string', () => {
  defineCurrency('QQQ', 8);
  let reads = 0;
  // a different string on a later read, to pass the ISO check and then write EUR
  const shifting = { toString: () => (++reads > 2 ? 'EUR' : 'ZZA') };

  it.each([
    ['an array', ['QQQ']],
    ['a boxed string', new String('QQQ')],
    ['an object whose toString changes its answer', shifting],
    ['an object without a prototype', Object.create(null)],
    ['a symbol', Symbol('QQQ')],
    ['null', null],
  ])('refuses %s and leaves every exponent alone', (_, code) => {
    expect(() => defineCurrency(code as never, 5)).toThrow(
      new RangeError('Unknown currency: not a string'),
    );
    expect(currencyExponent('QQQ')).toBe(8);
    expect(currencyExponent('EUR')).toBe(2);
    expect(isCurrency('null')).toBe(false);
  });
});

describe('rounding: null', () => {
  it('checks a float for 15 significant digits, as rounding left out does', () => {
    const options = { scale: 20, rounding: null as never };
    expect(() => money(0.1 + 0.2, 'EUR', options)).toThrow(/more than 15 significant digits/);
    expect(() => fixed(0.1 + 0.2, options)).toThrow(/more than 15 significant digits/);
    expect(tryMoney(0.1 + 0.2, 'EUR', options)).toBeUndefined();
  });

  it('otherwise reads as left out', () => {
    const rounding = null as never;
    expect(String(money(1.5, 'EUR', { rounding }))).toBe('1.50 EUR');
    expect(() => money('1.005', 'EUR', { rounding })).toThrow(/more than 2 decimal places/);
    expect(String(fixed(1.5, { rounding }))).toBe('1.5');
  });
});
