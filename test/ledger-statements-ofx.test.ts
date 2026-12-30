import { describe, expect, it } from 'vitest';
import { money } from '../src/index.js';
import { parseOfx } from '../src/entries/statements.js';

// Every document here is made up. Trees are written as nested lists and rendered in each dialect.
type Tree = [string, string | Tree[]];
const HEADERS = [
  'OFXHEADER:100',
  'DATA:OFXSGML',
  'VERSION:102',
  'SECURITY:NONE',
  'COMPRESSION:NONE',
  'CHARSET:1252',
];
const escape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const render = ([name, value]: Tree, close: boolean): string => {
  if (typeof value !== 'string') {
    return `<${name}>\n${value.map((child) => render(child, close)).join('')}</${name}>\n`;
  }
  return `<${name}>${escape(value)}${close || value.trim() === '' ? `</${name}>` : ''}\n`;
};
const open = (tree: Tree) => `${HEADERS.join('\r\n')}\r\n\r\n${render(tree, false)}`;
const closed = (tree: Tree) => `${HEADERS.join('\n')}\n\n${render(tree, true)}`;
const xml = (tree: Tree) =>
  `<?xml version="1.0"?>\n<?OFX OFXHEADER="200" VERSION="220" SECURITY="NONE"?>\n${render(tree, true)}`;
const DIALECTS = [
  ['SGML with omitted end tags', open],
  ['SGML with end tags', closed],
  ['XML', xml],
] as const;

const status = (code = '0', severity = 'INFO'): Tree => [
  'STATUS',
  [
    ['CODE', code],
    ['SEVERITY', severity],
    ['MESSAGE', 'SECRET server message'],
  ],
];
const row = (...extra: Tree[]): Tree => [
  'STMTTRN',
  [
    ['TRNTYPE', 'CREDIT'],
    ['DTPOSTED', '20261230235959.999[-11.50:XYZ]'],
    ['TRNAMT', '-012.50'],
    ['FITID', 'ROW-1'],
    ...extra,
  ],
];
const response = (card: boolean, rows: Tree[] = [row()], id = 'UID-1'): Tree => [
  card ? 'CCSTMTTRNRS' : 'STMTTRNRS',
  [
    ['TRNUID', id],
    status(),
    [
      card ? 'CCSTMTRS' : 'STMTRS',
      [
        ['CURDEF', 'EUR'],
        [card ? 'CCACCTFROM' : 'BANKACCTFROM', [['ACCTID', 'ACCT-SECRET']]],
        ['BANKTRANLIST', [['DTSTART', '20261201'], ['DTEND', '20261231'], ...rows]],
        [
          'AVAILBAL',
          [
            ['BALAMT', '+7'],
            ['DTASOF', '20240229'],
          ],
        ],
        [
          'LEDGERBAL',
          [
            ['BALAMT', '-0.00'],
            ['DTASOF', '00010101000000'],
          ],
        ],
      ],
    ],
  ],
];
const signOn: Tree = ['SIGNONMSGSRSV1', [['SONRS', [status(), ['INTU.BID', '1']]]]];
const bank = (...responses: Tree[]): Tree => ['BANKMSGSRSV1', responses];
const card = (...responses: Tree[]): Tree => ['CREDITCARDMSGSRSV1', responses];
const ofx = (...sets: Tree[]): Tree => ['OFX', [signOn, ...sets]];
const simple = ofx(bank(response(false)));
const withRow = (...extra: Tree[]) => ofx(bank(response(false, [row(...extra)])));

/** Replace the first rendered `from`, which must be there. */
const edit = (document: string, from: string | RegExp, to: string) => {
  const result = document.replace(from, to);
  expect(result).not.toBe(document);
  return result;
};

