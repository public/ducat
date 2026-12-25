#!/usr/bin/env node
// Fetches the General Decimal Arithmetic test cases (Cowlishaw's decTest files, as shipped with
// CPython) into test/vectors/dectest/, which is git-ignored: the files are IBM copyright and are
// not redistributed here. Pinned to a CPython tag and checked by SHA-256, so the vectors never
// change silently. A network error, a 429 or a 5xx is tried again after a wait.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const TAG = 'v3.13.0';
const BASE = `https://raw.githubusercontent.com/python/cpython/${TAG}/Lib/test/decimaltestdata`;
const FILES = {
  'add.decTest': 'c807ff5789d9236766419d5da5e6e2b07229a255f3bb5746169d3e1b00ddfc6a',
  'divide.decTest': '489bc96d1116a30f307df03858b93b9771b444ade53cd13799995d5883f92528',
  'multiply.decTest': 'c7fe6fd25c1984823d905ce7a72eb1f5a8e80c79ec324b1c51cf6bb26ee59caf',
  'quantize.decTest': 'ea5946871cb24c521b7947e587a3dceef06f1a26c773a3b442dff87d99d291dc',
  'rounding.decTest': '3dd55b5e9c7428026370098b9afd67c64921ce78b7c6f193fe8612da3120de00',
};
/** The waits before the second, third and fourth try, in milliseconds. */
const WAITS = [2_000, 8_000, 30_000];
const dir = join(import.meta.dirname, '..', 'test', 'vectors', 'dectest');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The bytes at `url`, once their SHA-256 is `expectedHash`. A request or a body that fails, a 429
 * and a 5xx are tried again after each of WAITS; any other status and a wrong hash throw at once.
 */
export async function download(name, url, expectedHash, { get = fetch, wait = setTimeout } = {}) {
  for (let attempt = 0; ; attempt++) {
    let failure;
    let body;
    try {
      const response = await get(url);
      if (response.ok) {
        body = Buffer.from(await response.arrayBuffer());
      } else if (response.status === 429 || response.status >= 500) {
        failure = new Error(`HTTP ${response.status}`);
      } else {
        throw Object.assign(new Error(`${name}: HTTP ${response.status}`), { final: true });
      }
    } catch (error) {
      if (error.final) {
        throw error;
      }
      failure = error;
    }

    if (body !== undefined) {
      const actualHash = sha256(body);
      if (actualHash !== expectedHash) {
        throw new Error(`${name}: sha256 ${actualHash}, expected ${expectedHash}`);
      }
      return body;
    }

    // fetch's own message is only "fetch failed": its cause says what did
    const reason = failure.cause?.message
      ? `${failure.message} (${failure.cause.message})`
      : failure.message;
    if (attempt === WAITS.length) {
      throw new Error(`${name}: gave up after ${attempt + 1} tries: ${reason}`, { cause: failure });
    }
    console.warn(`${name}: ${reason}; trying again in ${WAITS[attempt] / 1000} s`);
    await wait(WAITS[attempt]);
  }
}

async function fetchVerified(name, expectedHash) {
  const path = join(dir, name);
  if (existsSync(path) && sha256(readFileSync(path)) === expectedHash) {
    return;
  }

  writeFileSync(path, await download(name, `${BASE}/${name}`, expectedHash));
  console.log(`fetched ${name}`);
}

// run as a script; the test imports download alone
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  mkdirSync(dir, { recursive: true });
  await Promise.all(Object.entries(FILES).map(([name, hash]) => fetchVerified(name, hash)));
}
