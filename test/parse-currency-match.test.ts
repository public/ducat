// parse checks the currency named in the text against the `currency` argument: a code or a symbol
// of another currency throws, a symbol several currencies share passes when the argument is one of
// them, and text that is no currency is left alone. parseMoney settles the currency itself and is
// not held to this.
import '../src/plugins/core.js';
import { describe, expect, it } from 'vitest';
import { ISO_EXPONENTS, ISO_NON_MONETARY } from '../src/currency.js';
import { currencyContext, defineCurrency, money, toDecimal } from '../src/fn.js';
import { parse, parseMoney } from '../src/parse.js';

const read = (text: string, currency: string, locale?: string) =>
  toDecimal(parse(text, currency, locale));

describe('parse: the currency in the text must be the argument', () => {
  it.each([
    ['£12.50', 'EUR', 'en-GB'],
    ['USD 12.50', 'EUR', 'en-GB'],
    ['$12.50', 'EUR', 'en-US'],
    ['12.50 $.', 'EUR', 'en-US'],
    ['12.50 USD.', 'EUR', 'en-US'],
    ['USD$12.50', 'EUR', 'en-US'],
    ['$USD 12.50', 'EUR', 'en-US'],
    ['-£12.50', 'EUR', 'en-GB'],
    ['(US$ 12.50)', 'EUR', 'en-GB'],
    ['R$ 12,50', 'EUR', 'pt-BR'],
    ['12,50 kr', 'EUR', 'sv-SE'],
    // codes of money that no longer exists, or never was
    ['XAU 12.50', 'EUR', 'en-US'],
    ['XCG 12.50', 'EUR', 'en-US'],
    ['ZWG 12.50', 'EUR', 'en-US'],
    ['SLE 12.50', 'EUR', 'en-US'],
    // the locale's own meaning wins, English only if it has none
    ['$12,50', 'TWD', 'de-DE'],
    // a symbol the locale doesn't give the currency
    ['$12.50', 'USDC', 'en-US'],
    ['€12.50', 'USD', 'en-US'],
  ])('throws for %s as %s in %s', (text, currency, locale) => {
    expect(() => parse(text, currency, locale)).toThrow(SyntaxError);
  });

  it('throws with the default locale too', () => {
    expect(() => parse('USD 12.50', 'EUR')).toThrow(SyntaxError);
    expect(read('EUR 12.50', 'EUR')).toBe('12.50');
  });

  it('accepts a symbol the currency shares, where the locale writes it so', () => {
    expect(read('$12.50', 'USD', 'en-US')).toBe('12.50');
    expect(read('$12.50', 'CAD', 'en-US')).toBe('12.50');
    expect(read('$12.50', 'MXN', 'en-US')).toBe('12.50');
    expect(read('12,50 kr', 'SEK', 'sv-SE')).toBe('12.50');
    expect(read('US$12.50', 'USD', 'en-GB')).toBe('12.50');
    expect(read('USD 12.50', 'USD', 'en-GB')).toBe('12.50');
    expect(read('$USD 12.50', 'USD', 'en-US')).toBe('12.50');
  });

  it('leaves text that is no currency alone, as before', () => {
    expect(read('about 12.50', 'EUR', 'en-US')).toBe('12.50');
    expect(read('12.50 abc', 'EUR', 'en-US')).toBe('12.50');
    expect(read('ABC 12.50', 'EUR', 'en-US')).toBe('12.50');
    expect(read('12.50 ₿', 'EUR', 'en-US')).toBe('12.50');
    expect(read('12.50 US dollars', 'EUR', 'en-US')).toBe('12.50');
    expect(read('usd 12.50', 'EUR', 'en-US')).toBe('12.50');
  });

  it('takes a word that is a code or a symbol for it', () => {
    expect(() => parse('ALL 12.50', 'EUR', 'en-US')).toThrow(SyntaxError);
    expect(() => parse('12K', 'EUR', 'en-US')).toThrow(SyntaxError);
  });

  it('names Intl-only notations, with parseMoney and symbols as the way out', () => {
    expect(() => parse('Rs 12.50', 'INR', 'en-IN')).toThrow(SyntaxError);
    expect(() => parse('C$12.50', 'CAD', 'en-US')).toThrow(SyntaxError);
    expect(read('Rs. 12.50', 'INR', 'en-IN')).toBe('12.50');
    expect(read('₹12.50', 'INR', 'en-IN')).toBe('12.50');
    const rs = parseMoney('Rs 12.50', 'en-IN', { symbols: { Rs: 'INR' } });
    expect(rs.toString()).toBe('12.50 INR');
    const c = parseMoney('C$12.50', 'en-US', { symbols: { C$: 'CAD' } });
    expect(c.toString()).toBe('12.50 CAD');
  });

  // the symbols looked for are those of the runtime's own list, which differs: Node's has no DEM,
  // whose symbol de writes as DM
  it('refuses DM as EUR where the runtime lists DEM, and reads past it elsewhere', () => {
    if (Intl.supportedValuesOf('currency').includes('DEM')) {
      expect(() => parse('12,50 DM', 'EUR', 'de-DE')).toThrow(SyntaxError);
    } else {
      expect(read('12,50 DM', 'EUR', 'de-DE')).toBe('12.50');
    }
  });

  // Intl doesn't name every one of these on every runtime (Deno), and parse lists those it lacks:
  // a new ISO code fails here on such a runtime until it is listed. XAD is left out by name: ISO
  // 4217 lists it, Node's Intl doesn't name it, and parse reads past it there too.
  it('refuses every ISO 4217 code of another currency', () => {
    const read12 = (code: string) => () =>
      parse(`${code} 12.50`, code === 'EUR' ? 'USD' : 'EUR', 'en-US');
    const accepted = [...Object.keys(ISO_EXPONENTS), ...ISO_NON_MONETARY].filter((code) => {
      if (code === 'XAD') {
        return false;
      }
      try {
        read12(code)();
        return true;
      } catch (error) {
        expect(error).toBeInstanceOf(SyntaxError);
        return false;
      }
    });
    expect(accepted).toEqual([]);
  });

  // withdrawn codes are known only where Intl names them: Node and Bun do, Deno doesn't
  it('refuses DEM as EUR where the runtime names DEM, as Node and Bun do', () => {
    const names = new Intl.DisplayNames('en', { type: 'currency', fallback: 'none' });
    const isNamed = names.of('DEM') !== undefined;
    if (!('Deno' in globalThis)) {
      expect(isNamed).toBe(true);
    }
    if (isNamed) {
      expect(() => parse('DEM 12.50', 'EUR', 'en-US')).toThrow(SyntaxError);
    } else {
      expect(read('DEM 12.50', 'EUR', 'en-US')).toBe('12.50');
    }
  });

  it('checks a custom currency, and reads its own code', () => {
    defineCurrency('ZZX', 2);
    expect(read('ZZX 12.50', 'ZZX', 'en-US')).toBe('12.50');
    expect(() => parse('USD 12.50', 'ZZX', 'en-US')).toThrow(SyntaxError);
    expect(() => parse('$12.50', 'ZZX', 'en-US')).toThrow(SyntaxError);
  });

  it('is not relaxed by lenient, which is about group separators', () => {
    expect(() => parse('£12.50', 'EUR', 'en-GB', { lenient: true })).toThrow(SyntaxError);
  });

  it('is checked by a context that parses', () => {
    const eur = currencyContext('EUR', { locale: 'en-GB', parse });
    expect(() => eur.parse('£12.50')).toThrow(SyntaxError);
    expect(toDecimal(eur.parse('€12.50'))).toBe('12.50');
  });
});