describe.each(DIALECTS)('OFX statement reader: %s', (_name, write) => {
  /** The message that refuses the document, which never repeats what the file says. */
  const refusal = (document: string, type: ErrorConstructor = SyntaxError) => {
    let caught: unknown;
    try {
      parseOfx(document);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(type);
    const { message } = caught as Error;
    expect(message).not.toMatch(/SECRET|ROW-1|UID-1/);
    return message;
  };

  it('reads bank and card responses in file order, deeply frozen, signs as written', () => {
    const rows = [row(['NAME', ' A & <B> '], ['MEMO', 'm']), row(['NAME', ' '], ['MEMO', ''])];
    const result = parseOfx(
      write(ofx(card(response(true, rows)), bank(response(false, []), response(false)))),
    );
    const balances = [
      { proprietary: 'AVAILBAL', amount: money('7', 'EUR'), date: '2024-02-29' },
      { proprietary: 'LEDGERBAL', amount: money('0', 'EUR'), date: '0001-01-01' },
    ];
    const entry = {
      amount: money('-12.50', 'EUR'),
      booked: '2026-12-30',
      status: 'booked',
      reversal: false,
      reference: 'ROW-1',
      details: [],
    };
    const account = { other: 'ACCT-SECRET', currency: 'EUR' };
    const one = (...entries: object[]) => ({ id: 'UID-1', account, balances, entries });
    expect(result).toStrictEqual([one({ ...entry, text: 'A & <B>\nm' }, entry), one(), one(entry)]);
    const frozen = (value: unknown): void => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(frozen);
      }
    };
    frozen(result);
  });

  it('reads PAYEE/NAME and keeps identical rows', () => {
    const payee = row([
      'PAYEE',
      [
        ['NAME', 'P'],
        ['CITY', 'C'],
      ],
    ]);
    const [first] = parseOfx(write(ofx(bank(response(false, [payee, payee])))));
    expect(first!.entries.map((entry) => entry.text)).toEqual(['P', 'P']);
  });

  it.each([
    ['12', '12.00'],
    ['+0.12345', '0.12345'],
    ['1.2300000000', '1.23'],
    ['000999999999999999999', '999999999999999999'],
    ['0.00001', '0.00001'],
  ])('reads the amount %s exactly', (written, value) => {
    const [first] = parseOfx(edit(write(simple), '-012.50', written));
    const scale = Math.max(2, value.split('.')[1]?.length ?? 0);
    expect(first!.entries[0]!.amount).toStrictEqual(money(value, 'EUR', { scale }));
  });

  it.each(['1,50', '1e3', '.5', '1.', '1 000', '--1', '0.000001', '1234567890123456789'])(
    'refuses the amount %s',
    (written) => {
      expect(refusal(edit(write(simple), '-012.50', written))).toMatch(/TRNAMT/);
    },
  );

  it.each([
    '20261232',
    '20260229',
    '00000101',
    '2026123',
    '202612301200',
    '20261230240000',
    '20261230235960',
    '20261230.5',
    '20261230120000.1234',
    '20261230[14.01]',
    '20261230[-15]',
    '20261230[1:]',
  ])('refuses the date %s', (written) => {
    expect(refusal(edit(write(simple), '20261230235959.999[-11.50:XYZ]', written))).toMatch(
      /DTPOSTED/,
    );
    expect(refusal(edit(write(simple), '20261201', written))).toMatch(/DTSTART/);
    expect(refusal(edit(write(simple), '20240229', written))).toMatch(/DTASOF/);
  });

  it.each(['20261230', '20261230[+14.00]', '20261230[-14:A_b+1-]', '20261230000000.12[5.75]'])(
    'keeps the written day of %s',
    (written) => {
      const [first] = parseOfx(edit(write(simple), '20261230235959.999[-11.50:XYZ]', written));
      expect(first!.entries[0]!.booked).toBe('2026-12-30');
    },
  );

  it('refuses the whole file when any response or status is bad', () => {
    const second = (tree: Tree) => write(ofx(bank(response(false), tree)));
    const failed = (code: string, severity: string) =>
      edit(write(simple), /(UID-1[\s\S]*?)<CODE>0/, `$1<CODE>${code}`).replace('INFO', severity);
    expect(refusal(failed('2000', 'INFO'))).toMatch(/statement\[0\]: unsuccessful status/);
    expect(refusal(edit(write(simple), '<CODE>0', '<CODE>00'))).toMatch(
      /sign-on: unsuccessful status/,
    );
    expect(refusal(edit(write(simple), 'INFO', 'ERROR'))).toMatch(/SEVERITY/);
    expect(refusal(edit(write(simple), /<CODE>0.*\n/, ''))).toMatch(/expected one CODE/);
    expect(refusal(second(response(true)))).toMatch(/statement\[1\]: expected STMTTRNRS/);
    expect(parseOfx(edit(write(simple), 'INFO', 'WARN'))).toHaveLength(1);
  });

  it.each(['CORRECTFITID', 'CORRECTACTION', 'CURRENCY', 'ORIGCURRENCY', 'STMTTRNP'])(
    'refuses %s',
    (name) => {
      expect(refusal(write(withRow([name, 'SECRET'])))).toMatch(`unsupported ${name}`);
      expect(refusal(write(withRow([name, ''])))).toMatch(`unsupported ${name}`);
    },
  );

  it('refuses statement data outside its place, and envelopes it does not support', () => {
    const inList = (name: string, value: Tree[]) =>
      write(ofx(bank(response(false, [[name, value]]))));
    expect(refusal(inList('WRAPPER', [row()]))).toMatch(/outside its place/);
    expect(refusal(inList('OTHER', [['TRNAMT', '1']]))).toMatch(/TRNAMT outside its place/);
    expect(refusal(inList('BANKTRANLISTP', [['DTASOF', '20261230']]))).toMatch(/BANKTRANLISTP/);
    expect(refusal(write(withRow(['X', [['TRNAMT', '1']]])))).toMatch(/TRNAMT outside/);
    expect(refusal(edit(write(simple), /BANKACCTFROM/g, 'CCACCTFROM'))).toMatch(
      /BANKACCTFROM|does not match/,
    );
    expect(refusal(write(ofx(bank(response(false)), ['INVSTMTMSGSRSV1', [['X', '1']]])))).toMatch(
      /message set/,
    );
    expect(refusal(write(ofx(bank(response(false)), bank(response(false)))))).toMatch(
      /repeated message set/,
    );
    expect(refusal(write(ofx(bank(response(false), ['STMTENDTRNRS', [['X', '1']]]))))).toMatch(
      /STMTTRNRS/,
    );
    expect(refusal(write(['OFX', [bank(response(false))]]))).toMatch(/SIGNONMSGSRSV1/);
    expect(refusal(write(ofx(bank())))).toMatch(/no statement|text/);
    expect(refusal(write(ofx()))).toMatch(/no statement/);
  });

  it.each([
    ['TRNAMT', '1'],
    ['FITID', 'x'],
    ['DTPOSTED', '20261230'],
    ['TRNTYPE', 'DEBIT'],
    ['NAME', 'x'],
    ['MEMO', 'x'],
  ])('refuses a second %s', (name, value) => {
    const extra: Tree[] = name === 'NAME' || name === 'MEMO' ? [[name, value]] : [];
    expect(refusal(write(withRow(...extra, [name, value])))).toMatch(`expected one ${name}`);
  });

  it('refuses other bad fields', () => {
    expect(refusal(write(withRow(['NAME', 'n'], ['PAYEE', [['NAME', 'p']]])))).toMatch(
      /both NAME and PAYEE/,
    );
    expect(refusal(write(withRow(['PAYEE', [['CITY', 'c']]])))).toMatch(/expected one NAME/);
    expect(refusal(write(withRow(['MEMO', [['X', 'y']]])))).toMatch(/unexpected element/);
    expect(refusal(edit(write(simple), '>CREDIT', '>HOLD'))).toMatch(/TRNTYPE/);
    expect(refusal(edit(write(simple), '>CREDIT', '>credit'))).toMatch(/TRNTYPE/);
    expect(refusal(edit(write(simple), '>EUR', '>eur'))).toMatch(/invalid CURDEF/);
    expect(refusal(edit(write(simple), '>EUR', '>ZZZ'), RangeError)).toMatch(/unknown CURDEF/);
    expect(refusal(edit(write(simple), /<TRNUID>UID-1.*\n/, '<TRNUID> </TRNUID>\n'))).toMatch(
      /empty TRNUID/,
    );
    expect(refusal(edit(write(simple), /<DTEND>.*\n/, ''))).toMatch(/expected one DTEND/);
  });

  it('refuses every truncation and anything after the root', () => {
    const document = write(simple);
    const end = document.lastIndexOf('</OFX>') + '</OFX>'.length;
    for (let length = 0; length < end; length += 1) {
      expect(() => parseOfx(document.slice(0, length))).toThrow(SyntaxError);
    }
    expect(refusal(`${document}SECRET`)).toMatch(/./);
    expect(refusal(`${document}<OFX></OFX>`)).toMatch(/./);
    expect(parseOfx(`\uFEFF${document}\r\n `)).toHaveLength(1);
    expect(refusal(`\uFEFF\uFEFF${document}`)).toMatch(/./);
  });
});

