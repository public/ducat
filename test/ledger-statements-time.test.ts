import { expect, it } from 'vitest';
import { parseCamt053 } from '../src/entries/statements.js';

const document = (body: string) =>
  `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt><Id>example</Id><Acct/>${body}</Stmt></BkToCstmrStmt></Document>`;
const entry = (extra = '') =>
  `<Ntry><Amt Ccy="EUR">1</Amt><CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts>${extra}</Ntry>`;

it('reads 100,000 entries rather than just the first', () => {
  const xml = document(entry().repeat(99_999) + entry('<NtryRef>last</NtryRef>'));
  const started = performance.now();
  const result = parseCamt053(xml);
  console.log(
    `statements: 100000 entries in ${(performance.now() - started).toFixed(0)}ms; heap ${(process.memoryUsage().heapUsed / 1_000_000).toFixed(1)} MB`,
  );
  expect(result[0]!.entries).toHaveLength(100_000);
  expect(result[0]!.entries[99_999]!.reference).toBe('last');
}, 60_000);

it('reads 100,000 details rather than just the first', () => {
  const xml = document(
    entry(
      `<NtryDtls>${'<TxDtls/>'.repeat(99_999)}<TxDtls><Refs><TxId>last</TxId></Refs></TxDtls></NtryDtls>`,
    ),
  );
  const started = performance.now();
  const result = parseCamt053(xml);
  console.log(
    `statements: 100000 details in ${(performance.now() - started).toFixed(0)}ms; heap ${(process.memoryUsage().heapUsed / 1_000_000).toFixed(1)} MB`,
  );
  const details = result[0]!.entries[0]!.details;
  expect(details).toHaveLength(100_000);
  expect(details[99_999]!.transactionId).toBe('last');
}, 60_000);

it('refuses a long decimal whose final nonzero digit exceeds the fraction limit', () => {
  const xml = document(entry().replace('>1</Amt>', `>1.${'0'.repeat(300_000)}1</Amt>`));
  expect(() => parseCamt053(xml)).toThrow(SyntaxError);
}, 60_000);

it('reads a 10 MB text and very deep unknown nesting without recursion', () => {
  const text = 'x'.repeat(10_000_000);
  const nesting = '<Extra>'.repeat(30_000) + '</Extra>'.repeat(30_000);
  const xml = document(entry(`<AddtlNtryInf>${text}</AddtlNtryInf>`) + nesting);
  const started = performance.now();
  const result = parseCamt053(xml);
  console.log(`statements: 10 MB and depth 30000 in ${(performance.now() - started).toFixed(0)}ms`);
  expect(result[0]!.entries[0]!.text).toBe(text);
}, 60_000);
