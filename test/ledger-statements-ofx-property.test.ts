// A writer made from the statement shape, independent of the reader.
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseOfx } from '../src/entries/statements.js';
import { runs, SEED } from './fc-config.js';

const DAY = 86_400_000;
const iso = (time: number) => new Date(time * DAY).toISOString().slice(0, 10);
const compact = (time: number) => iso(time).replaceAll('-', '');
const decimal = (cents: number) => {
  const size = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(size / 100)}.${String(size % 100).padStart(2, '0')}`;
};

const cents = fc.integer({ min: -99_999_999, max: 99_999_999 });
const day = fc.integer({ min: Date.UTC(1, 0, 2) / DAY, max: Date.UTC(9999, 11, 30) / DAY });
const suffix = fc.constantFrom('', '000000', '235959.5', '[0]', '120000.123[-14.00:XYZ]');
// no space at either end, which the reader trims
const word = fc.constantFrom('plain', 'two  words', 'a & b', '<tag>', '&amp;', 'x'.repeat(40));
const optionalWord = fc.option(fc.oneof(word, fc.constant('')), { nil: undefined });
const row = fc.record({
  cents,
  day,
  suffix,
  type: fc.constantFrom('CREDIT', 'DEBIT', 'POS', 'OTHER'),
  reference: word,
  name: optionalWord,
  payee: fc.boolean(),
  memo: optionalWord,
});
const balance = fc.option(fc.record({ cents, day, suffix }), { nil: undefined });
const statement = fc.record({
  card: fc.boolean(),
  id: word,
  account: word,
  rows: fc.array(row, { maxLength: 5 }),
  ledger: balance,
  available: balance,
  availableFirst: fc.boolean(),
});

type Tree = [string, string | Tree[]];
const escape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const write = ([name, value]: Tree, omit: boolean): string => {
  if (typeof value !== 'string') {
    return `<${name}>\n${value.map((child) => write(child, omit)).join('')}</${name}>\n`;
  }
  return `<${name}>${escape(value)}${omit && value !== '' ? '' : `</${name}>`}\n`;
};
const status: Tree = [
  'STATUS',
  [
    ['CODE', '0'],
    ['SEVERITY', 'INFO'],
  ],
];
const HEADER = 'OFXHEADER:100\nDATA:OFXSGML\nVERSION:102\nSECURITY:NONE\nCOMPRESSION:NONE\n\n';

type Made = typeof statement extends fc.Arbitrary<infer T> ? T : never;

const balances = (made: Made) => {
  const both = [
    ['LEDGERBAL', made.ledger],
    ['AVAILBAL', made.available],
  ] as const;
  const ordered = made.availableFirst ? [both[1], both[0]] : both;
  return ordered.flatMap(([name, value]) => (value ? [{ name, ...value }] : []));
};

const response = (made: Made): Tree => {
  const rows: Tree[] = made.rows.map((item) => {
    const fields: Tree[] = [
      ['TRNTYPE', item.type],
      ['DTPOSTED', compact(item.day) + item.suffix],
      ['TRNAMT', decimal(item.cents)],
      ['FITID', item.reference],
    ];
    if (item.name !== undefined) {
      // a PAYEE must have a nonblank NAME
      fields.push(
        item.payee && item.name !== '' ? ['PAYEE', [['NAME', item.name]]] : ['NAME', item.name],
      );
    }
    if (item.memo !== undefined) {
      fields.push(['MEMO', item.memo]);
    }
    return ['STMTTRN', fields];
  });
  const written: Tree[] = balances(made).map((item) => [
    item.name,
    [
      ['BALAMT', decimal(item.cents)],
      ['DTASOF', compact(item.day) + item.suffix],
    ],
  ]);
  return [
    made.card ? 'CCSTMTTRNRS' : 'STMTTRNRS',
    [
      ['TRNUID', made.id],
      status,
      [
        made.card ? 'CCSTMTRS' : 'STMTRS',
        [
          ['CURDEF', 'EUR'],
          [made.card ? 'CCACCTFROM' : 'BANKACCTFROM', [['ACCTID', made.account]]],
          ['BANKTRANLIST', [['DTSTART', '20261201'], ['DTEND', '20261231'], ...rows]],
          ...written,
        ],
      ],
    ],
  ];
};

const shown = (value: number) => `${decimal(value)} EUR`;

it('reads back random statements written in either dialect', () => {
  const perSeed = runs(100);
  for (let seed = 0; seed < 8; seed += 1) {
    let accepted = 0;
    fc.assert(
      fc.property(
        fc.array(statement, { minLength: 1, maxLength: 3 }),
        fc.constantFrom('omitted', 'closed', 'xml'),
        fc.boolean(),
        fc.boolean(),
        (statements, dialect, crlf, mark) => {
          // one message set of each kind, in the order each kind first appears
          const kinds = [...new Set(statements.map((made) => made.card))];
          const ordered = kinds.flatMap((card) => statements.filter((made) => made.card === card));
          const tree: Tree = [
            'OFX',
            [
              ['SIGNONMSGSRSV1', [['SONRS', [status]]]],
              ...kinds.map((card): Tree => [
                card ? 'CREDITCARDMSGSRSV1' : 'BANKMSGSRSV1',
                ordered.filter((made) => made.card === card).map(response),
              ]),
            ],
          ];
          const body = write(tree, dialect === 'omitted');
          const plain = dialect === 'xml' ? body : HEADER + body;
          const lines = crlf ? plain.replaceAll('\n', '\r\n') : plain;
          const parsed = parseOfx(`${mark ? '\ufeff' : ''}${lines}`);

          expect(parsed).toHaveLength(ordered.length);
          for (const [position, made] of ordered.entries()) {
            const actual = parsed[position]!;
            expect(actual.id).toBe(made.id);
            expect(actual.account).toEqual({ other: made.account, currency: 'EUR' });
            expect(
              actual.balances.map((item) => [item.proprietary, String(item.amount), item.date]),
            ).toEqual(balances(made).map((item) => [item.name, shown(item.cents), iso(item.day)]));
            expect(actual.entries).toHaveLength(made.rows.length);
            for (const [index, item] of made.rows.entries()) {
              const entry = actual.entries[index]!;
              expect(String(entry.amount)).toBe(shown(item.cents));
              expect(entry.booked).toBe(iso(item.day));
              expect(entry.reference).toBe(item.reference);
              expect(entry.text).toBe(
                [item.name, item.memo].filter(Boolean).join('\n') || undefined,
              );
              expect([entry.status, entry.reversal, entry.valued]).toEqual([
                'booked',
                false,
                undefined,
              ]);
            }
          }
          accepted += 1;
        },
      ),
      { seed: SEED + seed, numRuns: perSeed },
    );
    expect(accepted).toBe(perSeed);
  }
  console.log(`OFX round trips: seeds ${SEED} to ${SEED + 7}, ${perSeed} accepted each`);
});
