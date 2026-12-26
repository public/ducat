// What makes parse's amount negative: a minus sign that isn't part of a word, and parentheses that
// enclose the number. A remark beside the number adds no sign (docs/reference/parse.md).
import '../src/plugins/core.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { money, toDecimal } from '../src/fn.js';
import { format } from '../src/format.js';
import { parse, parseMoney } from '../src/parse.js';

const read = (text: string, currency = 'USD', locale = 'en') =>
  toDecimal(parse(text, currency, locale));

describe('parse: signs', () => {
  it.each([
    '(12.50)',
    '($12.50)',
    '(12.50 USD)',
    'USD (12.50)',
    '(12.50 (net))',
    '((net) 12.50)',
    '(12.50) (net)',
    '(a) (12.50)',
    '((12.50))',
    '-12.50',
    '−12.50',
    '12.50-',
    'USD-12.50',
    'US$-12.50',
    'Total - 12.50',
    'net -12.50',
    '12.50 (-)',
    '12.50 non-refundable -',
  ])('%s is negative', (text) => {
    expect(read(text)).toBe('-12.50');
  });

  it.each([
    '12.50 (incl. VAT)',
    '$12.50 (USD)',
    'Total (net) 12.50',
    '(a) 12.50',
    '12.50 ()',
    '() 12.50',
    '12.50 (a) (b)',
    'pre-tax 12.50',
    '12.50 non-refundable',
    '12.50 non−refundable',
    '12.50 (pre-tax)',
    // letters outside the BMP are letters too
    '𝒜-𝒜 12.50',
    '12.50 𝒜-𝒜',
    // judged on the text as typed, though USD itself is set aside
    '12.50 non-USD',
  ])('%s is positive', (text) => {
    expect(read(text)).toBe('12.50');
  });

  it.each([
    '(12.50',
    '12.50)',
    ')12.50(',
    '((12.50)',
    '(12.50))',
    '(a 12.50',
    '12.50 (USD',
    'a) 12.50',
    '12.50 )(',
  ])('%s has a parenthesis without its partner', (text) => {
    expect(() => parse(text, 'USD', 'en')).toThrow(SyntaxError);
    expect(() => parse(text, 'USD', 'en', { lenient: true })).toThrow(SyntaxError);
  });

  it('reads a remark in another locale', () => {
    expect(read('12,50 € (netto)', 'EUR', 'de-DE')).toBe('12.50');
  });

  it("reads past a parenthesis that is part of a name the runtime doesn't have", () => {
    expect(read('1.0000 (UF)', 'CLF')).toBe('1.0000');
  });

  it('still refuses another currency inside a remark', () => {
    expect(() => parse('12.50 (EUR)', 'USD', 'en')).toThrow(/is not USD/);
  });
});

describe('parseMoney: signs', () => {
  const detect = (text: string, options?: Parameters<typeof parseMoney>[2]) =>
    toDecimal(parseMoney(text, 'en', options));

  it('reads them as parse does', () => {
    expect(detect('12.50 (EUR)')).toBe('12.50');
    expect(detect('EUR 12.50 (EUR)')).toBe('12.50');
    expect(detect('(12.50 EUR)')).toBe('-12.50');
    expect(detect('(12.50) EUR')).toBe('-12.50');
    expect(detect('(12.50 (EUR))')).toBe('-12.50');
    expect(detect('EUR-12.50')).toBe('-12.50');
    expect(detect('12.50 () EUR')).toBe('12.50');
    expect(detect('12.50 ()', { hint: 'EUR', lenient: true })).toBe('12.50');
    expect(detect('(12.50)', { hint: 'EUR', lenient: true })).toBe('-12.50');
    expect(detect('12.50 (bucks)', { symbols: { bucks: 'USD' } })).toBe('12.50');
    expect(detect('(12.50 bucks)', { symbols: { bucks: 'USD' } })).toBe('-12.50');
  });

  it.each(['(12.50 EUR', '12.50 EUR)', ')12.50( EUR'])(
    '%s has a parenthesis without its partner',
    (text) => {
      expect(() => parseMoney(text, 'en')).toThrow(SyntaxError);
    },
  );
});

