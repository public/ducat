// @ducatjs/money/dev loaded first, before the root entry and every module. Each test file has its
// own module registry, so nothing else has installed a method here. test/dev-after.test.ts has the
// other order. The tests run in the order written: each imports more than the one before.
import type { Plugin } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import '../src/plugins/dev.js';
import '../src/plugins/iso.js';
import * as fn from '../src/fn.js';
import { ENTRIES, methodsInstalledBy, ROOT, runFresh, specifierOf } from './dev-helpers.js';

const { extendMoney, isCurrency, isMoney, money } = fn;
type Methods = Record<string, (...args: unknown[]) => unknown>;
const proto = Object.getPrototypeOf(money('1', 'EUR')) as Methods;
const stubs = Object.getPrototypeOf(proto) as Methods;
const STUBBED = Object.getOwnPropertyNames(stubs);

function messageOf(name: string): string {
  try {
    (money('1', 'EUR') as unknown as Methods)[name]!();
  } catch (error) {
    if (error instanceof TypeError) {
      return error.message;
    }
    throw error;
  }
  throw new Error(`${name} did not throw`);
}

// method -> the entry its message says to import
const NAMED = new Map(
  STUBBED.map((name) => {
    const parts = /^(\S+) comes from (\S+): import '(\S+)'/.exec(messageOf(name));
    if (parts?.[1] !== name || parts[2] !== parts[3]) {
      throw new Error(`unexpected message for ${name}: ${messageOf(name)}`);
    }
    return [name, parts[3]!];
  }),
);

// Entries whose methods aren't checked, each with its reason. A new entry is checked by default.
const NOT_CHECKED = new Set([
  './dev', // the entry under test
  './testing/jest', // installs on Jest's global `expect`, and no method on Money
  './testing/vitest', // installs on Vitest's `expect`, which a bundle can't load; no method
]);

