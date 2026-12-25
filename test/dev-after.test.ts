// @ducatjs/money/dev loaded after the root entry and every module: it replaces nothing.
// test/dev.test.ts has the other order.
import { expect, it } from 'vitest';
import '../src/plugins/all.js';
import { extendMoney, money } from '../src/index.js';

const proto = Object.getPrototypeOf(money('1', 'EUR')) as Record<string, unknown>;
const descriptors = () =>
  Reflect.ownKeys(proto).map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)!] as const);
const before = descriptors();

it('leaves every method installed before it as it was', async () => {
  await import('../src/plugins/dev.js');
  expect(descriptors()).toStrictEqual(before);
  const stubs = Object.getPrototypeOf(proto) as Record<string, unknown>;
  const price = money('1', 'EUR') as unknown as Record<string, unknown>;
  const stubbed = Object.getOwnPropertyNames(stubs);
  // names whose stub shows through: there must be none
  expect(stubbed.filter((name) => price[name] === stubs[name])).toStrictEqual([]);
  expect(stubbed).toContain('addTax');
  expect(() => extendMoney({ addTax: () => 0 })).toThrow(/already defined/);
});
