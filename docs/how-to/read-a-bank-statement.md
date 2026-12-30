# Read a bank statement

Read a camt.053 XML **string**, check that its account is the one you intend to book, and look only at booked entries before posting. Booked status alone does not identify the kind of movement or establish that it should be posted to these books. [`parseCamt053`](../reference/ledger-statements.md) returns every entry, including pending ones; it makes no transactions and does not check opening against closing balance. This example is invented, including the account identifier and the references.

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