describe('parseMoney settles the currency itself', () => {
  it('reads what the caller said a symbol means, whatever the locale says', () => {
    expect(parseMoney('$12.50', 'en-US', { symbols: { $: 'EUR' } }).toString()).toBe('12.50 EUR');
    expect(parseMoney('$12,50', 'de-DE', { currencies: ['TWD'] }).toString()).toBe('12.50 TWD');
    expect(parseMoney('£12,50', 'de-DE', { currencies: ['FKP'] }).toString()).toBe('12.50 FKP');
  });

  it('still rejects what it rejected', () => {
    expect(() => parseMoney('£12.50', 'en-GB', { hint: 'EUR' })).toThrow(SyntaxError);
    expect(money('12.50', 'EUR').toString()).toBe('12.50 EUR');
  });
});

describe('parse: the longest symbol wins', () => {
  const nb = '\u00a0';
  it.each([
    [`12,50 $${nb}US`, 'CAD'],
    [`12,50 $${nb}AU`, 'CAD'],
    [`12,50 $${nb}AU`, 'USD'],
    [`12,50 $${nb}US environ`, 'CAD'],
    [`environ 12,50 $${nb}HK`, 'CAD'],
  ])('refuses %j as %s in fr-CA', (text, currency) => {
    expect(() => parse(text, currency, 'fr-CA')).toThrow(SyntaxError);
  });

  it.each([
    [`12,50 $${nb}US`, 'USD'],
    [`12,50 $${nb}US environ`, 'USD'],
    ['12,50 $', 'CAD'],
    ['12,50 $', 'USD'],
    // Intl has no such symbol in fr-CA, so "CA" is not looked for
    [`12,50 $${nb}CA`, 'USD'],
  ])('reads %j as %s in fr-CA', (text, currency) => {
    expect(read(text, currency, 'fr-CA')).toBe('12.50');
  });
});

describe('parse: a currency reads its own longer text', () => {
  it.each([1, -1234])("reads XAF's Persian name, which begins with XOF's symbol (%d)", (amount) => {
    const text = new Intl.NumberFormat('fa', {
      style: 'currency',
      currency: 'XAF',
      currencyDisplay: 'name',
    }).format(amount);
    expect(text).toContain('CFA');
    expect(toDecimal(parse(text, 'XAF', 'fa'))).toBe(String(amount));
  });
});
