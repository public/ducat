// OFX statements: a bounded profile of bank and card responses, not OFX validation.
import { currencyExponent } from './currency.js';
import { money, negate, type Money } from './money.js';
import { readOfxSgml, space, trim } from './statement-sgml.js';
import { readStatementXml } from './statement-xml.js';
import type { Statement, StatementBalance, StatementEntry } from './statements.js';

/** What both dialects' readers give; only XML has namespaces and attributes. */
interface Element {
  readonly name: string;
  readonly ns?: string;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly children: readonly Element[];
  readonly text: string;
}

// Refused wherever they appear: pending rows, corrections and amounts in another currency.
const REFUSED = new Set([
  'BANKTRANLISTP',
  'STMTTRNP',
  'CORRECTFITID',
  'CORRECTACTION',
  'CURRENCY',
  'ORIGCURRENCY',
]);
// Each of these carries statement data, so one that was not read is refused, never skipped.
const PLACED = new Set([
  'STATUS',
  'CURDEF',
  'STMTTRNRS',
  'CCSTMTTRNRS',
  'STMTRS',
  'CCSTMTRS',
  'BANKACCTFROM',
  'CCACCTFROM',
  'BANKTRANLIST',
  'STMTTRN',
  'TRNAMT',
  'LEDGERBAL',
  'AVAILBAL',
  'BALAMT',
]);

// Messages name a position, a known element and a fixed reason, never anything read from the file.
function bad(where: string, reason: string): never {
  throw new SyntaxError(`${where}: ${reason}`);
}

/** Check the `<?OFX …?>` instructions before the root of a well-formed XML document. */
function checkProlog(input: string): void {
  const source = input.replace(/\r\n?/g, '\n');
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  let seen = false;
  for (;;) {
    while (space(source[pos])) {
      pos += 1;
    }
    if (source.startsWith('<!--', pos)) {
      pos = source.indexOf('-->', pos + 4) + 3;
      continue;
    }
    if (!source.startsWith('<?', pos)) {
      return;
    }
    const end = source.indexOf('?>', pos + 2);
    if (source.startsWith('<?OFX', pos) && (end === pos + 5 || space(source[pos + 5]))) {
      if (seen) {
        bad('OFX instruction', 'repeated');
      }
      seen = true;
      const body = source.slice(pos + 5, end);
      const attribute = /[ \t\n]+([A-Z]+)[ \t\n]*=[ \t\n]*(?:"([^"]*)"|'([^']*)')/y;
      const values = new Map<string, string>();
      let read = 0;
      for (let match = attribute.exec(body); match; match = attribute.exec(body)) {
        if (values.has(match[1]!)) {
          bad('OFX instruction', 'repeated attribute');
        }
        values.set(match[1]!, match[2] ?? match[3]!);
        read = attribute.lastIndex;
      }
      if (trim(body.slice(read))) {
        bad('OFX instruction', 'malformed attributes');
      }
      if (values.get('OFXHEADER') !== '200' || !/^2\d\d$/.test(values.get('VERSION') ?? '')) {
        bad('OFX instruction', 'unsupported OFXHEADER or VERSION');
      }
      for (const key of ['SECURITY', 'COMPRESSION']) {
        if ((values.get(key) ?? 'NONE') !== 'NONE') {
          bad('OFX instruction', `unsupported ${key}`);
        }
      }
    }
    pos = end + 2;
  }
}

function readDocument(text: string): Element {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (source.startsWith('OFXHEADER:')) {
    return readOfxSgml(source);
  }
  // The XML reader takes the byte order mark itself.
  const root = readStatementXml(text);
  checkProlog(text);
  return root;
}

/** Elements that have been read, to find any that were not. */
type Read = Set<Element>;

/** The children of an aggregate, which holds no text of its own. */
function children(node: Element, where: string): readonly Element[] {
  if (trim(node.text)) {
    bad(where, 'unexpected text between elements');
  }
  return node.children;
}

function optional(read: Read, node: Element, name: string, where: string): Element | undefined {
  let found: Element | undefined;
  for (const child of children(node, where)) {
    if (child.name === name) {
      if (found) {
        bad(where, `expected one ${name}`);
      }
      found = child;
    }
  }
  if (found) {
    read.add(found);
  }
  return found;
}

