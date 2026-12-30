import { expect, it } from 'vitest';
import { parseOfx } from '../src/entries/statements.js';

const STATUS = '<STATUS><CODE>0</CODE></STATUS>';
const ROW =
  '<STMTTRN><TRNTYPE>DEBIT</TRNTYPE><DTPOSTED>20261230</DTPOSTED><TRNAMT>-1</TRNAMT><FITID>a</FITID></STMTTRN>';
const response = (inside: string) =>
  `<STMTTRNRS><TRNUID>u</TRNUID>${STATUS}<STMTRS><CURDEF>EUR</CURDEF><BANKACCTFROM><ACCTID>a</ACCTID></BANKACCTFROM><BANKTRANLIST><DTSTART>20261201</DTSTART><DTEND>20261231</DTEND>${inside}</BANKTRANLIST></STMTRS></STMTTRNRS>`;
const body = (responses: string) =>
  `<OFX><SIGNONMSGSRSV1><SONRS>${STATUS}</SONRS></SIGNONMSGSRSV1><BANKMSGSRSV1>${responses}</BANKMSGSRSV1></OFX>`;
const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nCOMPRESSION:NONE\n\n';

const shapes: [string, (size: number) => string, number][] = [
  ['rows', (size) => body(response(ROW.repeat(size))), 1_000],
  ['responses', (size) => body(response(ROW).repeat(size)), 200],
  [
    'characters of one value',
    (size) =>
      body(response(ROW.replace('</FITID>', `</FITID><MEMO>${'a&amp;'.repeat(size)}</MEMO>`))),
    5_000,
  ],
  [
    'levels of an unknown aggregate',
    (size) => body(response(`${'<X>'.repeat(size)}<Y>1</Y>${'</X>'.repeat(size)}`)),
    1_000,
  ],
];
const dialects: [string, (xml: string) => string][] = [
  ['XML', (xml) => xml],
  ['SGML', (xml) => HEADER + xml],
];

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
  const regexp = RegExp.prototype as unknown as {
    exec: (this: RegExp, text: string) => RegExpExecArray | null;
  };
  const exec = regexp.exec;
  restore.push(() => {
    regexp.exec = exec;
  });
  // a sticky or global expression looks only at what lies ahead, up to its match
  regexp.exec = function (this: RegExp, text: string) {
    const from = this.sticky || this.global ? this.lastIndex : 0;
    const found = Reflect.apply(exec, this, [text]) as RegExpExecArray | null;
    let to = text.length;
    if (found) {
      to = found.index + found[0].length;
    } else if (this.sticky) {
      to = from + 1;
    }
    total += to - from;
    return found;
  };
  for (const name of ['join', 'slice', 'some', 'concat', 'find', 'filter', 'indexOf']) {
    count(Array.prototype, name, own);
  }
  try {
    parseOfx(input);
  } finally {
    for (const undo of restore) {
      undo();
    }
  }
  return total;
}

it.each(
  dialects.flatMap(([dialect, write]) =>
    shapes.map((shape) => [dialect, write, ...shape] as const),
  ),
)(
  '%s: work is in proportion to the size, case %#',
  (dialect, write, name, document, size) => {
    const small = write(document(size));
    const large = write(document(size * 10));
    const before = work(small);
    const after = work(large);
    const started = performance.now();
    parseOfx(large);
    console.log(
      `${dialect} ${name}: work ${before} then ${after} for ten times; ${large.length} characters in ${(performance.now() - started).toFixed(0)} ms`,
    );
    // ten times the document is at most about ten times the work
    expect(after).toBeLessThan(before * 11);
    // the counters saw the reader
    expect(before).toBeGreaterThan(0);
  },
  60_000,
);
