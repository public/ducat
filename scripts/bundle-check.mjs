#!/usr/bin/env node
// Bundles small consumer programs against the built package (dist/, through package.json "exports"
// and "sideEffects", as an app would import it) with esbuild and with Rollup, runs each bundle, and
// checks that the Money methods are there exactly when the program imports an entry that installs
// them. A wrong "sideEffects" list lets a bundler drop the import that installs the methods, which no
// source-level test sees. Run after `pnpm build`.
import { nodeResolve } from '@rollup/plugin-node-resolve';
import { build } from 'esbuild';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rollup } from 'rollup';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Each program prints whether a Money value has its methods, or fails with an error.
const PROBE = "console.log(typeof m.add === 'function' ? 'methods' : 'no methods');";
const programs = [
  {
    name: 'root entry',
    expect: 'methods',
    code: `import { money } from '@ducatjs/money'; const m = money('1', 'EUR'); ${PROBE}`,
  },
  {
    name: 'root entry for its side effect, then /fn',
    expect: 'methods',
    code: `import '@ducatjs/money'; import { money } from '@ducatjs/money/fn'; const m = money('1', 'EUR'); ${PROBE}`,
  },
  {
    name: '/all for its side effect, then /fn',
    expect: 'methods',
    code: `import '@ducatjs/money/all'; import { money } from '@ducatjs/money/fn'; const m = money('1', 'EUR'); ${PROBE}`,
  },
  {
    name: 'an opt-in module and the root entry',
    expect: 'methods',
    code: `import { money } from '@ducatjs/money'; import '@ducatjs/money/tax'; const m = money('1', 'EUR'); if (typeof m.addTax !== 'function') throw new Error('no addTax'); ${PROBE}`,
  },
  {
    name: 'a named import from /all',
    expect: 'methods',
    code: `import { money } from '@ducatjs/money/all'; const m = money('1', 'EUR'); ${PROBE}`,
  },
  {
    // an opt-in module registers the ISO codes, as every entry except /fn does
    name: '/fn and an opt-in module, without the root entry',
    expect: 'no methods',
    code: `import { money } from '@ducatjs/money/fn'; import '@ducatjs/money/tax'; const m = money('1', 'USD'); if (typeof m.addTax !== 'function') throw new Error('no addTax'); ${PROBE}`,
  },
  {
    name: '/fn alone, with /iso/EUR',
    expect: 'no methods',
    code: `import { money, add, toDecimal } from '@ducatjs/money/fn'; import '@ducatjs/money/iso/EUR'; const m = money('1', 'EUR'); toDecimal(add(m, m)); ${PROBE}`,
  },
  {
    // a context binds the plain functions: no methods, and only the currencies imported
    name: '/fn currencyContext, with /iso/EUR',
    expect: 'no methods, EUR only',
    code: `import { currencyContext, isCurrency, parse } from '@ducatjs/money/fn'; import '@ducatjs/money/iso/EUR'; const eur = currencyContext('EUR', { locale: 'nl-NL', parse }); const m = eur.parse(eur.format(eur.money('1234.5'))); console.log((typeof m.add === 'function' ? 'methods' : 'no methods') + (isCurrency('USD') ? ', every ISO code' : ', EUR only'));`,
  },
  {
    name: '/fn alone, without any ISO import',
    throws: true,
    expect: 'Unknown currency "EUR"',
    code: `import { money } from '@ducatjs/money/fn'; const m = money('1', 'EUR'); ${PROBE}`,
  },
  {
    // registration is by import, so a code the program didn't import throws, bundled or not
    name: '/fn with /iso/EUR, using USD',
    throws: true,
    expect: 'Unknown currency "USD"',
    code: `import { money } from '@ducatjs/money/fn'; import '@ducatjs/money/iso/EUR'; money('1', 'EUR'); const m = money('1', 'USD'); ${PROBE}`,
  },
  {
    name: '/dev, naming the missing import',
    expect: "addTax comes from @ducatjs/money/tax: import '@ducatjs/money/tax'",
    code: `import '@ducatjs/money/dev'; import { money } from '@ducatjs/money'; try { money('1', 'EUR').addTax(20); } catch (error) { console.log(error.message); }`,
  },
  {
    name: '/dev, then the module it would name',
    expect: 'methods',
    code: `import '@ducatjs/money/dev'; import { money } from '@ducatjs/money'; import '@ducatjs/money/tax'; const m = money('1', 'EUR'); m.addTax(20); ${PROBE}`,
  },
  {
    name: '/iso, then /fn',
    expect: 'no methods',
    code: `import '@ducatjs/money/iso'; import { money } from '@ducatjs/money/fn'; const m = money('1', 'KWD'); ${PROBE}`,
  },
  {
    name: '/ledger/statements alone, without the ledger',
    expect: 'no ledger',
    absent: ['Unbalanced transaction', 'No MT940 message', 'OFXSGML'],
    code: `import { parseCamt053 } from '@ducatjs/money/ledger/statements'; try { parseCamt053(''); } catch { console.log('no ledger'); }`,
  },
  {
    name: '/ledger/statements MT940 alone, without the camt reader',
    expect: 'no camt',
    absent: ['Unbalanced transaction', 'BkToCstmrStmt', 'OFXSGML'],
    code: `import { parseMt940 } from '@ducatjs/money/ledger/statements'; try { parseMt940(''); } catch { console.log('no camt'); }`,
  },
  {
    name: '/ledger/statements OFX alone, without the camt and MT940 readers',
    expect: 'only OFX',
    absent: ['Unbalanced transaction', 'BkToCstmrStmt', 'No MT940 message'],
    code: `import { parseOfx } from '@ducatjs/money/ledger/statements'; try { parseOfx(''); } catch { console.log('only OFX'); }`,
  },
  {
    // the entry imports only types from /levies: the tax engine is not in its bundle
    name: '/ledger/invoice alone, without the levy engine',
    expect: 'no levy engine',
    absent: ['A percent has at most one "/"'],
    code: `import { invoice } from '@ducatjs/money/ledger/invoice'; import { money } from '@ducatjs/money'; const zero = money('0', 'EUR'); const assessment = { lines: [], totals: [], conversions: [], net: zero, adjustment: zero, payable: zero }; const tx = invoice(assessment, { as: 'seller', party: 'assets:party', net: 'income:sales', levies: {}, rounding: 'income:rounding', id: 'inv-1', effective: '2026-03-01' }); console.log(tx === undefined ? 'no levy engine' : 'unexpected transaction');`,
  },
];