function one(read: Read, node: Element, name: string, where: string): Element {
  return optional(read, node, name, where) ?? bad(where, `expected one ${name}`);
}

function scalar(node: Element, where: string): string {
  if (node.children.length) {
    bad(where, `unexpected element in ${node.name}`);
  }
  return trim(node.text);
}

/** A required, nonblank value. */
function field(read: Read, node: Element, name: string, where: string): string {
  return scalar(one(read, node, name, where), where) || bad(where, `empty ${name}`);
}

function checkStatus(read: Read, parent: Element, where: string): void {
  const status = one(read, parent, 'STATUS', where);
  if (field(read, status, 'CODE', where) !== '0') {
    bad(where, 'unsuccessful status');
  }
  const severity = optional(read, status, 'SEVERITY', where);
  if (severity && !['INFO', 'WARN'].includes(scalar(severity, where))) {
    bad(where, 'unsupported SEVERITY');
  }
}

/** A written wall date; a time and zone are checked and dropped, and nothing is shifted. */
function date(read: Read, node: Element, name: string, where: string): string {
  const match =
    /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})(?:\.\d{1,3})?)?(?:\[[+-]?(\d+(?:\.\d{1,2})?)(?::[A-Za-z0-9_+-]+)?\])?$/.exec(
      field(read, node, name, where),
    );
  if (!match) {
    bad(where, `invalid ${name}`);
  }
  const [, year, month, day, hour = '0', minute = '0', second = '0', offset = '0'] = match;
  const yearValue = Number(year);
  const monthValue = Number(month);
  const dayValue = Number(day);
  const leap = yearValue % 4 === 0 && (yearValue % 100 !== 0 || yearValue % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    yearValue === 0 ||
    monthValue < 1 ||
    monthValue > 12 ||
    dayValue < 1 ||
    dayValue > lengths[monthValue - 1]! ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59 ||
    Number(offset) > 14
  ) {
    bad(where, `invalid ${name}`);
  }
  return `${year}-${month}-${day}`;
}

/** The signed value as written, within the limits of the camt.053 reader. */
function amount(read: Read, node: Element, name: string, currency: string, where: string): Money {
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(field(read, node, name, where));
  if (!match) {
    bad(where, `invalid ${name}`);
  }
  const [, sign, whole, fraction = ''] = match;
  let start = 0;
  while (start < whole!.length && whole![start] === '0') {
    start += 1;
  }
  let end = fraction.length;
  while (end > 0 && fraction[end - 1] === '0') {
    end -= 1;
  }
  let first = 0;
  while (first < end && fraction[first] === '0') {
    first += 1;
  }
  const significant = start < whole!.length ? whole!.length - start + end : end - first;
  if (end > 5 || significant > 18) {
    bad(where, `${name} exceeds decimal limits`);
  }
  const digits = `${whole!.slice(start) || '0'}${end ? `.${fraction.slice(0, end)}` : ''}`;
  const result = money(digits, currency, { scale: Math.max(currencyExponent(currency), end) });
  return Object.freeze(sign === '-' ? negate(result) : result);
}

function entry(read: Read, row: Element, currency: string, where: string): StatementEntry {
  const type = field(read, row, 'TRNTYPE', where);
  if (!/^[A-Z]+$/.test(type) || type === 'HOLD') {
    bad(where, 'unsupported TRNTYPE');
  }
  const booked = date(read, row, 'DTPOSTED', where);
  const value = amount(read, row, 'TRNAMT', currency, where);
  const reference = field(read, row, 'FITID', where);
  const nameNode = optional(read, row, 'NAME', where);
  const payee = optional(read, row, 'PAYEE', where);
  if (nameNode && payee) {
    bad(where, 'both NAME and PAYEE');
  }
  const memo = optional(read, row, 'MEMO', where);
  const text = [
    payee ? field(read, payee, 'NAME', where) : nameNode && scalar(nameNode, where),
    memo && scalar(memo, where),
  ]
    .filter(Boolean)
    .join('\n');
  return Object.freeze({
    amount: value,
    booked,
    status: 'booked',
    reversal: false,
    reference,
    ...(text && { text }),
    details: Object.freeze([]),
  });
}

