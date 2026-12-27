# Reconcile a payout

A processor pays you the net of many items at once. [`reconcile`](../reference/ledger-reconcile.md) says where your records and its report differ, and `settlement` builds the transaction that books each item. You parse the report into [entries](../reference/ledger-reconcile.md#entry); take the payout's own row out first, since it isn't an item. Every name, row and figure here is an illustration, and nothing here says how a processor rounds or when it pays.

## Compare the two sides

A charge, a refund, a charge that only you have and one that only the processor has. The `data` of its entries is the row each came from.

```ts
import { money } from '@ducatjs/money';
import { reconcile, type Entry } from '@ducatjs/money/ledger/reconcile';

const eur = (n: string) => money(n, 'EUR');

// what your books say
const ours: Entry[] = [
  { id: 'order-1', amount: eur('100') },
  { id: 'order-2', amount: eur('50') },
  { id: 'order-1', amount: eur('-20') }, // a refund of a part of it
  { id: 'order-3', amount: eur('30') },
];
// the processor's report, the payout's own row taken out
const item = (row: string, id: string, amount: string, fee: string) => ({
  id,
  amount: eur(amount),
  fee: eur(fee),
  data: { row },
});
const theirs = [
  item('row-1', 'order-1', '100', '2.90'),
  item('row-2', 'order-2', '50', '1.75'),
  item('row-3', 'order-1', '-20', '0'),
  item('row-4', 'order-4', '10', '0.55'),
];
const paidOut = eur('134.80'); // what arrived in the bank

const result = reconcile(ours, theirs);
result.matched.map((pair) => pair.theirs.data!.row); // → ['row-1', 'row-2', 'row-3']
result.differences.length; // → 0
result.onlyOurs.map((entry) => entry.id); // → ['order-3']
result.onlyTheirs.map((entry) => entry.id); // → ['order-4']

// the point of the exercise: the items add up to the payout
result.totals.net.get('EUR'); // → 134.80 EUR
result.totals.net.get('EUR')!.equals(paidOut); // → true
```

`order-3` hasn't been paid out: keep it, and give it in `ours` again with the next payout. `onlyOurs` is also where a charge you booked twice stays for good: an entry that is still there when the next payouts have come is one to look at. `order-4` is on the report and not in your books: find out why before you book it.

Your books don't state a fee, so they don't differ from a report that does. A difference in what both state is listed:

```ts
import { money } from '@ducatjs/money';
import { reconcile } from '@ducatjs/money/ledger/reconcile';

const eur = (n: string) => money(n, 'EUR');

const [pair] = reconcile(
  [{ id: 'order-5', amount: eur('100') }],
  [{ id: 'order-5', amount: eur('99'), fee: eur('2.90') }],
).differences;
pair!.fields.map((f) => `${f.field} ${f.ours} ${f.theirs} ${f.difference}`); // → ['amount 100.00 EUR 99.00 EUR -1.00 EUR']
```

## Book each item

`settlement` books what the processor did, one item at a time: off the receivable, the fee to its account, the net to what the processor owes you. The payout then moves that to the bank. Give each transaction the processor's **row** as its key, so that running the job again books nothing twice.

```ts
import { money } from '@ducatjs/money';
import { journal, credit, debit, transaction } from '@ducatjs/money/ledger';
import { settlement } from '@ducatjs/money/ledger/reconcile';

const eur = (n: string) => money(n, 'EUR');
const rows = [
  { row: 'row-1', id: 'order-1', amount: '100', fee: '2.90' },
  { row: 'row-2', id: 'order-2', amount: '50', fee: '1.75' },
  { row: 'row-3', id: 'order-1', amount: '-20', fee: '0' },
  { row: 'row-4', id: 'order-4', amount: '10', fee: '0.55' },
];
const books = journal();
const book = (row: (typeof rows)[number], key = row.row) => {
  const entry = settlement({
    theirs: { id: row.id, amount: eur(row.amount), fee: eur(row.fee) },
    from: 'assets:receivable',
    to: 'assets:processor',
    fees: 'expenses:fees',
    id: key,
    key,
    effective: '2026-03-05',
    recorded: '2026-03-05T09:00:00.000Z',
  });
  return entry && books.post(entry);
};

rows.map((row) => book(row)!.duplicate); // → [false, false, false, false]
books.balance('assets:processor').get('EUR'); // → 134.80 EUR
book(rows[0]!)!.duplicate; // → true (a retry books nothing)

// the payout arrives
books.post(
  transaction([debit('assets:bank', eur('134.80')), credit('assets:processor', eur('134.80'))], {
    id: 'payout-1',
    effective: '2026-03-07',
    recorded: '2026-03-07T09:00:00.000Z',
  }),
);
books.balance('assets:processor').get('EUR'); // → 0.00 EUR
```

**Don't key by the id you match by.** A charge and its refunds may share it, and two equal refunds under one key are one:

```ts
import { money } from '@ducatjs/money';
import { journal } from '@ducatjs/money/ledger';
import { settlement } from '@ducatjs/money/ledger/reconcile';

const books = journal();
const refund = (row: string) =>
  books.post(
    settlement({
      theirs: { id: 'order-1', amount: money('-5', 'EUR') },
      from: 'assets:receivable',
      to: 'assets:processor',
      fees: 'expenses:fees',
      id: row,
      key: 'order-1', // wrong: use the row
      effective: '2026-03-05',
      recorded: '2026-03-05T09:00:00.000Z',
    })!,
  );

refund('row-8').duplicate; // → false
refund('row-9').duplicate; // → true (the second refund is not booked)
```

A difference in `amount` isn't booked away: `settlement` takes what the processor settled, so 99 for a receivable of 100 leaves 1 on it, to be explained and posted by you.

## When the processor converts

A charge of 100.00 USD is settled as 92.00 EUR, with a fee of 2.97. How you book it depends on how the receivable was booked.

**In the charge's currency:** give a `trading` account. The receivable leaves in dollars, and the euros come out of trading.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate, impliedRate } from '@ducatjs/money/convert';
import { settlement } from '@ducatjs/money/ledger/reconcile';

const theirs = {
  id: 'order-6',
  amount: money('100', 'USD'),
  settled: money('92', 'EUR'),
  fee: money('2.97', 'EUR'),
  rate: exchangeRate('USD', 'EUR', '0.92'),
};
const entry = settlement({
  theirs,
  from: 'assets:receivable',
  to: 'assets:processor',
  fees: 'expenses:fees',
  trading: 'equity:trading:EUR-USD',
  id: 'row-6',
  effective: '2026-03-05',
})!;
entry.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable -100.00 USD', 'equity:trading:EUR-USD 100.00 USD', 'equity:trading:EUR-USD -92.00 EUR', 'expenses:fees 2.97 EUR', 'assets:processor 89.03 EUR']

// what the processor's figures say the rate was, whatever it quoted
impliedRate(theirs.amount, theirs.settled).toString(); // → '0.92'
```

What stands on the trading account is the result of the exchange, as after [`exchange`](../reference/ledger.md#exchange). These legs have no [book values](../reference/ledger.md#book-values). In books that keep them, add the receivable's own book to the legs on `from` and `trading` before you post, or `carrying` of the receivable is `undefined` afterwards. Keep the rest of the settlement, its `rates`, `key` and `metadata` among it:

```ts
import { money } from '@ducatjs/money';
import { averageCost, credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { settlement } from '@ducatjs/money/ledger/reconcile';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const books = journal({ book: 'EUR' });
// the sale: 100 USD receivable, carried at 91 EUR
books.post(
  transaction(
    [
      debit('assets:receivable', usd('100'), eur('91')),
      credit('equity:trading', usd('100'), eur('91')),
      debit('equity:trading', eur('91')),
      credit('income:sales', eur('91')),
    ],
    { id: 'sale', effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' },
  ),
);

const entry = settlement({
  theirs: { id: 'order-6', amount: usd('100'), settled: eur('92'), fee: eur('2.97') },
  from: 'assets:receivable',
  to: 'assets:processor',
  fees: 'expenses:fees',
  trading: 'equity:trading',
  id: 'row-6',
  key: 'row-6',
  effective: '2026-03-05',
  recorded: '2026-03-05T09:00:00.000Z',
})!;
const cost = averageCost(books.carrying('assets:receivable', 'USD')!, usd('100'));
const [from, into, ...rest] = entry.legs;
books.post({
  ...entry,
  legs: [{ ...from!, book: cost.negate() }, { ...into!, book: cost }, ...rest],
});
const left = books.carrying('assets:receivable', 'USD')!;
`${left.quantity} at ${left.book}`; // → '0.00 USD at 0.00 EUR'
```

The cost is computed once, before the post. Run these steps again afterwards and `averageCost` meets an emptied balance and throws a `RangeError` ("Division by zero"), before the journal could recognise the repeat.

**In the settlement currency, at a rate of your own:** give what you expected as `ours`, and an account for the `difference`. You expected 92.10 and were settled 92.00.

```ts
import { money } from '@ducatjs/money';
import { settlement } from '@ducatjs/money/ledger/reconcile';

const usd = (n: string) => money(n, 'USD');
const eur = (n: string) => money(n, 'EUR');

const entry = settlement({
  theirs: { id: 'order-6', amount: usd('100'), settled: eur('92'), fee: eur('2.97') },
  ours: { id: 'order-6', amount: usd('100'), settled: eur('92.10') },
  difference: 'income:fx',
  from: 'assets:receivable',
  to: 'assets:processor',
  fees: 'expenses:fees',
  id: 'row-6',
  effective: '2026-03-05',
})!;
entry.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable -92.10 EUR', 'income:fx 0.10 EUR', 'expenses:fees 2.97 EUR', 'assets:processor 89.03 EUR']
```

## Entries from Stripe

A balance transaction states `amount`, `fee` and `net` in the smallest unit of the balance's currency. What was charged is the charge's `amount_captured`, not its `amount`: the package's types call `amount` what was intended to be collected, and say `amount_captured` can be less after a partial capture. [`fromStripe`](../reference/processors.md) reads each of these figures, and [`stripeRate`](../reference/rate-sources.md#striperate) gives the rate, or `undefined` when nothing was converted. The fields were checked in the types of the npm package `stripe`, version 23.4.0. The objects below are made up, and only those fields of them. `source` is taken here as an id; by the types it can also be the object, when expanded, or `null`.

```ts
import { stripeRate } from '@ducatjs/money/stripe-fx';
import { fromStripe } from '@ducatjs/money/stripe';
import type { Entry } from '@ducatjs/money/ledger/reconcile';

// 120.00 was authorised and 100.00 of it captured
const charge = { id: 'ch_1', amount: 12000, amount_captured: 10000, currency: 'usd' };
const balanceTransaction = {
  id: 'txn_1', // the row: the key of its settlement
  source: 'ch_1',
  amount: 9200,
  fee: 297,
  net: 8903,
  currency: 'eur',
  exchange_rate: 0.92,
};

const inBalance = (units: number) => fromStripe(units, balanceTransaction.currency.toUpperCase());
const entry: Entry = {
  id: balanceTransaction.source,
  amount: fromStripe(charge.amount_captured, charge.currency.toUpperCase()),
  settled: inBalance(balanceTransaction.amount),
  fee: inBalance(balanceTransaction.fee),
  net: inBalance(balanceTransaction.net),
  rate: stripeRate(charge.currency, balanceTransaction),
  data: balanceTransaction,
};
`${entry.amount} -> ${entry.settled} - ${entry.fee} = ${entry.net}`; // → '100.00 USD -> 92.00 EUR - 2.97 EUR = 89.03 EUR'
```

A refund's row is mapped the same way, with two differences. It is matched by the refund: the `source` of its balance transaction is the refund, not the charge, so record the refund in your books under that id. And `amount` must have the sign of the balance transaction's: a balance transaction is negative for funds sent to another party, as the package's types put it, and they don't say which sign the refund's own `amount` has. So the example takes its size with the balance transaction's sign; with the other sign the entry is refused.

```ts
import { money } from '@ducatjs/money';
import { stripeRate } from '@ducatjs/money/stripe-fx';
import { fromStripe } from '@ducatjs/money/stripe';
import { reconcile, type Entry } from '@ducatjs/money/ledger/reconcile';

const refund = { id: 're_1', charge: 'ch_1', amount: 3000, currency: 'usd' };
const balanceTransaction = {
  id: 'txn_2', // the row
  source: 're_1',
  amount: -2760,
  fee: 0,
  net: -2760,
  currency: 'eur',
  exchange_rate: 0.92,
};

const inBalance = (units: number) => fromStripe(units, balanceTransaction.currency.toUpperCase());
const signed = Math.sign(balanceTransaction.amount) * Math.abs(refund.amount);
const entry: Entry = {
  id: balanceTransaction.source,
  amount: fromStripe(signed, refund.currency.toUpperCase()),
  settled: inBalance(balanceTransaction.amount),
  fee: inBalance(balanceTransaction.fee),
  net: inBalance(balanceTransaction.net),
  rate: stripeRate(refund.currency, balanceTransaction),
  data: balanceTransaction,
};
`${entry.amount} -> ${entry.settled} - ${entry.fee} = ${entry.net}`; // → '-30.00 USD -> -27.60 EUR - 0.00 EUR = -27.60 EUR'

// your books hold the refund under its own id
reconcile([{ id: 're_1', amount: money('-30', 'USD') }], [entry]).matched.length; // → 1
```

## Entries from Adyen

[`adyenRate`](../reference/rate-sources.md#adyenrate) reads the rate of a settlement details report row from its `Gross Currency`, `Net Currency` and `Exchange Rate` columns, and gives 1 for a row that wasn't converted. The amount columns below (`reference`, `gross`, `costs`, `net`) are **your own names**, not Adyen's: take them from the report you have, adding up its fee columns into one.

```ts
import { money } from '@ducatjs/money';
import { adyenRate } from '@ducatjs/money/adyen-fx';
import { reconcile } from '@ducatjs/money/ledger/reconcile';

const row = {
  'Gross Currency': 'USD',
  'Net Currency': 'EUR',
  'Exchange Rate': '0.92',
  reference: 'order-6',
  gross: '100.00',
  costs: '2.97',
  net: '89.03',
};
// `fee` and `net` give `settled`
const entry = {
  id: row.reference,
  amount: money(row.gross, row['Gross Currency']),
  fee: money(row.costs, row['Net Currency']),
  net: money(row.net, row['Net Currency']),
  rate: adyenRate(row),
  data: row,
};
reconcile([], [entry]).totals.settled.get('EUR'); // → 92.00 EUR
```
