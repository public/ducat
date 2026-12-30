# Read a bank statement

Read a camt.053 XML **string** (or [MT940 text](#read-an-mt940-file), or [an OFX document](#read-an-ofx-file)), check that its account is the one you intend to book, and look only at booked entries before posting. Booked status alone does not identify the kind of movement or establish that it should be posted to these books. [`parseCamt053`](../reference/ledger-statements.md) returns every entry, including pending ones; it makes no transactions and does not check opening against closing balance. This example is invented, including the account identifier and the references.

## Read, check and reconcile

This file has two equal booked payments and one pending item. The `OPBD` and `CLBD` balances cover this whole example statement; not every file is a whole statement. The two booked references are assumed here to be stable and unique within the account, and our records use those same references.

```ts
import { money } from '@ducatjs/money';
import { parseCamt053 } from '@ducatjs/money/ledger/statements';
import { reconcile } from '@ducatjs/money/ledger/reconcile';

const entry = (reference: string, amount: string, status: string) => `
  <Ntry>
    <NtryRef>${reference}</NtryRef><Amt Ccy="EUR">${amount}</Amt>
    <CdtDbtInd>CRDT</CdtDbtInd><Sts><Cd>${status}</Cd></Sts>
    <BookgDt><Dt>2026-12-30</Dt></BookgDt>
  </Ntry>`;
const first = entry('row-1', '25.00', 'BOOK');
const second = entry('row-2', '25.00', 'BOOK');
const pending = entry('row-3', '5.00', 'PDNG');
const xml = `<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08">
  <BkToCstmrStmt><Stmt><Id>example-statement</Id>
    <Acct><Id><Othr><Id>EXAMPLE-ACCOUNT</Id></Othr></Id><Ccy>EUR</Ccy></Acct>
    <Bal><Tp><CdOrPrtry><Cd>OPBD</Cd></CdOrPrtry></Tp>
      <Amt Ccy="EUR">100.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-30</Dt></Dt></Bal>
    <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp>
      <Amt Ccy="EUR">150.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-30</Dt></Dt></Bal>
    ${first}${second}${pending}
  </Stmt></BkToCstmrStmt>
</Document>`;

const statement = parseCamt053(xml)[0]!;
if (statement.account.other !== 'EXAMPLE-ACCOUNT' || statement.account.currency !== 'EUR') {
  throw new Error('Check the account before booking');
}
const booked = statement.entries.filter((item) => item.status === 'booked');
statement.entries.map((item) => item.status); // → ['booked', 'booked', 'pending']

// A balance subtype can identify a page rather than the whole statement.
const opening = statement.balances.find((balance) => balance.code === 'OPBD' && !balance.subtype)!;
const closing = statement.balances.find((balance) => balance.code === 'CLBD' && !balance.subtype)!;
const closingFromEntries = booked.reduce((total, item) => total.add(item.amount), opening.amount);
closingFromEntries.equals(closing.amount); // → true

// This check is a useful warning, not a parser requirement. One missing booked row fails it.
const incomplete = parseCamt053(xml.replace(second, ''))[0]!;
const incompleteTotal = incomplete.entries
  .filter((item) => item.status === 'booked')
  .reduce((total, item) => total.add(item.amount), opening.amount);
incompleteTotal.equals(closing.amount); // → false

const ours = [
  { id: 'row-1', amount: money('25.00', 'EUR') },
  { id: 'row-2', amount: money('25.00', 'EUR') },
];
// This source's row reference is also the identifier our records match on.
const theirs = booked.map((item) => {
  if (!item.reference || item.reference === 'NOTPROVIDED' || item.reference === 'NONREF') {
    throw new Error('Find a stable row identifier before reconciling');
  }
  return { id: item.reference, amount: item.amount };
});
const compared = reconcile(ours, theirs);
compared.matched.length; // → 2
compared.onlyOurs.length; // → 0
compared.totals.net.get('EUR'); // → 50.00 EUR
```

Check that each balance is the one your file and account require, including its code, subtype and currency. A `Prtry` of `OPBD` is not the `OPBD` code. A mismatch can mean a missing entry, but also a partial page or a different balance; investigate it rather than forcing an adjustment.

## Book the payout

Here we have separately identified the two booked entries as incoming processor payouts, confirmed that another workflow has not already posted them, and chosen `assets:processor` as the right counter-account. For **these payouts**, make one transaction per entry, not per batch detail. A booked entry can be a different kind of movement and may not be something these books should post; a debit needs legs for the actual movement, not this helper.

The entry reference is unique for each row in this example, so the key combines it with our account identifier. The two equal payments have different keys. A reference is a good matching id or key only if the source makes it stable and unique for the relevant account and period; `NOTPROVIDED`, `NONREF`, a missing reference, or a reference shared by payments is not such a key. Persist your own stable per-row identifier when needed. Amount and date alone cannot distinguish equal payments.

<!-- doctest: continue -->

```ts
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal();
const book = (item: (typeof booked)[number]) => {
  if (item.status !== 'booked' || item.amount.currency !== 'EUR' || !item.amount.isPositive()) {
    throw new Error('Expected a booked incoming EUR payout');
  }
  if (!item.booked) {
    throw new Error('A booking date is required');
  }
  if (!item.reference || item.reference === 'NOTPROVIDED' || item.reference === 'NONREF') {
    throw new Error('Find a stable row identifier before booking');
  }
  const key = `example-account:${item.reference}`;
  return books.post(
    transaction([debit('assets:bank', item.amount), credit('assets:processor', item.amount)], {
      id: key,
      key,
      effective: item.booked,
      recorded: '2026-12-30T12:00:00.000Z',
    }),
  );
};
booked.map((item) => book(item).duplicate); // → [false, false]
booked.map((item) => book(item).duplicate); // → [true, true]
books.balance('assets:bank').get('EUR'); // → 50.00 EUR

const whyRefused = (run: () => unknown) => {
  try {
    run();
    return 'not refused';
  } catch (error) {
    return error instanceof Error ? error.message : 'unexpected failure';
  }
};
whyRefused(() => book({ ...booked[0]!, status: 'pending' })); // → 'Expected a booked incoming EUR payout'
whyRefused(() => book({ ...booked[0]!, amount: money('25.00', 'USD') })); // → 'Expected a booked incoming EUR payout'
whyRefused(() => book({ ...booked[0]!, amount: money('-25.00', 'EUR') })); // → 'Expected a booked incoming EUR payout'
const { booked: discardedDate, ...undated } = booked[0]!;
void discardedDate;
whyRefused(() => book(undated)); // → 'A booking date is required'
```

The replay above uses the **same in-memory journal**. For retries after a restart, use a persistent store and stable keys; coordinate those keys with other posting workflows, which may otherwise record the same payout under a different key.

For a batch, its detail amounts can be in another currency and need not sum to the entry. They are information about the entry, not additional bank movements. The reader also leaves out pages, batch counts, charges, parties and entry summaries; keep the source file if your workflow needs them.

## Read an MT940 file

[`parseMt940`](../reference/ledger-statements.md#parsemt940) takes decoded text and returns the same shape, for a bounded profile of the format. Decode the file with the encoding your bank states. Check the account and the currency yourself: the account is whatever `:25:` says, and the currency is only on the balances. The booking code above is for that camt.053 example and its payouts, not for these rows. This file is invented.

```ts
import '@ducatjs/money'; // the methods of Money, such as add and equals
import { parseMt940 } from '@ducatjs/money/ledger/statements';

const file = `:20:EXAMPLE-STATEMENT
:25:EXAMPLE-ACCOUNT
:28C:1/1
:60F:C261230EUR100,00
:61:2612310102C25,00NTRFrow-1//bank-1
:86:Example payment in
:61:261231D10,00NTRFrow-2
:61:261231RC5,00NTRFrow-3
:62F:C261231EUR110,00
-
`;

const statement = parseMt940(file)[0]!;
if (
  statement.account.other !== 'EXAMPLE-ACCOUNT' ||
  statement.balances.some((balance) => balance.amount.currency !== 'EUR')
) {
  throw new Error('Check the account and currency');
}

// Debits are negative, and so is RC, a credit taken back: add the amounts as they are.
statement.entries.map((item) => String(item.amount)); // → ['25.00 EUR', '-10.00 EUR', '-5.00 EUR']
statement.entries.map((item) => item.reversal); // → [false, false, true]

// The entry date 0102 has no year; 2027 is the one closest to the value date.
statement.entries.map((item) => item.valued); // → ['2026-12-31', '2026-12-31', '2026-12-31']
statement.entries.map((item) => item.booked); // → ['2027-01-02', undefined, undefined]

// Balances with subtype 'INTM' belong to one page, so this file's comparison would not apply.
const opening = statement.balances.find((balance) => balance.code === 'OPBD' && !balance.subtype)!;
const closing = statement.balances.find((balance) => balance.code === 'CLBD' && !balance.subtype)!;
const total = statement.entries.reduce((sum, item) => sum.add(item.amount), opening.amount);
total.equals(closing.amount); // → true
```

That the balances agree is a check of this file, not proof that its rows are complete or right to post. Two rows with the same references and amounts are returned twice, and a row without an entry date has no `booked` date: decide what date your books need rather than assuming the value date.

## Read an OFX file

[`parseOfx`](../reference/ledger-statements.md#parseofx) takes a decoded OFX 1.x or 2.x document and returns one statement per response, for a bounded profile of the format. Decode the file with the encoding its header states. The account is whatever `ACCTID` says, and the signs are the file's. This file is invented.

```ts
import '@ducatjs/money'; // the methods of Money, such as add
import { parseOfx } from '@ducatjs/money/ledger/statements';

const file = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
SECURITY:NONE
COMPRESSION:NONE

<OFX>
<SIGNONMSGSRSV1><SONRS><STATUS><CODE>0<SEVERITY>INFO</STATUS></SONRS></SIGNONMSGSRSV1>
<BANKMSGSRSV1>
<STMTTRNRS>
<TRNUID>example-1
<STATUS><CODE>0<SEVERITY>INFO</STATUS>
<STMTRS>
<CURDEF>EUR
<BANKACCTFROM><ACCTID>EXAMPLE-ACCOUNT</BANKACCTFROM>
<BANKTRANLIST>
<DTSTART>20261201
<DTEND>20261231
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261230235959[-5:EST]<TRNAMT>25.00<FITID>row-1<NAME>Example payer</STMTTRN>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261231<TRNAMT>-10.00<FITID>row-2<MEMO>Example fee</STMTTRN>
</BANKTRANLIST>
<LEDGERBAL><BALAMT>115.00<DTASOF>20261231</LEDGERBAL>
</STMTRS>
</STMTTRNRS>
</BANKMSGSRSV1>
</OFX>
`;

const statement = parseOfx(file)[0]!;
if (statement.account.other !== 'EXAMPLE-ACCOUNT' || statement.account.currency !== 'EUR') {
  throw new Error('Check the account and currency');
}

statement.entries.map((item) => String(item.amount)); // → ['25.00 EUR', '-10.00 EUR']
// The day as written: 23:59 at -5 is not moved to the next day.
statement.entries.map((item) => item.booked); // → ['2026-12-30', '2026-12-31']
statement.entries.map((item) => item.text); // → ['Example payer', 'Example fee']

// A ledger balance on a date, not an opening or a closing balance: there is nothing to add up to.
statement.balances.map((item) => [item.proprietary, String(item.amount)]); // → [['LEDGERBAL', '115.00 EUR']]
```

`FITID` is returned as `reference` and need not be unique, and equal rows are returned as often as they stand. Before posting, give each row an identifier of your own that stays the same across retries and overlapping downloads, and check that the signs mean what your books expect, above all for a card.
