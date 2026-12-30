import { describe, expect, it } from 'vitest';
import { parseCamt053 } from '../src/entries/statements.js';

const wrap = (body: string, version = '08') =>
  `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.${version}"><BkToCstmrStmt>${body}</BkToCstmrStmt></Document>`;
const statement = (body: string) =>
  `<Stmt><Id>example</Id><Acct/><Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp><Amt Ccy="EUR">0</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-30</Dt></Dt></Bal>${body}</Stmt>`;
const item = (sign = 'CRDT', reversal = 'false', status = '<Cd>BOOK</Cd>') =>
  `<Ntry><Amt Ccy="EUR">12.34</Amt><CdtDbtInd>${sign}</CdtDbtInd><RvslInd>${reversal}</RvslInd><Sts>${status}</Sts></Ntry>`;
const parse = (body: string) => parseCamt053(wrap(statement(body)))[0]!;

describe('camt.053 statement reader', () => {
  it.each([
    ['CRDT', 'false', '12.34 EUR'],
    ['CRDT', 'true', '12.34 EUR'],
    ['DBIT', 'false', '-12.34 EUR'],
    ['DBIT', 'true', '-12.34 EUR'],
  ])('uses %s not reversal %s for the sign', (sign, reversal, expected) => {
    const entry = parse(item(sign, reversal)).entries[0]!;
    expect(String(entry.amount)).toBe(expected);
    expect(entry.reversal).toBe(reversal === 'true');
  });
  it('reads .02 plain statuses and .08 choices, account and signed balances', () => {
    expect(
      parseCamt053(wrap(statement(item('DBIT', 'true', 'BOOK')), '02'))[0]!.entries[0]!.status,
    ).toBe('booked');
    const xml = wrap(
      statement(item())
        .replace('<Acct/>', '<Acct><Id><IBAN>EXAMPLE</IBAN></Id><Ccy>EUR</Ccy></Acct>')
        .replace('<Cd>OPBD</Cd>', '<Prtry>OPBD</Prtry>')
        .replace('<CdtDbtInd>CRDT</CdtDbtInd><Dt>', '<CdtDbtInd>DBIT</CdtDbtInd><Dt>'),
    );
    const result = parseCamt053(xml)[0]!;
    expect(result.account).toEqual({ iban: 'EXAMPLE', currency: 'EUR' });
    expect(result.balances[0]).toMatchObject({ proprietary: 'OPBD', date: '2026-12-30' });
    expect(Object.isFrozen(result.balances[0]!.amount)).toBe(true);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.account)).toBe(true);
    expect(Object.isFrozen(result.entries[0])).toBe(true);
    expect(Object.isFrozen(result.entries[0]!.amount)).toBe(true);
    expect(Object.isFrozen(result.entries[0]!.details)).toBe(true);
  });
  it.each([
    ['BOOK', 'booked'],
    ['PDNG', 'pending'],
    ['INFO', 'other'],
    ['FUTR', 'other'],
    ['NEW', 'other'],
  ])('maps %s to %s', (code, expected) => {
    expect(parse(item('CRDT', 'false', `<Cd>${code}</Cd>`)).entries[0]).toMatchObject({
      status: expected,
      statusCode: code,
    });
  });
  it('keeps statements, entries and balances in order and signs balances on their own indicators', () => {
    const first = statement(item('DBIT') + item('CRDT'))
      .replace('<Acct/>', '<Acct><Id><Othr><Id>other</Id></Othr></Id></Acct>')
      .replace('<Amt Ccy="EUR">0</Amt>', '<Amt Ccy="EUR">2</Amt>')
      .replace('<CdtDbtInd>CRDT</CdtDbtInd><Dt>', '<CdtDbtInd>DBIT</CdtDbtInd><Dt>');
    const result = parseCamt053(wrap(first + statement('').replace('example', 'second')));
    expect(result.map((s) => s.id)).toEqual(['example', 'second']);
    expect(result[0]!.account).toEqual({ other: 'other' });
    expect(String(result[0]!.balances[0]!.amount)).toBe('-2.00 EUR');
    expect(result[0]!.entries.map((e) => String(e.amount))).toEqual(['-12.34 EUR', '12.34 EUR']);
    expect(result[1]!.entries).toEqual([]);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result[0]!.balances)).toBe(true);
    expect(Object.isFrozen(result[0]!.entries)).toBe(true);
  });
  it('reads numeric reversal booleans and defaults a missing reversal to false', () => {
    for (const [literal, expected] of [
      ['1', true],
      ['0', false],
    ] as const) {
      expect(parse(item('CRDT', literal)).entries[0]!.reversal).toBe(expected);
    }
    expect(parse(item().replace('<RvslInd>false</RvslInd>', '')).entries[0]!.reversal).toBe(false);
  });
  it('does not trim non-XML whitespace around a status', () => {
    expect(parse(item('CRDT', 'false', '<Cd>\u00a0BOOK\u00a0</Cd>')).entries[0]).toMatchObject({
      status: 'other',
      statusCode: '\u00a0BOOK\u00a0',
    });
  });
  it('never treats a proprietary BOOK as booked', () => {
    expect(parse(item('CRDT', 'false', '<Prtry>BOOK</Prtry>')).entries[0]!.status).toBe('other');
  });
  it('trims XML whitespace on a plain status', () => {
    const xml = wrap(statement(item('CRDT', 'false', ' \tBOOK\n ')), '02');
    expect(parseCamt053(xml)[0]!.entries[0]).toMatchObject({
      status: 'booked',
      statusCode: 'BOOK',
    });
  });
  it('keeps every batch detail in order, with direct and fallback amounts', () => {
    const batch = item().replace(
      '</Ntry>',
      `<NtryDtls><TxDtls><Amt Ccy="USD">1.50000</Amt><CdtDbtInd>DBIT</CdtDbtInd><Refs><EndToEndId>first</EndToEndId></Refs><RmtInf><Ustrd>a</Ustrd><Ustrd>b</Ustrd></RmtInf><AddtlTxInf>c</AddtlTxInf></TxDtls></NtryDtls><NtryDtls><TxDtls><AmtDtls><TxAmt><Amt Ccy="EUR">2</Amt></TxAmt></AmtDtls><Refs><TxId>second</TxId></Refs></TxDtls><TxDtls/></NtryDtls></Ntry>`,
    );
    const entry = parse(batch).entries[0]!;
    expect(entry.details).toHaveLength(3);
    expect(String(entry.details[0]!.amount)).toBe('-1.50 USD');
    expect(entry.details[0]).toMatchObject({ endToEndId: 'first', text: 'a\nb\nc' });
    expect(String(entry.details[1]!.amount)).toBe('2.00 EUR');
    expect(entry.details[1]!.transactionId).toBe('second');
    expect(entry.details[2]).toEqual({});
    expect(Object.isFrozen(entry.details[0])).toBe(true);
    expect(Object.isFrozen(entry.details[0]!.amount)).toBe(true);
    expect(Object.isFrozen(entry.details[2])).toBe(true);
  });
  it('uses the entry sign for a version 02 fallback detail', () => {
    const detail =
      '<NtryDtls><TxDtls><AmtDtls><TxAmt><Amt Ccy="JPY">7</Amt></TxAmt></AmtDtls></TxDtls></NtryDtls>';
    const xml = wrap(
      statement(item('DBIT', 'false', 'BOOK').replace('</Ntry>', detail + '</Ntry>')),
      '02',
    );
    expect(String(parseCamt053(xml)[0]!.entries[0]!.details[0]!.amount)).toBe('-7 JPY');
  });
  it('keeps an entry bank reference and free text', () => {
    const xml = item().replace(
      '</Ntry>',
      '<AcctSvcrRef>BANK-ROW</AcctSvcrRef><AddtlNtryInf>note</AddtlNtryInf></Ntry>',
    );
    expect(parse(xml).entries[0]).toMatchObject({ bankReference: 'BANK-ROW', text: 'note' });
  });
  it('prefers a detail direct amount to its different fallback', () => {
    const xml = item().replace(
      '</Ntry>',
      '<NtryDtls><TxDtls><Amt Ccy="USD">3</Amt><AmtDtls><TxAmt><Amt Ccy="EUR">9</Amt></TxAmt></AmtDtls></TxDtls></NtryDtls></Ntry>',
    );
    expect(String(parse(xml).entries[0]!.details[0]!.amount)).toBe('3.00 USD');
  });
  it('takes dates as written, and trims non-significant amount digits', () => {
    const xml = item()
      .replace('12.34', '+00012.3400000')
      .replace(
        '</Ntry>',
        '<BookgDt><DtTm>2026-12-30T23:00:00-05:00</DtTm></BookgDt><ValDt><Dt>2026-12-30Z</Dt></ValDt></Ntry>',
      );
    expect(parse(xml).entries[0]).toMatchObject({ booked: '2026-12-30', valued: '2026-12-30' });
    expect(String(parse(xml).entries[0]!.amount)).toBe('12.34 EUR');
  });
  it('validates leap days and rejects year zero', () => {
    const on = (day: string) => wrap(statement(item()).replace('2026-12-30', day));
    expect(parseCamt053(on('2024-02-29'))[0]!.balances[0]!.date).toBe('2024-02-29');
    expect(parseCamt053(on('2000-02-29'))[0]!.balances[0]!.date).toBe('2000-02-29');
    expect(() => parseCamt053(on('2023-02-29'))).toThrow(SyntaxError);
    expect(() => parseCamt053(on('1900-02-29'))).toThrow(SyntaxError);
    expect(() => parseCamt053(on('0000-12-30'))).toThrow(SyntaxError);
  });
  it('refuses midnight 24:00 date-times', () => {
    const xml = item().replace(
      '</Ntry>',
      '<BookgDt><DtTm>2026-12-30T24:00:00Z</DtTm></BookgDt></Ntry>',
    );
    expect(() => parse(xml)).toThrow(SyntaxError);
  });
  it('accepts the +14:00 zone limit and refuses zones beyond it', () => {
    const withZone = (zone: string) =>
      item().replace(
        '</Ntry>',
        `<BookgDt><DtTm>2026-12-30T23:59:00${zone}</DtTm></BookgDt></Ntry>`,
      );
    expect(parse(withZone('+14:00')).entries[0]!.booked).toBe('2026-12-30');
    expect(() => parse(withZone('+14:01'))).toThrow(SyntaxError);
    expect(() => parse(withZone('+15:00'))).toThrow(SyntaxError);
  });
  it.each([
    [' +0000000000000000000000000 ', 'DBIT', '0.00 EUR'],
    ['.5', 'CRDT', '0.50 EUR'],
    ['5.', 'CRDT', '5.00 EUR'],
    ['1.0000100', 'CRDT', '1.00001 EUR'],
    ['123456789012345678', 'CRDT', '123456789012345678.00 EUR'],
  ])('reads exact decimal %s', (value, sign, expected) => {
    expect(String(parse(item(sign).replace('12.34', value)).entries[0]!.amount)).toBe(expected);
  });
  it('preserves status codes and remittance text as written', () => {
    const xml = item('CRDT', 'false', '<Prtry> BOOK </Prtry>').replace(
      '</Ntry>',
      '<AddtlNtryInf>  example  </AddtlNtryInf></Ntry>',
    );
    expect(parse(xml).entries[0]).toMatchObject({
      status: 'other',
      statusCode: 'BOOK',
      text: '  example  ',
    });
  });
  it('skips an entry-shaped element in another namespace', () => {
    const foreign =
      '<x:Ntry xmlns:x="urn:other"><x:Amt Ccy="EUR">999</x:Amt><x:CdtDbtInd>CRDT</x:CdtDbtInd><x:Sts>BOOK</x:Sts></x:Ntry>';
    expect(parse(foreign + item()).entries).toHaveLength(1);
  });
  it('skips unknown Unicode and nonstandard names without treating them as entries', () => {
    const xml = wrap(statement(item() + '<未認識><Ntry/></未認識><1extra/>'));
    const entries = parseCamt053(xml)[0]!.entries;
    expect(entries).toHaveLength(1);
    expect(String(entries[0]!.amount)).toBe('12.34 EUR');
  });
  it.each([
    ['amount', (s: string) => s.replace('12.34', '1<Ignore/>2')],
    [
      'indicator',
      (s: string) => s.replace('CRDT</CdtDbtInd><RvslInd>', 'CR<Ignore/>DT</CdtDbtInd><RvslInd>'),
    ],
    ['date', (s: string) => s.replace('2026-12-30', '2026-12<Ignore/>-30')],
    ['foreign namespace', (s: string) => s.replace('12.34', '1<x:Ignore xmlns:x="other"/>2')],
  ])('refuses a child element inside %s text', (_name, change) => {
    const xml = wrap(statement(item()));
    expect(() => parseCamt053(xml)).not.toThrow();
    expect(() => parseCamt053(change(xml))).toThrow(SyntaxError);
  });
  it.each([
    ['status', (s: string) => s.replace('<Sts><Cd>', '<Sts>BOOK<Cd>')],
    ['statement', (s: string) => s.replace('<Stmt><Id>', '<Stmt>unexpected<Id>')],
    ['date', (s: string) => s.replace('<Dt><Dt>', '<Dt>unexpected<Dt>')],
  ])('refuses text alongside children in %s', (_name, change) => {
    const xml = wrap(statement(item()));
    expect(() => parseCamt053(xml)).not.toThrow();
    expect(() => parseCamt053(change(xml))).toThrow(SyntaxError);
  });
  it('trims XML whitespace on status and balance codes but preserves free text', () => {
    const xml = wrap(
      statement(
        item('CRDT', 'false', '<Cd> \nBOOK\t</Cd>').replace(
          '</Ntry>',
          '<NtryRef> \u00a0 </NtryRef></Ntry>',
        ),
      )
        .replace('<Cd>OPBD</Cd>', '<Cd> OPBD </Cd>')
        .replace('</CdOrPrtry>', '</CdOrPrtry><SubTp><Prtry> INTM </Prtry></SubTp>'),
    );
    const result = parseCamt053(xml)[0]!;
    expect(result.entries[0]).toMatchObject({
      status: 'booked',
      statusCode: 'BOOK',
      reference: ' \u00a0 ',
    });
    expect(result.balances[0]).toMatchObject({ code: 'OPBD', subtype: 'INTM' });
    expect(() => parse(item().replace('12.34', '\u00a012.34'))).toThrow(SyntaxError);
    expect(() => parse(item().replace('12.34', '\ufeff12.34'))).toThrow(SyntaxError);
  });
  it('accepts comments, CDATA and instructions inside text values', () => {
    const xml = item().replace('12.34', '12<!-- comment -->.<?p instruction?><![CDATA[34]]>');
    expect(String(parse(xml).entries[0]!.amount)).toBe('12.34 EUR');
  });
  it('accepts XML 1.0 declarations, ordinary instructions, comments and the xml namespace', () => {
    const xml = wrap(statement(item()));
    for (const prefix of [
      '<?xml version="1.0"?>',
      "\ufeff<?xml version = '1.0' encoding='UTF-8' standalone = 'yes' ?>",
      '<?xml version="1.0" standalone="no"?>',
      '<?xml-stylesheet type="text/xsl"?>',
      '<?ordinary anything?><!----><!--x-y-->',
    ]) {
      expect(parseCamt053(prefix + xml)[0]!.entries).toHaveLength(1);
    }
    const legal = xml.replace(
      '<Document ',
      '<Document xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:lang="en" ',
    );
    expect(parseCamt053(legal)[0]!.entries).toHaveLength(1);
  });
  it.each([
    ['empty XML declaration', (s: string) => '<?xml?>' + s],
    ['XML 1.1 declaration', (s: string) => '<?xml version="1.1"?>' + s],
    ['declaration without version', (s: string) => '<?xml encoding="UTF-8"?>' + s],
    ['invalid declaration encoding', (s: string) => '<?xml version="1.0" encoding="1bad"?>' + s],
    ['invalid standalone', (s: string) => '<?xml version="1.0" standalone="maybe"?>' + s],
    ['declaration without separator', (s: string) => '<?xml version="1.0"encoding="UTF-8"?>' + s],
    [
      'declaration fields out of order',
      (s: string) => '<?xml version="1.0" standalone="yes" encoding="UTF-8"?>' + s,
    ],
    ['duplicate declaration version', (s: string) => '<?xml version="1.0" version="1.0"?>' + s],
    ['comment ending in hyphen', (s: string) => '<!--x--->' + s],
    [
      'xmlns URI bound to prefix',
      (s: string) => s.replace('<Document ', '<Document xmlns:x="http://www.w3.org/2000/xmlns/" '),
    ],
    [
      'xml URI bound to another prefix',
      (s: string) =>
        s.replace('<Document ', '<Document xmlns:x="http://www.w3.org/XML/1998/namespace" '),
    ],
    [
      'xml prefix bound elsewhere',
      (s: string) => s.replace('<Document ', '<Document xmlns:xml="urn:other" '),
    ],
    [
      'xmlns URI bound as default',
      (s: string) => s.replace('</Stmt>', '<Unseen xmlns="http://www.w3.org/2000/xmlns/"/></Stmt>'),
    ],
    [
      'xml URI bound as default',
      (s: string) =>
        s.replace('</Stmt>', '<Unseen xmlns="http://www.w3.org/XML/1998/namespace"/></Stmt>'),
    ],
  ])('refuses %s', (_name, change) => {
    const xml = wrap(statement(item()));
    expect(parseCamt053(xml)[0]!.entries).toHaveLength(1);
    expect(() => parseCamt053(change(xml))).toThrow(SyntaxError);
  });
  it('checks expanded attribute names across namespace aliases', () => {
    const xml = wrap(statement(item())).replace(
      '<Document ',
      '<Document xmlns:a="urn:same" xmlns:b="urn:same" a:first="1" b:second="2" ',
    );
    expect(parseCamt053(xml)[0]!.entries).toHaveLength(1);
    expect(() => parseCamt053(xml.replace('b:second=', 'b:first='))).toThrow(SyntaxError);
    const encodedAlias = xml
      .replace('xmlns:b="urn:same"', 'xmlns:b="urn:sa&#109;e"')
      .replace('b:second=', 'b:first=');
    expect(() => parseCamt053(encodedAlias)).toThrow(SyntaxError);
    const different = xml
      .replace('xmlns:b="urn:same"', 'xmlns:b="urn:different"')
      .replace('b:second=', 'b:first=');
    expect(parseCamt053(different)[0]!.entries).toHaveLength(1);
  });
  it('reports the exact line and safe cause for a malformed character reference or text delimiter', () => {
    for (const [fault, reason] of [
      ['&#xG;', 'invalid character reference'],
      [']]>', 'invalid text delimiter'],
      ['&#0;', 'forbidden character'],
    ] as const) {
      const xml = wrap(
        statement(item().replace('</Ntry>', `<NtryRef>example\n${fault}</NtryRef></Ntry>`)),
      );
      try {
        parseCamt053(xml);
        throw new Error('expected failure');
      } catch (error) {
        expect(error).toBeInstanceOf(SyntaxError);
        expect((error as Error).message).toBe(`Statement XML line 2: ${reason}`);
        expect((error as Error).message).not.toContain(fault);
      }
    }
  });
  it('names the line and the XML fault without echoing input', () => {
    const xml = wrap(statement(item())).replace('12.34', '12.34\n&secret;');
    try {
      parseCamt053(xml);
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).toMatch(/line 2.*unknown entity/);
      expect(String(error)).not.toContain('secret');
    }
    expect(() => parseCamt053('<!DOCTYPE Document><Document/>')).toThrow(/DOCTYPE/);
    expect(() => parseCamt053('<Document>')).toThrow(/unclosed/);
    expect(() => parseCamt053('<Document></Wrong>')).toThrow(/closing tag/);
    expect(() => parseCamt053('<Document>\u0001</Document>')).toThrow(/forbidden character/);
    expect(() => parseCamt053(wrap(statement(item())).replaceAll('Document', 'Wrong'))).toThrow(
      /root is not Document/,
    );
  });
  it('reads prefixes, comments, character references, CDATA, PI and line ends by place', () => {
    const xml = wrap(
      statement(
        item().replace(
          '</Ntry>',
          '<AddtlNtryInf><![CDATA[<Ntry>]]>&amp;&#65;&#x42;\r\nend</AddtlNtryInf><!-- <Ntry/> --></Ntry>',
        ),
      ),
    )
      .replaceAll(
        '<Document ',
        '<x:Document xmlns:x="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08" ',
      )
      .replace('</Document>', '</x:Document>');
    expect(parseCamt053(`\ufeff<?xml version="1.0"?>${xml}`)[0]!.entries[0]!.text).toBe(
      '<Ntry>&AB\nend',
    );
  });
  it.each([
    ['missing account', (s: string) => s.replace('<Acct/>', '')],
    ['duplicate account', (s: string) => s.replace('<Acct/>', '<Acct/><Acct/>')],
    [
      'duplicate amount',
      (s: string) =>
        s.replace(
          '<Amt Ccy="EUR">12.34</Amt>',
          '<Amt Ccy="EUR">12.34</Amt><Amt Ccy="EUR">12.34</Amt>',
        ),
    ],
    ['empty balance code', (s: string) => s.replace('<Cd>OPBD</Cd>', '<Cd/>')],
    ['missing balance date', (s: string) => s.replace('<Dt><Dt>2026-12-30</Dt></Dt>', '')],
    ['empty date', (s: string) => s.replace('2026-12-30', '')],
    [
      'both date choices',
      (s: string) =>
        s.replace('<Dt>2026-12-30</Dt>', '<Dt>2026-12-30</Dt><DtTm>2026-12-30T10:00:00Z</DtTm>'),
    ],
    [
      'both status choices',
      (s: string) => s.replace('<Cd>BOOK</Cd>', '<Cd>BOOK</Cd><Prtry>BOOK</Prtry>'),
    ],
    [
      'both account choices',
      (s: string) =>
        s.replace('<Acct/>', '<Acct><Id><IBAN>EXAMPLE</IBAN><Othr><Id>x</Id></Othr></Id></Acct>'),
    ],
    ['empty statement id', (s: string) => s.replace('example', '')],
    ['missing status', (s: string) => s.replace('<Sts><Cd>BOOK</Cd></Sts>', '')],
    ['empty status', (s: string) => s.replace('<Cd>BOOK</Cd>', '<Cd/>')],
    ['duplicate status', (s: string) => s.replace('</Sts>', '</Sts><Sts>BOOK</Sts>')],
    [
      'missing indicator',
      (s: string) => s.replace('<CdtDbtInd>CRDT</CdtDbtInd><RvslInd>', '<RvslInd>'),
    ],
    [
      'bad indicator',
      (s: string) => s.replace('CRDT</CdtDbtInd><RvslInd>', 'WRONG</CdtDbtInd><RvslInd>'),
    ],
    ['negative zero', (s: string) => s.replace('12.34', '-0')],
    ['exponent', (s: string) => s.replace('12.34', '1e1')],
    ['empty amount', (s: string) => s.replace('12.34', '')],
    ['six decimals', (s: string) => s.replace('12.34', '1.123456')],
    ['nineteen digits', (s: string) => s.replace('12.34', '1234567890123456789')],
    ['invalid currency', (s: string) => s.replace('Ccy="EUR">12', 'Ccy="eur">12')],
    [
      'wrong parent',
      (s: string) =>
        s.replace(
          '<Amt Ccy="EUR">12.34</Amt>',
          '<NtryDtls><TxDtls><Amt Ccy="EUR">12.34</Amt></TxDtls></NtryDtls>',
        ),
    ],
    ['invalid date', (s: string) => s.replace('2026-12-30', '2026-02-30')],
    ['invalid year', (s: string) => s.replace('2026-12-30', '02026-12-30')],
    ['invalid reversal', (s: string) => s.replace('<RvslInd>false', '<RvslInd>perhaps')],
    ['bad entity', (s: string) => s.replace('example', 'example&bad;')],
    ['bare ampersand', (s: string) => s.replace('example', 'a & b')],
    ['invalid XML character', (s: string) => s.replace('example', 'a\u0001b')],
    ['forbidden numeric reference', (s: string) => s.replace('example', 'example&#0;')],
    ['unclosed tag', (s: string) => s.replace('</Ntry>', '')],
    ['mismatched tag', (s: string) => s.replace('</Ntry>', '</Wrong>')],
    ['second root', (s: string) => `${s}<x/>`],
    ['text after root', (s: string) => `${s}oops`],
    ['doctype', (s: string) => `<!DOCTYPE Document>${s}`],
    ['invalid text delimiter', (s: string) => s.replace('example', ']]>')],
  ])('refuses %s', (_name, change) => {
    const valid = wrap(statement(item()));
    expect(() => parseCamt053(valid)).not.toThrow();
    expect(() => parseCamt053(change(valid))).toThrow(SyntaxError);
  });
  it('refuses unknown currencies without leaking private input', () => {
    const xml = wrap(statement(item().replace('Ccy="EUR">12', 'Ccy="ZZZ">12')));
    expect(() => parseCamt053(xml)).toThrow(RangeError);
    expect(() => parseCamt053(xml)).toThrow(/statement\[0\] entry\[0\].*ZZZ/);
  });
  it('does not repeat private text in an error', () => {
    const xml = wrap(
      statement(item().replace('12.34', '-0'))
        .replace('example', 'PERSON-SECRET')
        .replace('<Acct/>', '<Acct><Id><IBAN>EXAMPLE-IBAN</IBAN></Id></Acct>'),
    );
    try {
      parseCamt053(xml);
      throw new Error('expected a failure');
    } catch (error) {
      expect(String(error)).not.toContain('PERSON-SECRET');
      expect(String(error)).not.toContain('EXAMPLE-IBAN');
      expect(error).toBeInstanceOf(SyntaxError);
    }
  });
  it('rejects unsupported versions and documents without statements', () => {
    for (const version of ['01', '14'])
      expect(() => parseCamt053(wrap(statement(item()), version))).toThrow(new RegExp(version));
    expect(() => parseCamt053(wrap(''))).toThrow(SyntaxError);
    expect(() =>
      parseCamt053('<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"/>'),
    ).toThrow(/BkToCstmrStmt/);
    expect(() => parseCamt053('<Document/>')).toThrow(SyntaxError);
    expect(() => parseCamt053(null as unknown as string)).toThrow(TypeError);
    expect(() => parseCamt053(null as unknown as string)).toThrow('Statement XML must be a string');
  });
  it('refuses every truncation', () => {
    const xml = wrap(statement(item()));
    for (let at = 0; at < xml.length; at += 1)
      expect(() => parseCamt053(xml.slice(0, at)), `cut ${at}`).toThrow(SyntaxError);
    expect(parseCamt053(xml)).toHaveLength(1);
  });
});
