// MT940 statements: a bounded profile of the text format, not SWIFT FIN validation.
import { currencyExponent } from './currency.js';
import { money, negate, type Money } from './money.js';
import type { Statement, StatementBalance, StatementEntry } from './statements.js';

/** A tag with its physical lines; `line` is the file's number of the first one. */
interface Field {
  readonly tag: string;
  readonly line: number;
  readonly lines: string[];
}

// Messages name a position and a fixed reason, never anything read from the file.
function bad(message: number, line: number, reason: string): never {
  throw new SyntaxError(`message[${message}] line ${line}: ${reason}`);
}

function isBlank(value: string): boolean {
  return /^[ \t]*$/.test(value);
}

/** LF or CRLF lines without an initial byte order mark or the final line ending. */
function physicalLines(text: string): string[] {
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
  const last = lines.length - 1;
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!;
    if (index < last && line.endsWith('\r')) {
      line = line.slice(0, -1);
      lines[index] = line;
    }
    if (line.includes('\r')) {
      throw new SyntaxError(`line ${index + 1}: carriage return without line feed`);
    }
  }
  if (lines[last] === '') {
    lines.pop();
  }
  return lines;
}

/** The offset after the balanced `{id:...}` block at `start`, or -1 if there is none. */
function blockEnd(line: string, start: number, id: string): number {
  if (!line.startsWith(`{${id}:`, start)) {
    return -1;
  }
  let depth = 0;
  for (let index = start; index < line.length; index += 1) {
    if (line[index] === '{') {
      depth += 1;
    } else if (line[index] === '}') {
      depth -= 1;
      if (depth === 0) {
        return index + 1;
      }
    }
  }
  return -1;
}

function checkHeader(header: string, message: number, line: number): void {
  const basicEnd = blockEnd(header, 0, '1');
  let end = basicEnd < 0 ? -1 : blockEnd(header, basicEnd, '2');
  if (end < 0) {
    bad(message, line, 'malformed message wrapper');
  }
  if (!header.startsWith('I940', basicEnd + 3) && !header.startsWith('O940', basicEnd + 3)) {
    bad(message, line, 'not an MT940 message');
  }
  if (header.startsWith('{3:', end)) {
    end = blockEnd(header, end, '3');
  }
  if (end < 0 || header.slice(end) !== '{4:') {
    bad(message, line, 'malformed message wrapper');
  }
}

function checkTerminator(value: string, wrapped: boolean, message: number, line: number): void {
  if (!wrapped) {
    if (value !== '-') {
      bad(message, line, 'invalid message terminator');
    }
    return;
  }
  const badTrailer = value !== '-}' && blockEnd(value, 2, '5') !== value.length;
  if (!value.startsWith('-}') || badTrailer) {
    bad(message, line, 'invalid message terminator');
  }
}

/** A calendar day as a UTC timestamp, or undefined if the month has no such day. */
function calendarDay(year: number, month: number, day: number): number | undefined {
  const time = Date.UTC(year, month - 1, day);
  const found = new Date(time);
  return found.getUTCMonth() === month - 1 && found.getUTCDate() === day ? time : undefined;
}

function isoDate(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}

/** YYMMDD, always in 2000 to 2099. */
function fullDate(digits: string, message: number, line: number): number {
  const time = calendarDay(
    2000 + Number(digits.slice(0, 2)),
    Number(digits.slice(2, 4)),
    Number(digits.slice(4, 6)),
  );
  if (time === undefined) {
    bad(message, line, 'invalid date');
  }
  return time;
}

/** MMDD has no year: take the only closest valid date within 183 days of the value date. */
function entryDate(digits: string, valued: number, message: number, line: number): number {
  const year = new Date(valued).getUTCFullYear();
  const month = Number(digits.slice(0, 2));
  const day = Number(digits.slice(2, 4));
  const limit = 183 * 86_400_000;
  let closest: number | undefined;
  let distance = Infinity;
  let tied = false;
  for (let candidateYear = year - 1; candidateYear <= year + 1; candidateYear += 1) {
    const candidate = calendarDay(candidateYear, month, day);
    if (candidate === undefined) {
      continue;
    }
    const gap = Math.abs(candidate - valued);
    if (gap < distance) {
      closest = candidate;
      distance = gap;
      tied = false;
    } else if (gap === distance) {
      tied = true;
    }
  }
  if (closest === undefined || distance > limit || tied) {
    bad(message, line, 'no single entry date within 183 days of the value date');
  }
  return closest;
}

