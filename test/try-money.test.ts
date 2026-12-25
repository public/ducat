import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as fn from '../src/fn.js';
import { money, tryMoney, type Money, type MoneyOptions } from '../src/index.js';

type Outcome = { value: Money } | { error: Error };

function outcome(run: () => Money): Outcome {
  try {
    return { value: run() };
  } catch (error) {
    return { error: error as Error };
  }
}

// untyped calls: the table holds values the types refuse
const call = money as (...args: unknown[]) => Money;
const tryCall = tryMoney as (...args: unknown[]) => Money | undefined;

const AMOUNTS: unknown[] = [
  '12.34',
  '-0.05',
  '+7',
  '1.5e3',
  '1.005',
  '1.2300',
  'n/a',
  '',
  '.5',
  '5.',
  ' 1',
  '1,000',
  '1e1001',
  `0.${'1'.repeat(1001)}`,
  '9'.repeat(40),
  0,
  -0,
  12,
  12.34,
  0.1 + 0.2,
  1 / 3,
  2 ** 60,
  NaN,
  Infinity,
  -Infinity,
  0n,
  10n ** 30n,
];
const WRONG_TYPES: unknown[] = [null, undefined, true, {}, [], Symbol('amount')];
const CURRENCIES: unknown[] = ['EUR', 'JPY', 'KWD', 'XXXX', 'eur', 'toString', '', null, undefined];
const OPTIONS: unknown[] = [
  undefined,
  null,
  {},
  { scale: undefined },
  { scale: 0 },
  { scale: 4 },
  { scale: 20, rounding: null },
  { rounding: undefined },
  { rounding: null },
  { rounding: 'halfEven' },
  { rounding: 'unnecessary' },
  { scale: 1, rounding: 'floor' },
];

/** What tryMoney must do where money() does `expected`, for options that are valid. */
function expectSame(args: unknown[], expected: Outcome): void {
  const [amount] = args;
  if ('value' in expected) {
    const actual = tryCall(...args);
    expect(actual).toStrictEqual(expected.value);
  } else if (expected.error instanceof TypeError) {
    expect(() => tryCall(...args)).toThrow(TypeError);
    expect(() => tryCall(...args)).toThrow(expected.error.message);
  } else {
    expect([amount, tryCall(...args)]).toStrictEqual([amount, undefined]);
  }
}

describe('tryMoney', () => {
  it('gives what money() gives, or undefined for a refused amount or currency', () => {
    expect.hasAssertions();
    for (const amount of [...AMOUNTS, ...WRONG_TYPES]) {
      for (const currency of CURRENCIES) {
        for (const options of OPTIONS) {
          const args = [amount, currency, options];
          expectSame(
            args,
            outcome(() => call(...args)),
          );
        }
      }
    }
  });

  it('gives what money() gives for any string', () => {
    fc.assert(
      fc.property(fc.oneof(fc.string(), fc.double().map(String)), (amount) => {
        const args = [amount, 'EUR'];
        expectSame(
          args,
          outcome(() => call(...args)),
        );
      }),
    );
  });

  it('returns undefined for the cases callers meet', () => {
    expect(tryMoney('n/a', 'EUR')).toBeUndefined();
    expect(tryMoney(NaN, 'EUR')).toBeUndefined();
    expect(tryMoney('1', 'XXXX')).toBeUndefined();
    expect(tryMoney('1.005', 'EUR')).toBeUndefined();
    expect(String(tryMoney('1.00', 'EUR'))).toBe('1.00 EUR');
  });

  // The departure from money() is in the last case here: money() only looks at a rounding mode when
  // it has to round, and tryMoney() refuses an unknown one whatever the amount is.
  const BAD_OPTIONS = [
    { scale: -1 },
    { scale: 1.5 },
    { scale: 1001 },
    { scale: NaN },
    { scale: null },
    { rounding: 'halfUp' },
    { rounding: '' },
  ] as unknown as MoneyOptions[];

  it.each(BAD_OPTIONS)('throws money()’s error for %o, whatever the rest is', (options) => {
    // the option's own error: the amount and currency are good, and the amount needs rounding
    // (or has too many decimals for any scale that could be read)
    const expected = outcome(() => money('0.0000001', 'EUR', options));
    if (!('error' in expected)) {
      throw new Error('money() accepted the option');
    }
    for (const amount of [...AMOUNTS, ...WRONG_TYPES]) {
      for (const currency of CURRENCIES) {
        const actual = outcome(() => tryCall(amount, currency, options)!);
        const thrown = 'error' in actual ? actual.error : undefined;
        expect(thrown?.constructor).toBe(expected.error.constructor);
        expect(thrown?.message).toBe(expected.error.message);
      }
    }
  });

  const NOT_STRINGS: unknown[] = [
    null,
    undefined,
    5,
    {},
    { toString: null },
    Object.create(null),
    Symbol('currency'),
    ['EUR'],
  ];

  it('returns undefined for a currency that is not a string', () => {
    for (const currency of NOT_STRINGS) {
      expect(tryCall('1', currency)).toBeUndefined();
      expect(() => tryCall('1', currency, { scale: -1 })).toThrow(RangeError);
    }
  });

  it('does not swallow other errors', () => {
    const options = {
      get rounding(): never {
        throw new EvalError('from the caller');
      },
    };
    expect(() => tryMoney('1', 'EUR', options)).toThrow(EvalError);
  });

  it('is the same function in /fn', () => {
    expect(fn.tryMoney).toBe(tryMoney);
  });
});