const body = render(simple, true);
const sgml = (headers: string[]) => `${headers.join('\n')}\n\n${body}`;

describe('OFX dialect framing', () => {
  it('requires each SGML header once and accepts other metadata once', () => {
    expect(parseOfx(sgml([...HEADERS, 'NEWFILEUID:NONE', 'x-extra:1']))).toHaveLength(1);
    for (const at of [0, 1, 2, 3, 4]) {
      expect(() => parseOfx(sgml(HEADERS.filter((_, index) => index !== at)))).toThrow(SyntaxError);
      expect(() => parseOfx(sgml([...HEADERS, HEADERS[at]!]))).toThrow(SyntaxError);
      const changed = HEADERS.map((line, index) => (index === at ? `${line}0` : line));
      expect(() => parseOfx(sgml(changed))).toThrow(SyntaxError);
    }
    expect(() => parseOfx(sgml([...HEADERS, 'CHARSET:x']))).toThrow('line 7: repeated header');
    expect(() => parseOfx(`${HEADERS.join('\n')}\n${body}`)).toThrow('invalid header line');
    expect(() => parseOfx(`${HEADERS.join('\n')}\n\n<?xml version="1.0"?>\n${body}`)).toThrow(
      'unsupported markup',
    );
  });

  it.each([
    '<!-- x -->',
    '<![CDATA[x]]>',
    '<?OFX ?>',
    '<A b="1"></A>',
    '<a></a>',
    '<A/>',
    '<N:A></N:A>',
    '<EMPTY>\n',
    'loose',
  ])('refuses %j in an SGML body', (markup) => {
    const document = edit(sgml(HEADERS), '<CURDEF>', `${markup}<CURDEF>`);
    expect(() => parseOfx(document)).toThrow(SyntaxError);
  });

  it.each([
    ['OFXHEADER:100', 'OFXHEADER:101'],
    ['VERSION:102', 'VERSION:202'],
  ])('refuses the SGML header %s written as %s', (from, to) => {
    expect(() => parseOfx(edit(sgml(HEADERS), from, to))).toThrow(/missing or unsupported/);
  });

  it.each([
    ['</STMTTRN>', '</OTHER>', 'end tag does not match'],
    ['<OFX>', '<A>\n<TRNAMT>1</A>\n<OFX>', 'more than one root element'],
    ['<OFX>', '<A>1</A>\n<OFX>', 'unexpected text'],
    ['<CURDEF>', '<EMPTY></OTHER>\n<CURDEF>', 'empty element without its end tag'],
  ])('refuses %s written as %j in SGML', (from, to, reason) => {
    expect(() => parseOfx(edit(sgml(HEADERS), from, to))).toThrow(reason);
  });

  it('refuses the predefined xml prefix and anything beside SONRS', () => {
    expect(() => parseOfx(edit(body, '<CURDEF>', '<xml:X/><CURDEF>'))).toThrow('namespaces');
    for (const document of [sgml(HEADERS), body]) {
      expect(() => parseOfx(edit(document, '</SONRS>', '</SONRS><X>1</X>'))).toThrow(
        'expected one SONRS',
      );
    }
  });

  it('decodes three entities once in SGML and keeps other ampersands', () => {
    const document = sgml(HEADERS).replace('<FITID>ROW-1', '<FITID>&amp;lt; &quot; & &#65;');
    expect(parseOfx(document)[0]!.entries[0]!.reference).toBe('&lt; &quot; & &#65;');
  });

  it('accepts XML with or without its declaration and OFX instruction', () => {
    expect(parseOfx(body)).toHaveLength(1);
    const pi = `<?OFX VERSION = '211' OFXHEADER="200" COMPRESSION="NONE" ?>`;
    expect(parseOfx(`<!-- <?OFX bad?> -->\n<?other?>\n${pi}\n${body}`)).toHaveLength(1);
    expect(parseOfx(`<?OFXX nonsense?>${body}`)).toHaveLength(1);
    const inBody = edit(body, '<CURDEF>', '<?OFX nonsense?><!--<STMTTRNP>--><CURDEF>');
    expect(parseOfx(inBody)).toHaveLength(1);
  });

  it.each([
    '<?OFX?>',
    '<?OFX OFXHEADER="100" VERSION="220"?>',
    '<?OFX OFXHEADER="200" VERSION="102"?>',
    '<?OFX OFXHEADER=200 VERSION="220"?>',
    '<?OFX OFXHEADER="200" VERSION="220" VERSION="220"?>',
    '<?OFX OFXHEADER="200"VERSION="220"?>',
    '<?OFX OFXHEADER="200" VERSION="220" junk?>',
    '<?OFX OFXHEADER="200" VERSION="220"?><?OFX OFXHEADER="200" VERSION="220"?>',
    '<?OFX OFXHEADER="200" VERSION="220" SECURITY="TYPE1"?>',
    '<?OFX OFXHEADER="200" VERSION="220" SECURITY=""?>',
    '<?OFX OFXHEADER="200" VERSION="220" COMPRESSION="ZIP"?>',
  ])('refuses the prolog %s', (prolog) => {
    expect(() => parseOfx(`${prolog}\n${body}`)).toThrow('OFX instruction');
  });

  it.each([
    ['an ERROR STATUS in STMTRS', 'STMTRS', 'STATUS'],
    ['an ERROR STATUS in STMTTRN', 'STMTTRN', 'STATUS'],
    ['CURDEF in STMTTRN', 'STMTTRN', 'CURDEF'],
    ['CURDEF in STMTTRNRS', 'STMTTRNRS', 'CURDEF'],
  ])('refuses %s in either response', (_, place, name) => {
    const extra =
      name === 'STATUS'
        ? '<STATUS><CODE>2000</CODE><SEVERITY>ERROR</SEVERITY></STATUS>'
        : '<CURDEF>USD</CURDEF>';
    const two = ofx(bank(response(false), response(false, [row()], 'UID-2')));
    for (const [, dialect] of DIALECTS) {
      const document = dialect(two);
      expect(parseOfx(document)).toHaveLength(2);
      // the start tag of the first response's element, then of the second's
      const tags = [...document.matchAll(new RegExp(`<${place}>`, 'g'))];
      expect(tags).toHaveLength(2);
      for (const tag of tags) {
        const at = tag.index + tag[0].length;
        const faulty = document.slice(0, at) + extra + document.slice(at);
        expect(() => parseOfx(faulty)).toThrow(SyntaxError);
        expect(() => parseOfx(faulty)).toThrow(`${name} outside its place`);
      }
    }
  });

  it('checks an OFX instruction that follows a comment', () => {
    const pi = '<!-- c --><?OFX OFXHEADER="100" VERSION="102"?>';
    expect(() => parseOfx(`${pi}${body}`)).toThrow('OFX instruction');
  });

  it('never skips a row in an XML element of another case', () => {
    const lower = edit(body, '<STMTTRN>', '<stmttrn>').replace('</STMTTRN>', '</stmttrn>');
    expect(() => parseOfx(lower)).toThrow('TRNAMT outside its place');
  });

  it('refuses namespaces, a DOCTYPE and a non-string', () => {
    expect(() => parseOfx(body.replace('<OFX>', '<OFX xmlns="urn:example">'))).toThrow(SyntaxError);
    expect(() => parseOfx(edit(body, '<CURDEF>', '<X xmlns="urn:x"/><CURDEF>'))).toThrow(
      'namespaces',
    );
    for (const attribute of ['xmlns=""', 'xmlns:a="urn:x"', 'xml:lang="en"']) {
      expect(() => parseOfx(edit(body, '<CURDEF>', `<CURDEF ${attribute}>`))).toThrow('namespaces');
    }
    expect(parseOfx(edit(body, '<CURDEF>', '<CURDEF a="1">'))).toHaveLength(1);
    expect(() => parseOfx(`<!DOCTYPE OFX>${body}`)).toThrow('DOCTYPE');
    expect(() => parseOfx(undefined as never)).toThrow(TypeError);
  });

  it('reads deep and many elements without recursion', () => {
    const deep = `${'<X>'.repeat(50_000)}<Y></Y>${'</X>'.repeat(50_000)}`;
    for (const document of [sgml(HEADERS), body]) {
      expect(parseOfx(edit(document, '<CURDEF>', `${deep}<CURDEF>`))).toHaveLength(1);
      const wide = `<X>${'<Y>1</Y>'.repeat(200_000)}</X><CURDEF>`;
      expect(parseOfx(edit(document, '<CURDEF>', wide))).toHaveLength(1);
    }
  });
});

