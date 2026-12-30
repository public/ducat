import { describe, expect, it } from 'vitest';
import { money } from '../src/index.js';
import { parseMt940 } from '../src/entries/statements.js';

// Every message here is made up.
const HEAD = [':20:EXAMPLE', ':25:EXAMPLE-ACCOUNT', ':28C:1/1', ':60F:C261230EUR100,00'];
const TAIL = [':62F:C261231EUR100,00'];
const text = (...lines: string[]) => `${lines.join('\n')}\n`;
const message = (...body: string[]) => text(...HEAD, ...body, ...TAIL, '-');
const one = (...body: string[]) => parseMt940(message(...body))[0]!;
const line = (value: string) => one(`:61:${value}`).entries[0]!;
const HEADER = '{1:F01EXAMPLE}{2:I940EXAMPLE}{3:{108:EXAMPLE}}{4:';
const wrap = (trailer = '', header = HEADER) => text(header, ...HEAD, ...TAIL, `-}${trailer}`);

/** The message of the SyntaxError that refuses the input, or why there is none. */
const refusal = (input: string): string => {
  try {
    parseMt940(input);
  } catch (error) {
    return error instanceof SyntaxError ? error.message : `not a SyntaxError: ${String(error)}`;
  }
  return 'accepted';
};
const replaced = (from: string, to: string) => message().replace(from, to);

