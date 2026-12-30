// camt.053 statements: the XML reader is private and never builds ledger transactions.
import { currencyExponent } from './currency.js';
import { money, negate, type Money } from './money.js';
import { readStatementXml, type XmlElement } from './statement-xml.js';

/** A balance as stated on a bank statement. */
export interface StatementBalance {
  readonly code?: string;
  readonly proprietary?: string;
  readonly subtype?: string;
  readonly amount: Money;
  readonly date: string;
}
/** One transaction detail of a statement entry, not another entry to post. */
export interface StatementDetail {
  readonly amount?: Money;
  readonly endToEndId?: string;
  readonly transactionId?: string;
  readonly text?: string;
}
/** One entry of a bank statement. */
export interface StatementEntry {
  readonly amount: Money;
  readonly booked?: string;
  readonly valued?: string;
  readonly status: 'booked' | 'pending' | 'other';
  readonly statusCode?: string;
  readonly reversal: boolean;
  readonly reference?: string;
  readonly bankReference?: string;
  readonly text?: string;
  readonly details: readonly StatementDetail[];
}
/** A statement and its account, balances and entries. */
export interface Statement {
  readonly id: string;
  readonly account: { readonly iban?: string; readonly other?: string; readonly currency?: string };
  readonly balances: readonly StatementBalance[];
  readonly entries: readonly StatementEntry[];
}

