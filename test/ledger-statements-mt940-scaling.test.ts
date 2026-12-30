import { expect, it } from 'vitest';
import { parseMt940 } from '../src/entries/statements.js';

const HEAD = ':20:EXAMPLE\n:25:EXAMPLE\n:28C:1\n:60F:C261230EUR0,\n';
const TAIL = ':62F:C261230EUR0,\n-\n';
const row = ':61:261230C1,00NTRFa\n';

/**
 * The characters and list items the reader hands to whole-value string and array methods. A pass
 * over the document per line, message or continuation shows here, the same on every machine; a
 * loop written out by hand does not.
 */
function work(input: string): number {
  let total = 0;
  const restore: (() => void)[] = [];
  const count = (target: object, name: string, size: (self: never, args: never[]) => number) => {
    const holder = target as Record<string, (...args: never[]) => unknown>;
    const original = holder[name]!;
    holder[name] = function (this: never, ...args: never[]) {
      total += size(this, args);
      return Reflect.apply(original, this, args);
    };
    restore.push(() => {
      holder[name] = original;
    });
  };
  const own = (self: { length: number }) => self.length;
  count(String.prototype, 'split', own);
  count(String.prototype, 'includes', own);
  count(RegExp.prototype, 'exec', (_self, args: string[]) => args[0]!.length);
  for (const name of ['join', 'slice', 'some', 'concat', 'find', 'filter', 'indexOf']) {
    count(Array.prototype, name, own);
  }
  try {
    parseMt940(input);
  } finally {
    for (const undo of restore) {
      undo();
    }
  }
  return total;
}

it.each([
  ['entries', (size: number) => `${HEAD}${row.repeat(size)}${TAIL}`, 2_000],
  ['messages', (size: number) => `${HEAD}${row}${TAIL}`.repeat(size), 500],
  ['narrative lines', (size: number) => `${HEAD}${row}:86:a\n${'a\n'.repeat(size)}${TAIL}`, 20_000],
])(
  'does work in proportion to the number of %s',
  (name, document, size) => {
    const small = document(size);
    const large = document(size * 10);
    const before = work(small);
    const after = work(large);
    const started = performance.now();
    parseMt940(large);
    console.log(
      `${name}: work ${before} then ${after} for ten times; ${large.length} characters in ${(performance.now() - started).toFixed(0)} ms`,
    );
    // the counters saw the reader, and ten times the document is about ten times the work
    expect(before).toBeGreaterThan(small.length);
    expect(after).toBeLessThan(before * 11);
  },
  60_000,
);