// Every other entry that builds or reads Money must work alone with codes as strings: each has the
// whole ISO table. The /testing setup entries install on a test runner's expect, so they can't run
// here; test/entries.test.ts loads them.
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const LEAN = new Set([
  '.',
  './fn',
  './dev',
  './fixed',
  './territories',
  './words',
  './package.json',
]);
const NOT_RUNNABLE = new Set(['./testing/vitest', './testing/jest']);
for (const key of Object.keys(pkg.exports)) {
  if (LEAN.has(key) || NOT_RUNNABLE.has(key) || key.startsWith('./words/') || key.includes('*')) {
    continue;
  }
  const specifier = `@ducatjs/money${key.slice(1)}`;
  programs.push({
    name: `${key.slice(2)} alone, with codes as strings`,
    expect: 'every ISO code',
    code: `import '${specifier}'; import { isCurrency } from '@ducatjs/money/fn'; console.log(['USD', 'KWD', 'JPY'].every(isCurrency) ? 'every ISO code' : 'missing ISO codes');`,
  });
}

// The optional peers some entries import, resolved from this package's own node_modules
const PEERS = ['zod', 'valibot', 'kysely', 'drizzle-orm', 'fast-check'];

// A throwaway app whose node_modules/@ducatjs/money is this package, so resolution goes through
// package.json exactly as for a user.
const app = mkdtempSync(join(tmpdir(), 'ducat-bundle-check-'));
mkdirSync(join(app, 'node_modules', '@ducatjs'), { recursive: true });
symlinkSync(root, join(app, 'node_modules', '@ducatjs', 'money'), 'dir');
for (const peer of PEERS) {
  symlinkSync(
    realpathSync(join(root, 'node_modules', peer)),
    join(app, 'node_modules', peer),
    'dir',
  );
}

let failures = 0;
try {
  for (const program of programs) {
    const entry = join(app, `${program.name.replace(/\W+/g, '-')}.mjs`);
    writeFileSync(entry, program.code);

    const esbuildOut = join(app, 'esbuild-out.mjs');
    await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: esbuildOut,
      logLevel: 'silent',
      preserveSymlinks: true,
      external: PEERS.flatMap((peer) => [peer, `${peer}/*`]),
    });

    const bundle = await rollup({
      input: entry,
      plugins: [nodeResolve({ preserveSymlinks: true })],
      external: (id) => PEERS.some((peer) => id === peer || id.startsWith(`${peer}/`)),
      onwarn: () => {},
    });
    const rollupOut = join(app, 'rollup-out.mjs');
    await bundle.write({ file: rollupOut, format: 'es' });
    await bundle.close();

    for (const [bundler, file] of [
      ['esbuild', esbuildOut],
      ['rollup', rollupOut],
    ]) {
      const lines = [];
      const original = console.log;
      console.log = (line) => lines.push(String(line));
      try {
        await import(`${pathToFileURL(file).href}?${bundler}-${program.name}`);
      } catch (error) {
        lines.push(String(error.message));
      } finally {
        console.log = original;
      }
      const got = lines.join('\n');
      const text = readFileSync(file, 'utf8');
      const present = (program.absent ?? []).filter((marker) => text.includes(marker));
      // a program expected to fail passes when the error message starts with `expect`
      const ok =
        (program.throws ? got.startsWith(program.expect) : got === program.expect) &&
        present.length === 0;
      if (!ok) {
        failures++;
      }
      const found = present.length === 0 ? '' : ` (bundle contains ${present.join(', ')})`;
      console.log(`${ok ? 'ok  ' : 'FAIL'} ${bundler.padEnd(8)} ${program.name}: ${got}${found}`);
    }
  }
} finally {
  rmSync(app, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(
    `\n${failures} bundle(s) got the methods or currencies wrong: check "sideEffects" in package.json and src/entries/`,
  );
  process.exit(1);
}