function statement(read: Read, response: Element, card: boolean, where: string): Statement {
  read.add(response);
  const id = field(read, response, 'TRNUID', where);
  checkStatus(read, response, where);
  const body = one(read, response, card ? 'CCSTMTRS' : 'STMTRS', where);
  const currency = field(read, body, 'CURDEF', where);
  if (!/^[A-Z]{3}$/.test(currency)) {
    bad(where, 'invalid CURDEF');
  }
  try {
    currencyExponent(currency);
  } catch {
    throw new RangeError(`${where}: unknown CURDEF`);
  }
  const from = one(read, body, card ? 'CCACCTFROM' : 'BANKACCTFROM', where);
  const other = field(read, from, 'ACCTID', where);

  const list = one(read, body, 'BANKTRANLIST', where);
  date(read, list, 'DTSTART', where);
  date(read, list, 'DTEND', where);
  const entries: StatementEntry[] = [];
  for (const row of list.children) {
    if (row.name === 'STMTTRN') {
      read.add(row);
      entries.push(entry(read, row, currency, `${where} entry[${entries.length}]`));
    }
  }

  const balances: StatementBalance[] = [];
  const seen = new Set<string>();
  for (const node of body.children) {
    const kind = node.name;
    if (kind === 'LEDGERBAL' || kind === 'AVAILBAL') {
      const at = `${where} ${kind}`;
      if (seen.has(kind)) {
        bad(where, `expected one ${kind}`);
      }
      seen.add(kind);
      read.add(node);
      balances.push(
        Object.freeze({
          proprietary: kind,
          amount: amount(read, node, 'BALAMT', currency, at),
          date: date(read, node, 'DTASOF', at),
        }),
      );
    }
  }

  return Object.freeze({
    id,
    account: Object.freeze({ other, currency }),
    balances: Object.freeze(balances),
    entries: Object.freeze(entries),
  });
}

/** Refuse namespaces, unsupported data and anything with statement data that was not read. */
function checkRest(read: Read, root: Element): void {
  const pending = [root];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (
      node.ns ||
      Object.keys(node.attrs ?? {}).some((key) => key === 'xmlns' || key.includes(':'))
    ) {
      bad('OFX', 'namespaces are not supported');
    }
    if (REFUSED.has(node.name)) {
      bad('OFX', `unsupported ${node.name}`);
    }
    if (PLACED.has(node.name) && !read.has(node)) {
      bad('OFX', `${node.name} outside its place`);
    }
    if (node.children.length) {
      for (const child of children(node, 'OFX')) {
        pending.push(child);
      }
    }
  }
}

/**
 * Read every bank and card statement response of one decoded OFX 1.x SGML or 2.x XML document, in
 * file order. Signed amounts are returned as written and entries are reported as booked.
 */
export function parseOfx(text: string): readonly Statement[] {
  if (typeof text !== 'string') {
    throw new TypeError('Statement text must be a string');
  }
  const root = readDocument(text);
  if (root.name !== 'OFX') {
    bad('OFX', 'root is not OFX');
  }
  const read: Read = new Set();
  const statements: Statement[] = [];
  const seen = new Set<string>();
  for (const set of children(root, 'OFX')) {
    const name = set.name;
    if (seen.has(name)) {
      bad('OFX', 'repeated message set');
    }
    seen.add(name);
    if (name === 'SIGNONMSGSRSV1') {
      const responses = children(set, 'sign-on');
      if (responses.length !== 1) {
        bad('sign-on', 'expected one SONRS');
      }
      checkStatus(read, one(read, set, 'SONRS', 'sign-on'), 'sign-on');
      continue;
    }
    if (name !== 'BANKMSGSRSV1' && name !== 'CREDITCARDMSGSRSV1') {
      bad('OFX', 'unsupported message set');
    }
    const card = name === 'CREDITCARDMSGSRSV1';
    const wrapper = card ? 'CCSTMTTRNRS' : 'STMTTRNRS';
    for (const response of children(set, 'OFX')) {
      const where = `statement[${statements.length}]`;
      if (response.name !== wrapper) {
        bad(where, `expected ${wrapper}`);
      }
      statements.push(statement(read, response, card, where));
    }
  }
  if (!seen.has('SIGNONMSGSRSV1')) {
    bad('OFX', 'expected one SIGNONMSGSRSV1');
  }
  if (!statements.length) {
    bad('OFX', 'no statement response');
  }
  checkRest(read, root);
  return Object.freeze(statements);
}