describe('MT940 statement reader', () => {
  it('reads one deeply frozen statement with its identifiers verbatim', () => {
    const result = parseMt940(
      message(
        ':61:2612301231C25,00NTRFref 1 //bank//x ',
        'left out',
        ':86:first',
        ' second ',
      ).replace(':20:EXAMPLE', ':20: EXAMPLE \n:21:RELATED'),
    );
    expect(result).toEqual([
      {
        id: ' EXAMPLE ',
        account: { other: 'EXAMPLE-ACCOUNT' },
        balances: [
          { code: 'OPBD', amount: money('100.00', 'EUR'), date: '2026-12-30' },
          { code: 'CLBD', amount: money('100.00', 'EUR'), date: '2026-12-31' },
        ],
        entries: [
          {
            amount: money('25.00', 'EUR'),
            booked: '2026-12-31',
            valued: '2026-12-30',
            status: 'booked',
            reversal: false,
            reference: 'ref 1 ',
            bankReference: 'bank//x ',
            text: 'first\n second ',
            details: [],
          },
        ],
      },
    ]);
    const statement = result[0]!;
    const entry = statement.entries[0]!;
    for (const value of [
      result,
      statement,
      statement.account,
      statement.balances,
      statement.balances[0]!,
      statement.balances[0]!.amount,
      statement.entries,
      entry,
      entry.amount,
      entry.details,
    ]) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it('signs every mark on the account side, reversals once', () => {
    const entries = one(
      ':61:261230D30,00NTRFa',
      ':61:261230RD30,00NTRFb',
      ':61:261230C20,00NTRFc',
      ':61:261230RC20,00NTRFd',
    ).entries;
    expect(entries.map((entry) => String(entry.amount))).toEqual([
      '-30.00 EUR',
      '30.00 EUR',
      '20.00 EUR',
      '-20.00 EUR',
    ]);
    expect(entries.map((entry) => entry.reversal)).toEqual([false, true, false, true]);
    let balance = money('100.00', 'EUR');
    const running = entries.map((entry) => {
      balance = balance.add(entry.amount);
      return String(balance);
    });
    expect(running).toEqual(['70.00 EUR', '100.00 EUR', '120.00 EUR', '100.00 EUR']);
  });

  it('never makes a negative zero', () => {
    const statement = parseMt940(
      message(':61:261230D0,NTRFa', ':61:261230RC0,00NTRFb').replaceAll(
        'C261230EUR100',
        'D261230EUR0',
      ),
    )[0]!;
    for (const value of [...statement.entries, statement.balances[0]!]) {
      expect(Object.is(value.amount.minor, 0)).toBe(true);
    }
  });

  it('reads debit, intermediate, available and forward balances in order', () => {
    const input = text(
      ...HEAD.slice(0, 3),
      ':60M:D261230EUR50,00',
      ':61:261230C80,00NTRFa',
      ':62M:C261230EUR999,00',
      ':64:D261230EUR1,',
      ':65:C270101EUR2,',
      ':65:D270102EUR3,',
      ':86:about the statement',
      'and more',
      '-',
    );
    const balances = parseMt940(input)[0]!.balances;
    expect(balances.map((balance) => [balance.code, balance.proprietary, balance.subtype])).toEqual(
      [
        ['OPBD', undefined, 'INTM'],
        ['CLBD', undefined, 'INTM'],
        [undefined, '64', undefined],
        [undefined, '65', undefined],
        [undefined, '65', undefined],
      ],
    );
    expect(balances.map((balance) => String(balance.amount))).toEqual([
      '-50.00 EUR',
      '999.00 EUR',
      '-1.00 EUR',
      '2.00 EUR',
      '-3.00 EUR',
    ]);
    expect(balances[3]!.date).toBe('2027-01-01');
  });

  it.each([
    ['EUR', '1,', '1.00 EUR'],
    ['EUR', '000001,5000', '1.50 EUR'],
    ['EUR', '1,23456', '1.23456 EUR'],
    ['EUR', '0,0000000000001', '0.0000000000001 EUR'],
    ['EUR', '99999999999999,', '99999999999999.00 EUR'],
    ['EUR', '9999999999999,9', '9999999999999.90 EUR'],
    ['EUR', '99999,999999999', '99999.999999999 EUR'],
    ['JPY', '100,', '100 JPY'],
    ['JPY', '100,50', '100.5 JPY'],
    ['KWD', '1,2345', '1.2345 KWD'],
  ])('reads %s %s exactly', (currency, written, expected) => {
    const input = message(`:61:261230C${written}NTRFa`).replaceAll('EUR', currency);
    expect(String(parseMt940(input)[0]!.entries[0]!.amount)).toBe(expected);
  });

  it.each([
    '1',
    ',5',
    '1.00',
    '1.000,00',
    '1,0,0',
    '+1,00',
    '-1,00',
    '1 ,00',
    '1,00 ',
    '1e2,',
    '999999999999999,',
    '1,00000000000000',
  ])('refuses the amount %j', (written) => {
    expect(refusal(message(`:61:261230C${written}NTRFa`))).toMatch(
      /line 5: (invalid amount|invalid statement line)/,
    );
    expect(refusal(replaced('C261230EUR100,00', `C261230EUR${written}`))).toMatch(
      /line 4: invalid amount/,
    );
  });

  it('takes a funds letter only if it is the currency third letter', () => {
    expect(String(line('261230CR1,00NTRFa').amount)).toBe('1.00 EUR');
    expect(String(line('261230RDR1,00NTRFa').amount)).toBe('1.00 EUR');
    expect(refusal(message(':61:261230CD1,00NTRFa'))).toMatch(/funds code/);
  });

  it.each(['S000', 'NTRF', 'FABC'])('takes the type code %s', (code) => {
    expect(line(`261230C1,00${code}ref/1`).reference).toBe('ref/1');
  });

  it('keeps sentinel references, long references and equal rows', () => {
    const row = `:61:261230C1,00NTRFNONREF//${'x'.repeat(100)}`;
    const entries = one(row, row).entries;
    expect(entries).toHaveLength(2);
    expect(entries[0]).toEqual(entries[1]);
    expect(entries[0]).toMatchObject({ reference: 'NONREF', bankReference: 'x'.repeat(100) });
    expect(entries[0]).not.toHaveProperty('booked');
    expect(entries[0]).not.toHaveProperty('statusCode');
    expect(entries[0]).not.toHaveProperty('text');
  });

  it.each([
    ['261230E1,00NTRFa', 'invalid statement line'],
    ['261230EC1,00NTRFa', 'invalid statement line'],
    ['261230CR R1,00NTRFa', 'invalid statement line'],
    ['26123012C1,00NTRFa', 'invalid statement line'],
    ['261230C1,00XTRFa', 'invalid statement line'],
    ['261230C1,00NTRa', 'invalid statement line'],
    ['261230C1,00NTRF', 'missing reference'],
    ['261230C1,00NTRF  ', 'missing reference'],
    ['261230C1,00NTRF//bank', 'missing reference'],
    ['261230C1,00NTRFa//', 'missing reference'],
    ['261230C1,00NTRFa// ', 'missing reference'],
  ])('refuses the statement line %j', (value, reason) => {
    expect(refusal(message(`:61:${value}`))).toMatch(
      new RegExp(`message\\[0\\] line 5: ${reason}`),
    );
  });

  it.each([
    ['261231', '0102', '2027-01-02'],
    ['270102', '1231', '2026-12-31'],
    ['280301', '0229', '2028-02-29'],
    ['991231', '0101', '2100-01-01'],
    ['000101', '1231', '1999-12-31'],
    ['280830', '0229', '2028-02-29'],
    ['270831', '0302', '2027-03-02'],
  ])('infers the entry date of %s %s', (value, entry, expected) => {
    expect(line(`${value}${entry}C1,00NTRFa`).booked).toBe(expected);
  });

  it.each([
    ['270301', '0229'],
    ['280831', '0229'],
    // 1 March 2027 and 1 March 2028 are both 183 days from the value date
    ['270831', '0301'],
    ['261230', '1301'],
    ['261230', '0431'],
    ['261230', '0000'],
  ])('refuses the entry date of %s %s', (value, entry) => {
    expect(refusal(message(`:61:${value}${entry}C1,00NTRFa`))).toMatch(/no single entry date/);
  });

  it.each(['260229', '261301', '260431', '260100', '260001'])('refuses the date %s', (date) => {
    expect(refusal(message(`:61:${date}C1,00NTRFa`))).toMatch(/line 5: invalid date/);
    expect(refusal(replaced('261230EUR', `${date}EUR`))).toMatch(/line 4: invalid date/);
  });

  it('reads leap days and both ends of the century', () => {
    expect(line('280229C1,00NTRFa').valued).toBe('2028-02-29');
    expect(line('000229C1,00NTRFa').valued).toBe('2000-02-29');
    expect(line('991231C1,00NTRFa').valued).toBe('2099-12-31');
  });

  it('keeps narrative text and drops an empty one', () => {
    const narrative = (...lines: string[]) =>
      one(':61:261230C1,00NTRFa', ...lines).entries[0]!.text;
    expect(narrative(':86:', '', ' ')).toBe('\n\n ');
    expect(narrative(':86:a', '', '{b}')).toBe('a\n\n{b}');
    expect(narrative(':86:')).toBeUndefined();
    expect(narrative(':86:', '')).toBeUndefined();
  });

  it('reads a tag-shaped narrative line as a tag', () => {
    expect(one(':61:261230C1,00NTRFa', ':86:see', ':61:261230C2,00NTRFb').entries).toHaveLength(2);
  });

  it.each([
    [[':86:a', ':not a tag'], /line 6: invalid tag/],
    [[':86:a', '-not an end'], /line 6: invalid message terminator/],
    [[':61:261230C1,00NTRFa', 'one', 'two'], /line 7: unexpected continuation/],
    [[':61:261230C1,00NTRFa', ''], /line 6: unexpected continuation/],
    [[':61:261230C1,00NTRFa', ':86:a', ':86:b'], /line 7: expected :62F: or :62M:/],
    [[':86:a'], /line 5: expected :62F: or :62M:/],
  ])('refuses the body %j', (body, expected) => {
    expect(refusal(message(...body))).toMatch(expected);
  });

  it.each([
    [':20:EXAMPLE\n', '', /unexpected content outside a message/],
    [':20:EXAMPLE', ':20: ', /line 1: empty value/],
    [':20:EXAMPLE', ':20:EXAMPLE\n:21:', /line 2: empty value/],
    [':20:EXAMPLE', ':20:EXAMPLE\nmore', /line 2: unexpected continuation/],
    [':25:EXAMPLE-ACCOUNT\n', '', /line 2: expected :25:/],
    [':25:EXAMPLE-ACCOUNT', ':25P:EXAMPLE-ACCOUNT', /line 2: expected :25:/],
    [':25:EXAMPLE-ACCOUNT', ':25:', /line 2: empty value/],
    [':28C:1/1\n', '', /line 3: expected :28C:/],
    [':28C:1/1', ':28:1/1', /line 3: expected :28C:/],
    [':28C:1/1', ':28C:123456', /line 3: invalid statement number/],
    [':28C:1/1', ':28C:1/', /line 3: invalid statement number/],
    [':28C:1/1', ':28C:1/123456', /line 3: invalid statement number/],
    [':60F:C261230EUR100,00\n', '', /line 4: expected :60F: or :60M:/],
    [':60F:', ':60F:R', /line 4: invalid balance/],
    [':62F:C261231EUR100,00\n', '', /line 5: expected :62F: or :62M:/],
    ['C261231EUR', 'C261231USD', /line 5: balance currencies differ/],
    ['C261231EUR', 'C261231ZZZ', /line 5: balance currencies differ/],
    ['C261231EUR', 'C261231eur', /line 5: invalid balance/],
    ['100,00\n-', '100,00\n:64:C261231USD1,\n-', /line 6: balance currencies differ/],
    ['100,00\n-', '100,00\n:34F:EUR0,\n-', /line 6: unknown, duplicate or misplaced tag/],
    ['100,00\n-', '100,00\n:62F:C261231EUR1,\n-', /line 6: unknown, duplicate or misplaced/],
    ['100,00\n-', '100,00\n:86:a\n:65:C261231EUR1,\n-', /line 7: unknown, duplicate or misplaced/],
    ['100,00\n-', '100,00\n:64:C261231EUR1,\n:64:C261231EUR1,\n-', /line 7: unknown, duplicate/],
  ])('refuses %j replaced by %j', (from, to, expected) => {
    expect(refusal(replaced(from, to))).toMatch(expected);
  });

  it('accepts the statement number without a sequence', () => {
    expect(parseMt940(replaced(':28C:1/1', ':28C:12345'))).toHaveLength(1);
  });

  it('refuses values that are not strings and throws RangeError for an unknown currency', () => {
    expect(() => parseMt940(undefined as unknown as string)).toThrow(TypeError);
    expect(() => parseMt940(message().replaceAll('EUR', 'ZZZ'))).toThrow(
      new RangeError('message[0] line 4: unknown currency'),
    );
  });

  it('accepts a byte order mark, CRLF, the wrapper and several messages in order', () => {
    const bare = message(':61:261230C1,00NTRFa', ':86:x', 'y');
    const expected = parseMt940(bare);
    expect(parseMt940(`\ufeff${bare}`)).toEqual(expected);
    expect(parseMt940(bare.replaceAll('\n', '\r\n'))).toEqual(expected);
    expect(parseMt940(bare.slice(0, -1))).toEqual(expected);
    for (const input of [
      wrap(),
      wrap('{5:}'),
      wrap('{5:{CHK:EXAMPLE}{TNG:}}'),
      wrap('', '{1:x}{2:O940x}{4:'),
    ]) {
      expect(parseMt940(input)).toHaveLength(1);
      expect(parseMt940(input.replaceAll('\n', '\r\n'))).toHaveLength(1);
    }
    const second = replaced(':20:EXAMPLE', ':20:SECOND');
    const many = parseMt940(`\n \t\n${second}\n${wrap('{5:{CHK:X}}')}${bare}\n\n`);
    expect(many.map((statement) => statement.id)).toEqual(['SECOND', 'EXAMPLE', 'EXAMPLE']);
  });

  it.each([
    ['', /No MT940 message/],
    ['\ufeff \n\n', /No MT940 message/],
    [`junk\n${message()}`, /line 1: unexpected content/],
    [` ${message()}`, /line 1: unexpected content/],
    [`${message()}junk\n`, /message\[1\] line 7: unexpected content/],
    [`${message()}:20:EXAMPLE\n`, /message\[1\] line 7: missing message terminator/],
    [message().replace('-\n', '- \n'), /invalid message terminator/],
    [message().replace('-\n', '-}\n'), /invalid message terminator/],
    [message().replace('\n', '\r'), /line 1: carriage return/],
    [wrap().replace('-}', '-'), /invalid message terminator/],
    [wrap(' '), /invalid message terminator/],
    [wrap('{5:'), /invalid message terminator/],
    [wrap('{5:}}'), /invalid message terminator/],
    [wrap('{6:}'), /invalid message terminator/],
    [wrap('', '{1:x}{2:I942x}{4:'), /line 1: not an MT940 message/],
    [wrap('', '{1:x}{2:x940}{4:'), /not an MT940 message/],
    [wrap('', '{2:I940}{4:'), /unexpected content/],
    [wrap('', '{1:x}{4:'), /malformed message wrapper/],
    [wrap('', '{1:x{2:I940}{4:'), /malformed message wrapper/],
    [wrap('', '{1:x}{2:I940}{3:{4:'), /malformed message wrapper/],
    [wrap('', '{1:x}{2:I940}{4::20:x'), /malformed message wrapper/],
    [wrap('', '{1:x}{2:I940}'), /malformed message wrapper/],
  ])('refuses the framing %j', (input, expected) => {
    expect(refusal(input)).toMatch(expected);
  });

  it.each([
    ['bare', message(':61:2612301231C1,00NTRFa//b', 'more', ':86:x', 'y'), 1],
    ['wrapped', wrap('{5:{CHK:X}}'), 1],
    ['CRLF', wrap().replaceAll('\n', '\r\n'), 2],
  ])('refuses every truncation of a %s message', (_name, input, ending) => {
    const complete = input.slice(0, -ending);
    expect(parseMt940(complete)).toHaveLength(1);
    // the end of the wrapper's body is already a whole message, before its optional trailer
    const body = complete.lastIndexOf('-}') + 2;
    for (let length = 0; length < complete.length; length += 1) {
      const prefix = complete.slice(0, length);
      if (complete.includes('{5:') && length === body) {
        expect(parseMt940(prefix)).toHaveLength(1);
      } else {
        expect(() => parseMt940(prefix), `prefix of ${length}`).toThrow(SyntaxError);
      }
    }
  });

  it('returns nothing when a later message has a fault', () => {
    expect(refusal(message() + replaced(':28C:1/1', ':28C:x'))).toMatch(/message\[1\] line 9:/);
    expect(() => parseMt940(message() + message().replaceAll('EUR', 'ZZZ'))).toThrow(RangeError);
  });

  it('keeps file content out of errors', () => {
    const secret = 'SECRET'.repeat(1000);
    for (const input of [
      secret,
      message(`:61:${secret}`),
      message(`:${secret}`),
      replaced(':28C:1/1', `:28C:${secret}`),
      replaced('100,00', secret),
    ]) {
      expect(() => parseMt940(input)).toThrow(SyntaxError);
      try {
        parseMt940(input);
      } catch (error) {
        expect((error as Error).message).not.toContain('SECRET');
        expect((error as Error).message.length).toBeLessThan(100);
      }
    }
  });

  it('reads many messages, many entries and a large narrative', () => {
    expect(parseMt940(message().repeat(2000))).toHaveLength(2000);
    expect(one(...Array<string>(20_000).fill(':61:261230C1,00NTRFa')).entries).toHaveLength(20_000);
    const lines = Array<string>(200_000).fill('narrative').join('\n');
    const narrative = one(':61:261230C1,00NTRFa', `:86:narrative\n${lines}`).entries[0]!.text!;
    expect(narrative).toHaveLength(200_001 * 10 - 1);
  }, 30_000);
});
