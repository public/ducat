// A writer made from the statement shape, independent of the reader.
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseCamt053 } from '../src/entries/statements.js';
import { runs, SEED } from './fc-config.js';

const row = fc.record({
  cents: fc.integer({ min: 0, max: 999999 }),
  debit: fc.boolean(),
  reversed: fc.boolean(),
  status: fc.constantFrom('BOOK', 'PDNG', 'INFO'),
  proprietary: fc.boolean(),
  text: fc.constantFrom('plain', 'a&b', '<example>', 'two words'),
  details: fc.array(fc.constantFrom('a&b', '<example>', 'plain'), { maxLength: 4 }),
});

it('round-trips random statements written with namespaces, entities and CDATA', () => {
  const perSeed = runs(100);
  for (let seed = 0; seed < 8; seed += 1) {
    let accepted = 0;
    fc.assert(
      fc.property(
        fc.array(row, { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (rows, prefixed, cdata, attributeFirst) => {
          const prefix = prefixed ? 'p:' : '';
          const tag = (name: string, value: string) =>
            `<${prefix}${name}>${value}</${prefix}${name}>`;
          const escaped = (text: string) =>
            text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
          const encoded = (text: string) => (cdata ? `<![CDATA[${text}]]>` : escaped(text));
          const amount = (cents: number) =>
            `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
          const amt = (cents: number) =>
            `<${prefix}Amt ${attributeFirst ? 'extra="ignored" Ccy="EUR"' : 'Ccy="EUR" extra="ignored"'}>${amount(cents)}</${prefix}Amt>`;
          const entryXml = rows
            .map((r) =>
              tag(
                'Ntry',
                [
                  amt(r.cents),
                  tag('CdtDbtInd', r.debit ? 'DBIT' : 'CRDT'),
                  tag('RvslInd', r.reversed ? 'true' : 'false'),
                  tag('Sts', tag(r.proprietary ? 'Prtry' : 'Cd', r.status)),
                  '<!-- <Ntry/> -->',
                  tag('AddtlNtryInf', encoded(r.text)),
                  tag(
                    'NtryDtls',
                    r.details
                      .map((text) => tag('TxDtls', tag('RmtInf', tag('Ustrd', encoded(text)))))
                      .join(''),
                  ),
                ].join('\n'),
              ),
            )
            .join('');
          const statement = tag('Stmt', tag('Id', 'example') + `<${prefix}Acct/>` + entryXml);
          const namespace = 'urn:iso:std:iso:20022:tech:xsd:camt.053.001.08';
          const xml = `<?xml version="1.0"?><${prefix}Document ${prefixed ? 'xmlns:p' : 'xmlns'}="${namespace}">${tag('BkToCstmrStmt', statement)}</${prefix}Document>`;
          const parsed = parseCamt053(xml);
          expect(parsed).toHaveLength(1);
          expect(parsed[0]!.entries).toHaveLength(rows.length);
          for (const [index, expected] of rows.entries()) {
            const actual = parsed[0]!.entries[index]!;
            const sign = expected.debit && expected.cents !== 0 ? '-' : '';
            expect(String(actual.amount)).toBe(`${sign}${amount(expected.cents)} EUR`);
            expect(actual.reversal).toBe(expected.reversed);
            expect(actual.statusCode).toBe(expected.status);
            expect(actual.status).toBe(
              expected.proprietary
                ? 'other'
                : expected.status === 'BOOK'
                  ? 'booked'
                  : expected.status === 'PDNG'
                    ? 'pending'
                    : 'other',
            );
            expect(actual.text).toBe(expected.text);
            expect(actual.details.map((item) => item.text)).toEqual(expected.details);
          }
          accepted += 1;
        },
      ),
      { seed: SEED + seed, numRuns: perSeed },
    );
    expect(accepted).toBe(perSeed);
  }
});