describe('parse: a remark never changes the sign', () => {
  // those of these the runtime has data for (Deno has no fy)
  const LOCALES = Intl.NumberFormat.supportedLocalesOf([
    'en',
    'en-US',
    'de-DE',
    'de-CH',
    'fr-FR',
    'es-PE',
    'ar-EG',
    'fy',
    'nl',
    'ja',
  ]);
  const amount = fc
    .bigInt({ min: -(10n ** 12n), max: 10n ** 12n })
    .map(
      (minor) =>
        `${minor < 0n ? '-' : ''}${abs(minor) / 100n}.${String(abs(minor) % 100n).padStart(2, '0')}`,
    );

  it('in parentheses or with a hyphen, before or after a formatted amount', () => {
    fc.assert(
      fc.property(
        amount,
        fc.constantFrom('USD', 'EUR', 'CHF', 'PEN'),
        fc.constantFrom(...LOCALES),
        fc.constantFrom('symbol', 'narrowSymbol', 'code', 'name' as const),
        fc.constantFrom('standard', 'accounting' as const),
        fc.constantFrom('', 'Total (net) ', 'pre-tax ', '(incl. tax) '),
        fc.constantFrom('', ' (incl. VAT)', ' non-refundable', ' (netto)', ' (pre-tax)'),
        (value, currency, locale, currencyDisplay, currencySign, before, after) => {
          const written = format(money(value, currency), locale, {
            currencyDisplay: currencyDisplay as 'symbol',
            currencySign: currencySign as 'standard',
          });
          expect(read(before + written + after, currency, locale)).toBe(value);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

// Swiss prices write "no centimes" after the dot: `CHF 12.-` is twelve francs, not minus twelve.
describe('parse: the dash that stands for no centimes', () => {
  it.each([
    ['CHF 12.-', '12.00'],
    ['Fr. 12.-', '12.00'],
    ['12.- CHF', '12.00'],
    ['CHF 12.−', '12.00'],
    ['CHF 12.--', '12.00'],
    ['CHF 12.-−', '12.00'],
    ['CHF 12.−-', '12.00'],
    ['1’200.-', '1200.00'],
    ["1'200.-", '1200.00'],
    ['CHF 12.50.-', '12.50'],
    ['-12.-', '-12.00'],
    ['CHF −12.--', '-12.00'],
    ['(12.-)', '-12.00'],
    ['(CHF 12.--)', '-12.00'],
    ['12.- -', '-12.00'],
    ['12-', '-12.00'],
    ['12 -', '-12.00'],
    ['12. -', '-12.00'],
    ['12--', '-12.00'],
  ])('%s is %s', (text, amount) => {
    expect(read(text, 'CHF', 'de-CH')).toBe(amount);
  });

  it('is read so in any locale', () => {
    expect(read('12.-')).toBe('12.00');
    expect(read('$12.-')).toBe('12.00');
    expect(read('12.- €', 'EUR', 'de-DE')).toBe('12.00');
    // the dot is de-DE's group separator too: the one after the last digit is still the mark's
    expect(read('1.200.-', 'EUR', 'de-DE')).toBe('1200.00');
  });

  it('is read so by parseMoney', () => {
    const detect = (text: string) => toDecimal(parseMoney(text, 'de-CH'));
    expect(detect('CHF 12.-')).toBe('12.00');
    expect(detect('1’200.- CHF')).toBe('1200.00');
    expect(detect('CHF 12.--')).toBe('12.00');
    expect(detect('-12.- CHF')).toBe('-12.00');
  });

  it.each([
    ['12.–', 'CHF', 'de-CH'],
    ['12.—', 'CHF', 'de-CH'],
    ['12,-', 'CHF', 'de-CH'],
    ['12:-', 'CHF', 'de-CH'],
    ['12,-', 'EUR', 'de-DE'],
    ['12,- €', 'EUR', 'nl-NL'],
  ])('%s as %s in %s is still refused', (text, currency, locale) => {
    expect(() => parse(text, currency, locale)).toThrow(SyntaxError);
  });
});
