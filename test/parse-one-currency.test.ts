// parse with one currency registered, as a program on @ducatjs/money/fn has it: it knows another
// currency's code from Intl, not from the registry. Run in its own file: nothing else is registered.
import { expect, it } from 'vitest';
// @ducatjs/money/fn and @ducatjs/money/iso/EUR; /parse would register every code
import '../src/generated/iso/EUR.js';
import { isCurrency, parse } from '../src/fn.js';

it("refuses another currency's code or symbol that isn't registered", () => {
  expect(isCurrency('USD')).toBe(false);
  expect(() => parse('USD 12.50', 'EUR', 'en-US')).toThrow(SyntaxError);
  expect(() => parse('$12.50', 'EUR', 'en-US')).toThrow(SyntaxError);
  expect(parse('€12.50', 'EUR', 'en-US').toString()).toBe('12.50 EUR');
});