describe('@ducatjs/money/dev', () => {
  it('installs no method and registers no currency', async () => {
    const [own, eur] = await runFresh<[string[], boolean]>(
      `import './src/plugins/dev.ts';
       import { make } from './src/money.ts';
       import { isCurrency } from './src/fn.ts';
       const own = Object.getOwnPropertyNames(Object.getPrototypeOf(make('XXX', 0, 0)));
       export default [own, isCurrency('EUR')];`,
    );
    expect(own.toSorted()).toStrictEqual(['constructor', 'toJSON', 'toString']);
    expect(eur).toBe(false);
    expect(isCurrency('EUR')).toBe(true); // this file imported /iso
  });

  it('names the method and its import', () => {
    expect(messageOf('addTax')).toBe(
      "addTax comes from @ducatjs/money/tax: import '@ducatjs/money/tax'",
    );
    expect(messageOf('add')).toBe(
      "add comes from @ducatjs/money: import '@ducatjs/money', or use add() from @ducatjs/money/fn",
    );
    expect(messageOf('with')).toBe("with comes from @ducatjs/money: import '@ducatjs/money'");
    const withoutFunction = [...NAMED]
      .filter(([, entry]) => entry === '@ducatjs/money')
      .map(([name]) => name)
      .filter((name) => typeof (fn as unknown as Methods)[name] !== 'function');
    expect(withoutFunction).toStrictEqual(['with']);
  });

  // The list in src/plugins/dev.ts, against what every entry of package.json installs
  it('has a stub for every method an entry installs, naming the smallest such entry', async () => {
    const installed = new Map<string, string[]>();
    for (const { key, source } of ENTRIES) {
      if (!NOT_CHECKED.has(key)) {
        installed.set(specifierOf(key), await methodsInstalledBy(source));
      }
    }
    const all = [...new Set([...installed.values()].flat())];
    expect([...NAMED.keys()].toSorted()).toStrictEqual(all.toSorted());
    // the entry that installs the fewest methods among those that have this one, or nothing where
    // two tie
    const smallest = [...NAMED.keys()].map((name) => {
      const [first, second] = [...installed]
        .filter(([, names]) => names.includes(name))
        .map(([specifier, names]) => [specifier, names.length] as const)
        .toSorted((a, b) => a[1] - b[1]);
      return [name, first![1] === second?.[1] ? undefined : first![0]];
    });
    expect(smallest).toStrictEqual([...NAMED]);
    const exported = new Set(ENTRIES.map(({ key }) => specifierOf(key)));
    expect([...NAMED.values()].filter((entry) => !exported.has(entry))).toStrictEqual([]);
  }, 120_000);

  it('changes what feature detection sees, and nothing else', () => {
    const price = money('1', 'EUR');
    expect('addTax' in price).toBe(true);
    expect(typeof (price as unknown as Methods).addTax).toBe('function');
    expect(Object.hasOwn(proto, 'addTax')).toBe(false);
    expect(Object.keys(price)).toStrictEqual(['currency', 'minor', 'scale']);
    const enumerated: string[] = [];
    for (const key in price) {
      enumerated.push(key);
    }
    expect(enumerated).toStrictEqual(['currency', 'minor', 'scale']);
    expect(JSON.stringify(price)).toBe('{"amount":"1.00","currency":"EUR"}');
    expect(inspect(price)).toMatch(/^Money \{/);
    expect(inspect(price)).not.toContain('addTax');
    expect(price).toBeInstanceOf(Object);
    expect(isMoney(price)).toBe(true);
    expect((price as unknown as { then?: unknown }).then).toBeUndefined();
    expect(Object.getPrototypeOf(stubs)).toBe(Object.prototype);
  });

  it('leaves Money.prototype[name] assignable, as without it', () => {
    'use strict';
    const own = () => 'mine';
    proto.toKlarna = own;
    expect((money('1', 'EUR') as unknown as Methods).toKlarna!()).toBe('mine');
    delete proto.toKlarna;
    expect(messageOf('toKlarna')).toContain('@ducatjs/money/klarna');
  });

  // in a bundle of its own: a module that fails to import stays failed for the rest of the file
  it('does not count as an owner of a name for extendMoney, and hides no conflict', async () => {
    const results = await runFresh<string[]>(
      `import './src/plugins/dev.ts';
       import { extendMoney, money } from './src/fn.ts';
       import './src/plugins/iso.ts';
       extendMoney({ formatToParts: () => 'plugin' }, { owner: 'example/plugin' });
       const results = [money('1', 'EUR').formatToParts()];
       const attempt = async (f) => { try { await f(); results.push('ok'); } catch (e) { results.push(e.message); } };
       await attempt(() => extendMoney({ formatToParts: () => 0 }, { owner: 'other' }));
       await attempt(() => import('./src/plugins/format.ts'));
       export default results;`,
    );
    const conflict = 'Money#formatToParts is already defined';
    expect(results).toStrictEqual(['plugin', conflict, conflict]);
  });

  it('is hidden by every method installed after it', async () => {
    await import('../src/plugins/all.js');
    const stillStubbed = STUBBED.filter(
      (name) => !Object.hasOwn(proto, name) || proto[name] === stubs[name],
    );
    expect(stillStubbed).toStrictEqual([]);
    expect(String(money('1', 'EUR').add(money('2', 'EUR')))).toBe('3.00 EUR');
    expect(() => extendMoney({ addTax: () => 0 })).toThrow(/already defined/);
  });

  // a hot reload, or a test runner that resets modules, evaluates the entry again
  it('adds no second object to the chain when loaded again', async () => {
    const again: Plugin = {
      name: 'dev-again',
      setup(build) {
        build.onResolve({ filter: /^dev-again$/ }, () => ({ path: 'dev', namespace: 'again' }));
        build.onLoad({ filter: /.*/, namespace: 'again' }, () => ({
          contents: readFileSync(join(ROOT, 'src/plugins/dev.ts'), 'utf8'),
          resolveDir: join(ROOT, 'src/plugins'),
          loader: 'ts',
        }));
      },
    };
    const same = await runFresh<boolean>(
      `import './src/plugins/dev.ts';
       import { make } from './src/money.ts';
       const proto = Object.getPrototypeOf(make('XXX', 0, 0));
       const first = Object.getPrototypeOf(proto);
       await import('dev-again');
       export default Object.getPrototypeOf(proto) === first
         && Object.getPrototypeOf(first) === Object.prototype;`,
      [again],
    );
    expect(same).toBe(true);
  });
});