/** `sign` is -1 for a debit on the account's side, 1 for a credit. */
function amount(
  value: string,
  currency: string,
  sign: number,
  message: number,
  line: number,
): Money {
  if (value.length > 15 || !/^\d+,\d*$/.test(value)) {
    bad(message, line, 'invalid amount');
  }
  const comma = value.indexOf(',');
  let end = value.length;
  while (end > comma + 1 && value[end - 1] === '0') {
    end -= 1;
  }
  const fraction = value.slice(comma + 1, end);
  const result = money(`${value.slice(0, comma)}.${fraction || '0'}`, currency, {
    scale: Math.max(currencyExponent(currency), fraction.length),
  });
  return Object.freeze(sign < 0 ? negate(result) : result);
}

/** Read a balance; `expected` is the currency of the message's opening balance. */
function balance(
  field: Field,
  message: number,
  expected?: string,
): { amount: Money; date: string; currency: string } {
  const match = /^([CD])(\d{6})([A-Z]{3})(.*)$/s.exec(field.lines[0]!);
  if (!match) {
    bad(message, field.line, 'invalid balance');
  }
  const currency = match[3]!;
  if (expected !== undefined && currency !== expected) {
    bad(message, field.line, 'balance currencies differ');
  }
  const date = isoDate(fullDate(match[2]!, message, field.line));
  if (expected === undefined) {
    try {
      currencyExponent(currency);
    } catch {
      throw new RangeError(`message[${message}] line ${field.line}: unknown currency`);
    }
  }
  const sign = match[1] === 'D' ? -1 : 1;
  return { amount: amount(match[4]!, currency, sign, message, field.line), date, currency };
}

function entry(
  field: Field,
  narrative: Field | undefined,
  currency: string,
  message: number,
): StatementEntry {
  const match = /^(\d{6})(\d{4})?(RC|RD|C|D)([A-Z])?(\d[^A-Z]*)([SNF][A-Z0-9]{3})(.*)$/s.exec(
    field.lines[0]!,
  );
  if (!match) {
    bad(message, field.line, 'invalid statement line');
  }
  const [, valueDigits, entryDigits, mark, funds, digits, , references] = match;
  if (funds !== undefined && funds !== currency[2]) {
    bad(message, field.line, 'funds code does not match the currency');
  }
  const separator = references!.indexOf('//');
  const reference = separator < 0 ? references! : references!.slice(0, separator);
  const bankReference = separator < 0 ? undefined : references!.slice(separator + 2);
  if (isBlank(reference) || (bankReference !== undefined && isBlank(bankReference))) {
    bad(message, field.line, 'missing reference');
  }
  const valued = fullDate(valueDigits!, message, field.line);
  // A reversal undoes the other side: RD puts money back and RC takes it away.
  const sign = mark === 'C' || mark === 'RD' ? 1 : -1;
  const value = amount(digits!, currency, sign, message, field.line);
  const booked =
    entryDigits === undefined
      ? undefined
      : isoDate(entryDate(entryDigits, valued, message, field.line));
  const text = narrative?.lines.some((part) => part !== '')
    ? narrative.lines.join('\n')
    : undefined;
  return Object.freeze({
    amount: value,
    ...(booked !== undefined && { booked }),
    valued: isoDate(valued),
    status: 'booked',
    reversal: mark!.length === 2,
    reference,
    ...(bankReference !== undefined && { bankReference }),
    ...(text !== undefined && { text }),
    details: Object.freeze([]),
  });
}

