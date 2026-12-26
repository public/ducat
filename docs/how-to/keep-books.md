# Keep books

Record a sale and its payment, survive a retry, undo a mistake and store the result, with [`@ducatjs/money/ledger`](../reference/ledger.md). Each transaction's amounts sum to zero in every currency: a positive amount is a debit, a negative one a credit.

## A sale and its payment

Give each transaction an `id` of your own and the two dates: `effective`, the day it counts in the books, and `recorded`, when the books learned of it. ducat reads no clock. A `key` names the event, so that sending it again writes nothing.

```ts
import { money } from '@ducatjs/money';
import {
  credit,
  debit,
  journal,
  reversal,
  transaction,
  transactionFromJSON,
  transactionToJSON,
} from '@ducatjs/money/ledger';

const books = journal();
const price = money('121.00', 'EUR');

const sale = transaction(
  [
    debit('assets:receivable', price),
    credit('income:sales', money('100.00', 'EUR')),
    credit('liabilities:vat', money('21.00', 'EUR')),
  ],
  { id: 'inv-7', key: 'order-7', effective: '2026-03-01', recorded: '2026-03-01T09:30:00.000Z' },
);
books.post(sale);

const payment = transaction([debit('assets:bank', price), credit('assets:receivable', price)], {
  id: 'pay-1',
  effective: '2026-03-04',
  recorded: '2026-03-04T11:00:00.000Z',
});
books.post(payment);

books.balance('assets:bank').get('EUR'); // → 121.00 EUR
books.balance('assets:receivable').get('EUR'); // → 0.00 EUR
books.balance('liabilities:vat').get('EUR'); // → 21.00 EUR

// A retry. The order is sent again, under a new invoice number and at a later time.
const again = books.post(
  transaction(sale.legs, {
    id: 'inv-8',
    key: 'order-7',
    effective: '2026-03-01',
    recorded: '2026-03-04T12:00:00.000Z',
  }),
);
again.duplicate; // → true
again.transaction.id; // → 'inv-7' (use the stored one)
books.transactions().length; // → 2

// A reversal. The payment bounced: nothing is edited, a second transaction undoes the first.
books.post(
  reversal(payment, {
    id: 'bounce-1',
    effective: '2026-03-06',
    recorded: '2026-03-06T08:00:00.000Z',
  }),
);
books.balance('assets:bank').get('EUR'); // → 0.00 EUR
books.balance('assets:receivable').get('EUR'); // → 121.00 EUR
books.balance('assets:bank', { effective: '2026-03-05' }).get('EUR'); // → 121.00 EUR

// Store transactions as JSON, in the order the journal holds them, and load them again.
const file = JSON.stringify(books.transactions().map((entry) => transactionToJSON(entry)));
const loaded = journal({ history: (JSON.parse(file) as unknown[]).map(transactionFromJSON) });
loaded.balance('assets:receivable').get('EUR'); // → 121.00 EUR
loaded.get('order-7')?.id; // → 'inv-7'
```

## Before you rely on it

- `journal()` is memory only: what it holds is gone when the program ends. A database implements [`LedgerStore`](../reference/ledger.md#writing-a-store) and must check and write in one atomic step.
- A journal refuses a `recorded` earlier than the last one it stored. Writers whose clocks differ stamp the later of their own time and the last stored one.
- The append-only rule is the journal's, not a control over who may change your stored records, and ducat doesn't claim the books meet any accounting standard or law.
