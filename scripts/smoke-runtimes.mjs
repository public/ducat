#!/usr/bin/env node
// Runs the full vitest suite on Node, Bun (bun test) and Deno, then the bundled smoke test on every
// engine found, including old Node (/usr/bin/node) and the jsvu SpiderMonkey / JSC shells.
// --skip-node-suite leaves out the suite on Node, for a caller that has just run it (mf's CI).
// An engine named by a bare command (BUN=bun) isn't skipped: if it is missing, the run fails.
// A failing suite or engine doesn't stop the others: the run fails at the end.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const home = homedir();
const BUN = process.env.BUN ?? join(home, '.bun/bin/bun');
const DENO = process.env.DENO ?? join(home, '.deno/bin/deno');
const failures = [];
const run = (label, bin, args) => {
  try {
    execFileSync(bin, args, { stdio: 'inherit' });
  } catch (error) {
    console.error(error.message);
    failures.push(label);
  }
};
// a bare command name (BUN=bun, as in CI) is looked up on PATH; a path must exist
function isAvailable(bin) {
  if (bin === process.execPath || !bin.includes('/')) {
    return true;
  }
  return existsSync(bin);
}

// Bun's summary counts the failures but doesn't name their files, so they are read off its output,
// where each comes under its file's heading (a "::group::" in GitHub Actions)
function failedFiles(output) {
  const failed = new Set();
  let file = 'outside any file';
  for (const line of stripVTControlCharacters(output).split('\n')) {
    const heading = /^(?:::group::)?(test\/\S+\.test\.ts):$/.exec(line);
    if (heading) {
      file = heading[1];
    } else if (/^(?:\(fail\) |# Unhandled error|✗ )/.test(line)) {
      failed.add(file);
    }
  }
  return [...failed].toSorted();
}

/** Runs `bun test`, showing its report (on stderr) as it comes, and names the files that failed. */
async function runBun(args) {
  const chunks = [];
  const passed = await new Promise((resolve) => {
    const child = spawn(BUN, args, { stdio: ['inherit', 'inherit', 'pipe'] });
    child.stderr.on('data', (chunk) => {
      chunks.push(chunk);
      process.stderr.write(chunk);
    });
    child.on('error', (error) => {
      console.error(error.message);
      resolve(false);
    });
    child.on('close', (code) => resolve(code === 0));
  });
  if (!passed) {
    const files = failedFiles(Buffer.concat(chunks).toString());
    console.error(
      `bun: failed files:${files.map((file) => `\n  ${file}`).join('') || ' none named'}`,
    );
    failures.push('bun');
  }
}

// bun test ignores vitest's include and also matches *.spec.ts (browser tests), so it gets the
// test files by name: the unit tests and the database tests (SQLite runs in memory; Postgres and
// MySQL skip without a server URL). --parallel gives each file its own module registry, as vitest
// does, so a currency one file registers is unknown to the next, and a file that kills its process
// fails alone. Don't pass --parallel=1: with it Bun exits 0 when a test file calls process.exit(0).
const testFilesIn = (directory) =>
  readdirSync(directory)
    .filter((name) => name.endsWith('.test.ts'))
    .map((name) => `./${directory}/${name}`);
const unitTestFiles = testFilesIn('test');
const databaseTestFiles = testFilesIn('test/db');

const nodeSuite = ['node', process.execPath, ['node_modules/vitest/vitest.mjs', 'run']];
const suites = [
  ...(process.argv.includes('--skip-node-suite') ? [] : [nodeSuite]),
  ['bun', BUN, ['test', '--parallel', ...unitTestFiles, ...databaseTestFiles]],
  ['deno', DENO, ['run', '-A', 'node_modules/vitest/vitest.mjs', 'run']],
];
for (const [name, bin, args] of suites) {
  if (!isAvailable(bin)) {
    console.log(`skip ${name} (not installed)`);
    continue;
  }
  console.log(`\n== full suite on ${name}`);
  if (name === 'bun') {
    await runBun(args);
  } else {
    run(name, bin, args);
  }
}

execFileSync(
  'pnpm',
  [
    'exec',
    'esbuild',
    'test/smoke.ts',
    '--bundle',
    '--format=esm',
    '--platform=neutral',
    '--outfile=bench/out/smoke.mjs',
    '--log-level=warning',
  ],
  { stdio: 'inherit' },
);
const smoke = [
  [process.execPath, ['bench/out/smoke.mjs']],
  ['/usr/bin/node', ['bench/out/smoke.mjs']],
  [BUN, ['bench/out/smoke.mjs']],
  [DENO, ['run', 'bench/out/smoke.mjs']],
  [join(home, '.jsvu/bin/sm'), ['-m', 'bench/out/smoke.mjs']],
  [join(home, '.jsvu/bin/jsc'), ['-m', 'bench/out/smoke.mjs']],
];
console.log('\n== smoke test per engine');
for (const [bin, args] of smoke) {
  if (isAvailable(bin)) {
    run(`smoke test on ${bin}`, bin, args);
  }
}
if (failures.length > 0) {
  console.error(`\nfailed: ${failures.join(', ')}`);
  process.exitCode = 1;
}