/** Check the tags' order and read one finished message. */
function statement(fields: readonly Field[], message: number, end: number): Statement {
  let next = 0;
  const take = (...tags: string[]): Field | undefined => {
    const field = fields[next];
    if (!field || !tags.includes(field.tag)) {
      return undefined;
    }
    next += 1;
    return field;
  };
  const need = (...tags: string[]): Field =>
    take(...tags) ?? bad(message, fields[next]?.line ?? end, `expected :${tags.join(': or :')}:`);
  const present = (field: Field): string => {
    const value = field.lines[0]!;
    if (isBlank(value)) {
      bad(message, field.line, 'empty value');
    }
    return value;
  };

  const id = present(need('20'));
  const related = take('21');
  if (related) {
    present(related);
  }
  const other = present(need('25'));
  const sequence = need('28C');
  if (!/^\d{1,5}(\/\d{1,5})?$/.test(sequence.lines[0]!)) {
    bad(message, sequence.line, 'invalid statement number');
  }

  const balances: StatementBalance[] = [];
  const opening = need('60F', '60M');
  const { currency, ...first } = balance(opening, message);
  const bookedBalance = (
    field: Field,
    code: 'OPBD' | 'CLBD',
    read: typeof first,
  ): StatementBalance =>
    Object.freeze({
      code,
      ...(field.tag.endsWith('M') && { subtype: 'INTM' }),
      amount: read.amount,
      date: read.date,
    });
  balances.push(bookedBalance(opening, 'OPBD', first));

  const entries: StatementEntry[] = [];
  for (let row = take('61'); row; row = take('61')) {
    entries.push(entry(row, take('86'), currency, message));
  }

  const closing = need('62F', '62M');
  balances.push(bookedBalance(closing, 'CLBD', balance(closing, message, currency)));
  const available = (field: Field): StatementBalance => {
    const read = balance(field, message, currency);
    return Object.freeze({ proprietary: field.tag, amount: read.amount, date: read.date });
  };
  const closingAvailable = take('64');
  if (closingAvailable) {
    balances.push(available(closingAvailable));
  }
  for (let forward = take('65'); forward; forward = take('65')) {
    balances.push(available(forward));
  }
  take('86');
  const extra = fields[next];
  if (extra) {
    bad(message, extra.line, 'unknown, duplicate or misplaced tag');
  }

  return Object.freeze({
    id,
    account: Object.freeze({ other }),
    balances: Object.freeze(balances),
    entries: Object.freeze(entries),
  });
}

/** Add a line that has no tag to the narrative, or as the one supplementary line of `:61:`. */
function continueField(
  field: Field | undefined,
  value: string,
  message: number,
  line: number,
): void {
  const supplementary = field?.tag === '61' && field.lines.length === 1 && !isBlank(value);
  if (!field || (field.tag !== '86' && !supplementary)) {
    bad(message, line, 'unexpected continuation line');
  }
  field.lines.push(value);
}

/**
 * Read every message of decoded MT940 text, one statement per message, in file order. Entries are
 * reported as booked and no balance arithmetic is checked.
 */
export function parseMt940(text: string): readonly Statement[] {
  if (typeof text !== 'string') {
    throw new TypeError('Statement text must be a string');
  }
  const lines = physicalLines(text);
  const statements: Statement[] = [];
  let index = 0;

  while (index < lines.length) {
    const start = lines[index]!;
    if (isBlank(start)) {
      index += 1;
      continue;
    }
    const message = statements.length;
    const wrapped = start.startsWith('{1:');
    if (wrapped) {
      checkHeader(start, message, index + 1);
      index += 1;
    } else if (!start.startsWith(':20:')) {
      bad(message, index + 1, 'unexpected content outside a message');
    }

    const fields: Field[] = [];
    for (; index < lines.length && !lines[index]!.startsWith('-'); index += 1) {
      const value = lines[index]!;
      if (!value.startsWith(':')) {
        continueField(fields.at(-1), value, message, index + 1);
        continue;
      }
      const tag = /^:(\d{2}[A-Z]?):/.exec(value);
      if (!tag) {
        bad(message, index + 1, 'invalid tag');
      }
      fields.push({ tag: tag[1]!, line: index + 1, lines: [value.slice(tag[0].length)] });
    }
    if (index === lines.length) {
      bad(message, index, 'missing message terminator');
    }
    checkTerminator(lines[index]!, wrapped, message, index + 1);
    index += 1;
    statements.push(statement(fields, message, index));
  }

  if (!statements.length) {
    throw new SyntaxError('No MT940 message');
  }
  return Object.freeze(statements);
}
