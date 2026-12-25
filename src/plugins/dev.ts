/**
 * `@ducatjs/money/dev`: for development only. Once imported, calling a method whose module isn't
 * imported throws an error that says what to import, where JavaScript alone says only
 * "m.addTax is not a function":
 *
 *     import '@ducatjs/money/dev';
 *
 * The stubs live on an object between Money.prototype and Object.prototype, so a method installed
 * on Money.prototype, before or after this module loads, hides its stub, and `extendMoney` (which
 * looks at own properties) doesn't see them. It installs no method, registers no currency, imports
 * none of the modules it names, and declares no types: TypeScript still reports a missing import.
 */
import { make } from '../money.js';

// The methods each entry installs. test/dev.test.ts holds this equal to what the entries install.
const METHODS = {
  '@ducatjs/money':
    'add subtract multiply divide negate abs round toScale compare equals identical lessThan ' +
    'lessThanOrEqual greaterThan greaterThanOrEqual isZero isPositive isNegative sign min max ' +
    'clamp with majorPart minorPart hasFraction toDecimal toMinor toMinorNumber toNumber toScaledUnits',
  '@ducatjs/money/adyen': 'toAdyen',
  '@ducatjs/money/allocate': 'allocate split instalments schedule chunk',
  '@ducatjs/money/braintree': 'toBraintree',
  '@ducatjs/money/cash': 'cashRound roundToIncrement',
  '@ducatjs/money/checkout': 'toCheckout toCheckoutAmount',
  '@ducatjs/money/convert': 'convert',
  '@ducatjs/money/exact': 'exact addTaxExact extractTaxExact multiplyExact',
  '@ducatjs/money/fixed/money': 'toFixedPoint',
  '@ducatjs/money/format': 'format formatToParts',
  '@ducatjs/money/klarna': 'toKlarna',
  '@ducatjs/money/math': 'ratioOf divideToIntegral remainder trimScale fitScale',
  '@ducatjs/money/paypal': 'toPayPal toPayPalValue',
  '@ducatjs/money/prisma': 'toDecimalValue',
  '@ducatjs/money/stripe': 'toStripe toStripeAmount',
  '@ducatjs/money/tax': 'percentage discount addTax extractTax',
};

// marks the object of stubs, so loading this module again (hot reload) adds no second one
const STUBS = Symbol.for('@ducatjs/money/dev');

function install(): void {
  const prototype = Object.getPrototypeOf(make('XXX', 0, 0)) as object;
  if (STUBS in prototype) {
    return;
  }
  const stubs = Object.create(Object.getPrototypeOf(prototype) as object) as object;
  Object.defineProperty(stubs, STUBS, { value: true });
  for (const [entry, names] of Object.entries(METHODS)) {
    for (const name of names.split(' ')) {
      const quoted = `'${entry}'`;
      // the core operations are also plain functions of /fn; with() is only a method
      const orFunction =
        entry === '@ducatjs/money' && name !== 'with'
          ? `, or use ${name}() from @ducatjs/money/fn`
          : '';
      const message = `${name} comes from ${entry}: import ${quoted}${orFunction}`;
      Object.defineProperty(stubs, name, {
        value: () => {
          throw new TypeError(message);
        },
        // writable, or assigning Money.prototype[name] would throw in strict mode
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  }
  Object.setPrototypeOf(prototype, stubs);
}

install();
