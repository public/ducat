// The symbol tables parse and parseMoney build from Intl are cached: a table costs some 300 Intl
// formatters, so building one is what these tests count. Run in its own file: the cache starts empty.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse, parseMoney } from '../src/entries/parse.js';

const RealNumberFormat = Intl.NumberFormat;
let formatters = 0;

beforeAll(() => {
  Intl.NumberFormat = class extends RealNumberFormat {
    constructor(...args: ConstructorParameters<typeof RealNumberFormat>) {
      super(...args);
      formatters++;
    }
  } as typeof Intl.NumberFormat;
});
afterAll(() => {
  Intl.NumberFormat = RealNumberFormat;
});

const built = (run: () => void) => {
  const before = formatters;
  run();
  return formatters - before;
};

/** Makes both functions look £ up in the locale's table. */
const read = (locale: string) => {
  expect(() => parse('£12', 'EUR', locale)).toThrow(SyntaxError);
  expect(() => parseMoney('£12', locale, { hint: 'EUR' })).toThrow(SyntaxError);
};

const LOCALES = (
  'de-DE fr-FR fr-CA ja-JP zh-CN ar-EG hi-IN pt-BR es-MX ru-RU ' +
  'ko-KR th-TH fa-IR sv-SE pl-PL tr-TR he-IL nl-NL it-IT uk-UA'
).split(' ');

describe('the cache of symbol tables', () => {
  it('builds each table once for twenty locales in turn', () => {
    expect(built(() => LOCALES.forEach(read))).toBeGreaterThan(0);
    expect(built(() => LOCALES.forEach(read))).toBe(0);
    expect(built(() => LOCALES.forEach(read))).toBe(0);
  });

  it('drops only the oldest tables when it is full', () => {
    // twenty more locales, two tables each: past the bound of 64 whatever English added
    const more = (
      'de-AT de-CH fr-BE fr-CH en-GB en-IN en-AU es-ES es-AR pt-PT ' +
      'it-CH nl-BE da-DK hr-HR fi-FI cs-CZ sk-SK hu-HU ro-RO el-GR'
    ).split(' ');
    more.forEach(read);
    const recent = [...LOCALES.slice(-5), ...more];
    expect(built(() => recent.forEach(read))).toBe(0);
    expect(built(() => read(LOCALES[0]!))).toBeGreaterThan(0);
  });
});