describe('OFX refusals that could otherwise lose a row or repeat the file', () => {
  const unclosed = open(simple);

  it('refuses a row or response that is not complete', () => {
    const two = open(ofx(bank(response(false, [row(), row()]))));
    expect(() => parseOfx(edit(two, '</STMTTRN>\n', ''))).toThrow(SyntaxError);
    const failed = ofx(bank(['STMTTRNRS', [['TRNUID', 'u'], status()]]));
    expect(() => parseOfx(open(failed))).toThrow('expected one STMTRS');
    const investments = ofx(['INVSTMTMSGSRSV1', [['INVSTMTTRNRS', [['TRNUID', 'u']]]]]);
    expect(() => parseOfx(open(investments))).toThrow('unsupported message set');
    expect(() => parseOfx(body.replaceAll(/<\/(?:CODE|TRNAMT)>/g, ''))).toThrow(SyntaxError);
  });

  it('never lets an empty unclosed tag swallow the fields after it', () => {
    for (const name of ['MEMO', 'VENDOR.EXT']) {
      const document = edit(unclosed, '<TRNAMT>', `<${name}>\n<TRNAMT>`);
      expect(() => parseOfx(document)).toThrow(SyntaxError);
    }
  });

  it.each([
    ['-012.50', 'SECRET'],
    ['-012.50', '1,SECRET'],
    ['20261201', 'SECRET'],
    ['>CREDIT', '>SECRET-TYPE'],
    ['>EUR', '>SECRET'],
    ['<CURDEF>', '<SECRET a="SECRET"><CURDEF>'],
    ['<CURDEF>', '</SECRET><CURDEF>'],
    ['<CURDEF>', '&SECRET;<CURDEF>'],
    ['VERSION:102', 'VERSION:SECRET'],
  ])('does not repeat the file when %s becomes %s', (from, to) => {
    for (const document of [unclosed, xml(simple)]) {
      if (!document.includes(from)) {
        continue;
      }
      expect(() => parseOfx(document.replace(from, to))).toThrow(/^(?![\s\S]*SECRET)/);
    }
  });
});