function bad(where: string, reason: string): never {
  throw new SyntaxError(`${where}: ${reason}`);
}
function xmlSpace(char: string): boolean {
  return char === ' ' || char === '\t' || char === '\n' || char === '\r';
}
function xmlTrim(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && xmlSpace(value[start]!)) {
    start += 1;
  }
  while (end > start && xmlSpace(value[end - 1]!)) {
    end -= 1;
  }
  return value.slice(start, end);
}
function children(node: XmlElement, name: string, where = 'Document'): XmlElement[] {
  if (node.text && xmlTrim(node.text)) {
    bad(where, 'unexpected text between elements');
  }
  return node.children.filter((child) => child.ns === node.ns && child.name === name);
}
function one(
  node: XmlElement | undefined,
  name: string,
  where: string,
  required = false,
): XmlElement | undefined {
  let found: XmlElement | undefined;
  if (node) {
    if (node.text && xmlTrim(node.text)) {
      bad(where, 'unexpected text between elements');
    }
    for (const child of node.children) {
      if (child.ns === node.ns && child.name === name) {
        if (found) {
          bad(where, `expected one ${name}`);
        }
        found = child;
      }
    }
  }
  if (required && !found) {
    bad(where, `expected one ${name}`);
  }
  return found;
}
function content(
  node: XmlElement | undefined,
  where: string,
  required = false,
): string | undefined {
  if (node?.children.length) {
    bad(where, 'unexpected element in text');
  }
  const value = node?.text;
  if ((!value || !xmlTrim(value)) && required) {
    bad(where, 'empty or missing value');
  }
  return value && xmlTrim(value) ? value : undefined;
}
function field(
  node: XmlElement | undefined,
  key: string,
  where: string,
  required = false,
): string | undefined {
  return content(one(node, key, where, required), where, required);
}
function pick(
  node: XmlElement | undefined,
  where: string,
  required = false,
): { value: string | undefined; proprietary: boolean } {
  const codeNode = one(node, 'Cd', where);
  const proprietaryNode = one(node, 'Prtry', where);
  const rawCode = content(codeNode, where);
  const rawProprietary = content(proprietaryNode, where);
  const code = rawCode === undefined ? undefined : xmlTrim(rawCode);
  const proprietary = rawProprietary === undefined ? undefined : xmlTrim(rawProprietary);
  const count = Number(!!codeNode) + Number(!!proprietaryNode);
  if (count > 1 || (required && (count !== 1 || !(code || proprietary)))) {
    bad(where, 'expected a code or proprietary value');
  }
  return { value: code ?? proprietary, proprietary: proprietary !== undefined };
}
function indicator(node: XmlElement | undefined, where: string): string {
  const value = xmlTrim(content(node, where, true)!);
  if (value !== 'CRDT' && value !== 'DBIT') {
    bad(where, 'invalid credit/debit indicator');
  }
  return value;
}
function amount(node: XmlElement | undefined, sign: string, where: string): Money {
  const value = xmlTrim(content(node, where, true)!);
  const ccy = node?.attrs['Ccy'] ?? '';
  if (!/^[A-Z]{3}$/.test(ccy)) {
    bad(where, 'invalid currency code');
  }
  let exponent: number;
  try {
    exponent = currencyExponent(ccy);
  } catch {
    throw new RangeError(`${where}: unknown currency ${ccy}`);
  }
  const start = value[0] === '+' ? 1 : 0;
  let dot = -1;
  let digits = 0;
  for (let index = start; index < value.length; index += 1) {
    const char = value.charCodeAt(index);
    if (char >= 48 && char <= 57) {
      digits += 1;
    } else if (char === 46 && dot < 0) {
      dot = index;
    } else {
      bad(where, 'invalid amount');
    }
  }
  if (!digits) {
    bad(where, 'invalid amount');
  }
  const wholeEnd = dot < 0 ? value.length : dot;
  let wholeStart = start;
  while (wholeStart < wholeEnd && value[wholeStart] === '0') {
    wholeStart += 1;
  }
  let fractionEnd = value.length;
  if (dot >= 0) {
    while (fractionEnd > dot + 1 && value[fractionEnd - 1] === '0') {
      fractionEnd -= 1;
    }
  }
  const decimals = dot < 0 ? 0 : fractionEnd - dot - 1;
  let firstFraction = dot < 0 ? fractionEnd : dot + 1;
  while (firstFraction < fractionEnd && value[firstFraction] === '0') {
    firstFraction += 1;
  }
  const significant =
    wholeStart < wholeEnd ? wholeEnd - wholeStart + decimals : fractionEnd - firstFraction;
  if (decimals > 5 || significant > 18) {
    bad(where, 'amount exceeds decimal limits');
  }
  const whole = value.slice(wholeStart, wholeEnd) || '0';
  const fraction = decimals ? `.${value.slice(dot + 1, fractionEnd)}` : '';
  const result = money(`${whole}${fraction}`, ccy, { scale: Math.max(exponent, decimals) });
  return Object.freeze(sign === 'DBIT' ? negate(result) : result);
}
function date(node: XmlElement | undefined, where: string, required = false): string | undefined {
  if (!node) {
    if (required) {
      bad(where, 'missing date');
    }
    return undefined;
  }
  const day = field(node, 'Dt', where);
  const time = field(node, 'DtTm', where);
  const count = (one(node, 'Dt', where) ? 1 : 0) + (one(node, 'DtTm', where) ? 1 : 0);
  if (count !== 1 || !(day || time)) {
    bad(where, 'invalid date');
  }
  const value = xmlTrim(day ?? time!);
  const match = /^(\d{4})-(\d{2})-(\d{2})(.*)$/.exec(value);
  if (!match) {
    bad(where, 'invalid date');
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const dateOfMonth = Number(match[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    dateOfMonth < 1 ||
    dateOfMonth > lengths[month - 1]!
  ) {
    bad(where, 'invalid date');
  }
  const suffix = match[4]!;
  const zone = '(?:Z|[+-](?:0[0-9]|1[0-4]):[0-5][0-9])?';
  const pattern = day
    ? new RegExp(`^${zone}$`)
    : new RegExp(`^T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\\.[0-9]+)?${zone}$`);
  if (!pattern.test(suffix) || /[+-]14:(?!00)/.test(suffix)) {
    bad(where, 'invalid date');
  }
  return value.slice(0, 10);
}
function detail(node: XmlElement, inherited: string, where: string): StatementDetail {
  const own = one(node, 'Amt', where);
  const fallback = one(one(one(node, 'AmtDtls', where), 'TxAmt', where), 'Amt', where);
  const signNode = one(node, 'CdtDbtInd', where);
  const sign = signNode ? indicator(signNode, where) : inherited;
  const refs = one(node, 'Refs', where);
  const endToEndId = field(refs, 'EndToEndId', where);
  const transactionId = field(refs, 'TxId', where);
  const remittance = one(node, 'RmtInf', where);
  const texts = remittance
    ? children(remittance, 'Ustrd', where)
        .map((item) => content(item, where))
        .filter((value): value is string => value !== undefined)
    : [];
  const extra = field(node, 'AddtlTxInf', where);
  if (extra) {
    texts.push(extra);
  }
  return Object.freeze({
    ...(own || fallback ? { amount: amount(own ?? fallback, sign, `${where} amount`) } : {}),
    ...(endToEndId && { endToEndId }),
    ...(transactionId && { transactionId }),
    ...(texts.length && { text: texts.join('\n') }),
  });
}
function entry(node: XmlElement, where: string): StatementEntry {
  const sign = indicator(one(node, 'CdtDbtInd', where, true), where);
  const value = amount(one(node, 'Amt', where, true), sign, `${where} amount`);
  const statusNode = one(node, 'Sts', where, true)!;
  let statusCode: string;
  let proprietary = false;
  if (
    statusNode.children.some(
      (child) => child.ns === statusNode.ns && (child.name === 'Cd' || child.name === 'Prtry'),
    )
  ) {
    const choice = pick(statusNode, `${where} status`, true);
    statusCode = choice.value!;
    proprietary = choice.proprietary;
  } else {
    statusCode = xmlTrim(content(statusNode, `${where} status`, true)!);
  }
  let status: StatementEntry['status'] = 'other';
  if (!proprietary && statusCode === 'BOOK') {
    status = 'booked';
  } else if (!proprietary && statusCode === 'PDNG') {
    status = 'pending';
  }
  const rawReversal = field(node, 'RvslInd', where);
  const reversalText = rawReversal === undefined ? undefined : xmlTrim(rawReversal);
  if (reversalText && !['true', 'false', '1', '0'].includes(reversalText)) {
    bad(where, 'invalid reversal');
  }
  const booked = date(one(node, 'BookgDt', where), `${where} booked`);
  const valued = date(one(node, 'ValDt', where), `${where} valued`);
  const reference = field(node, 'NtryRef', where);
  const bankReference = field(node, 'AcctSvcrRef', where);
  const text = field(node, 'AddtlNtryInf', where);
  const details: StatementDetail[] = [];
  for (const group of children(node, 'NtryDtls', where)) {
    for (const item of children(group, 'TxDtls', where)) {
      details.push(detail(item, sign, `${where} detail[${details.length}]`));
    }
  }
  return Object.freeze({
    amount: value,
    ...(booked && { booked }),
    ...(valued && { valued }),
    status,
    statusCode,
    reversal: reversalText === 'true' || reversalText === '1',
    ...(reference && { reference }),
    ...(bankReference && { bankReference }),
    ...(text && { text }),
    details: Object.freeze(details),
  });
}
function balance(node: XmlElement, where: string): StatementBalance {
  const type = one(node, 'Tp', where, true);
  const choice = pick(one(type, 'CdOrPrtry', where, true), `${where} type`, true);
  const subtype = pick(one(type, 'SubTp', where), `${where} subtype`).value;
  const sign = indicator(one(node, 'CdtDbtInd', where, true), where);
  const value = amount(one(node, 'Amt', where, true), sign, `${where} amount`);
  const when = date(one(node, 'Dt', where, true), `${where} date`, true)!;
  return Object.freeze({
    ...(choice.proprietary ? { proprietary: choice.value! } : { code: choice.value! }),
    ...(subtype && { subtype }),
    amount: value,
    date: when,
  });
}
/** Read every statement and entry of a camt.053.001.02–.13 XML document. */
export function parseCamt053(xml: string): readonly Statement[] {
  if (typeof xml !== 'string') {
    throw new TypeError('Statement XML must be a string');
  }
  const root = readStatementXml(xml);
  const match = /^urn:iso:std:iso:20022:tech:xsd:camt\.053\.001\.(\d+)$/.exec(root.ns);
  if (root.name !== 'Document') {
    bad('Document', 'root is not Document');
  }
  if (!match || !/^(0[2-9]|1[0-3])$/.test(match[1]!)) {
    const version = match?.[1];
    bad(
      'Document',
      version && version.length <= 3
        ? `unsupported camt.053 version ${version}`
        : 'unsupported statement namespace',
    );
  }
  const body = one(root, 'BkToCstmrStmt', 'Document', true)!;
  const statements = children(body, 'Stmt');
  if (!statements.length) {
    bad('Document', 'missing Stmt');
  }
  const result = statements.map((node, index) => {
    const where = `statement[${index}]`;
    const id = field(node, 'Id', where, true)!;
    const acct = one(node, 'Acct', where, true)!;
    const accountId = one(acct, 'Id', where);
    const iban = field(accountId, 'IBAN', where);
    const other = field(one(accountId, 'Othr', where), 'Id', where);
    if (one(accountId, 'IBAN', where) && one(accountId, 'Othr', where)) {
      bad(where, 'multiple account identifiers');
    }
    const currency = field(acct, 'Ccy', where);
    const account = Object.freeze({
      ...(iban && { iban }),
      ...(other && { other }),
      ...(currency && { currency }),
    });
    const balances = children(node, 'Bal', where).map((item, at) =>
      balance(item, `${where} balance[${at}]`),
    );
    const entries = children(node, 'Ntry', where).map((item, at) =>
      entry(item, `${where} entry[${at}]`),
    );
    return Object.freeze({
      id,
      account,
      balances: Object.freeze(balances),
      entries: Object.freeze(entries),
    });
  });
  return Object.freeze(result);
}
