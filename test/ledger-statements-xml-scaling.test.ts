import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';

it('keeps namespaced attribute duplicate checks proportional to the document', () => {
  const source = fileURLToPath(new URL('../src/entries/statements.ts', import.meta.url));
  const bundle = buildSync({
    entryPoints: [source],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  }).outputFiles[0]!.text;
  // Fresh Node processes make the two samples comparable, even under Bun or Deno. Sample while
  // each attribute set is live: URI copies may be unreachable as soon as parsing returns.
  const measure = (length: number): { bytes: number; delta: number } => {
    const script = `${bundle}
      const attributes = Array.from({ length: 3000 }, (_, i) => \`p:a\${i}="v"\`).join(' ');
      const xml = \`<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" xmlns:p="urn:\${'x'.repeat(${length})}" \${attributes}><BkToCstmrStmt><Stmt><Id>example</Id><Acct/><Ntry><Amt Ccy="EUR">1</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts>BOOK</Sts></Ntry></Stmt></BkToCstmrStmt></Document>\`;
      global.gc();
      const before = process.memoryUsage().heapUsed;
      const add = Set.prototype.add;
      let peak = 0;
      Set.prototype.add = function(value) {
        const result = add.call(this, value);
        if (this.size === 3000) peak = Math.max(peak, process.memoryUsage().heapUsed);
        return result;
      };
      const result = parseCamt053(xml);
      if (result.length !== 1 || result[0].entries.length !== 1 || !peak) throw Error('measurement failed');
      console.log(JSON.stringify({ bytes: Buffer.byteLength(xml), delta: peak - before }));`;
    return JSON.parse(
      execFileSync('node', ['--expose-gc', '--input-type=module', '-e', script], {
        encoding: 'utf8',
        timeout: 30_000,
      }),
    ) as { bytes: number; delta: number };
  };
  const short = measure(16);
  const long = measure(8192);
  console.log(
    `namespaced attributes: short ${short.bytes} bytes / ${short.delta} heap, long ${long.bytes} bytes / ${long.delta} heap`,
  );
  expect(long.bytes - short.bytes).toBeLessThan(10_000);
  expect(short.delta).toBeGreaterThan(0);
  expect(long.delta).toBeGreaterThan(0);
  expect(long.delta - short.delta).toBeLessThan(12_000_000);
}, 60_000);
