// A program that imports only /fn and defines a core method name with extendMoney: the root entry,
// imported afterwards, must refuse to replace it. Run in its own file: each test file has its own
// module registry, so Money has no core methods here until the root entry is imported.
import { expect, it } from 'vitest';
import '../src/plugins/iso.js';
import { extendMoney, money } from '../src/fn.js';

it('importing the root entry after extendMoney({ add }) throws instead of replacing add', async () => {
  const userAdd = () => 'user';
  extendMoney({ add: userAdd });
  await expect(import('../src/index.js')).rejects.toThrow(/defined before the core methods/);
  expect((money('1', 'EUR') as unknown as { add: unknown }).add).toBe(userAdd);
});
