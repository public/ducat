# Post an invoice

An [`Assessment`](../reference/levies.md#the-result) holds the net, each levy, any adjustment and the payable. [`invoice`](../reference/ledger-invoice.md) turns it into the [ledger](../reference/ledger.md) transaction for one side: a sale, a purchase, a credit note, or a sale paid in cash. Every account name, rate and figure here is an illustration; nothing says any rate is a law or a practice, a billed tax is not settled by a rounding note, and imports are posted by hand.

## Post a sale

A rule with one levy, a document with one line, `assess`, then `invoice` as the seller. The receivable is debited the payable, revenue credited the net and the levy credited its account.

```ts
import { money } from '@ducatjs/money';
import { journal } from '@ducatjs/money/ledger';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [{ id: 'vat', rate: { percent: '20' } }],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('100.00', 'EUR') }, levies: ['vat'] }],
});
const sale = invoice(assessment, {
  as: 'seller',
  party: 'assets:receivable',
  net: 'income:sales',
  levies: { vat: 'liabilities:vat' },
  rounding: 'income:rounding',
  id: 'inv-1',
  key: 'inv-1',
  effective: '2026-03-01',
  recorded: '2026-03-01T09:00:00.000Z',
})!;
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable 120.00 EUR', 'income:sales -100.00 EUR', 'liabilities:vat -20.00 EUR']

const books = journal();
books.post(sale).duplicate; // → false
books.post(sale).duplicate; // → true (the same key books nothing twice)
books.balance('assets:receivable').get('EUR'); // → 120.00 EUR
```

Here `net` maps each line id to its account, and `levies` maps each levy id to its account:

```ts
import { money } from '@ducatjs/money';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [
    { id: 'duty', rate: { percent: '4' } },
    { id: 'vat', rate: { percent: '20' } },
  ],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [
    { id: 'books', amounts: { price: money('50.00', 'EUR') }, levies: ['duty', 'vat'] },
    { id: 'cards', amounts: { price: money('30.00', 'EUR') }, levies: ['duty', 'vat'] },
  ],
});
const entry = invoice(assessment, {
  as: 'seller',
  party: 'assets:receivable',
  net: { books: 'income:books', cards: 'income:cards' },
  levies: { duty: 'liabilities:duty', vat: 'liabilities:vat' },
  rounding: 'income:rounding',
  id: 'inv-2',
  effective: '2026-03-01',
})!;
entry.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable 99.20 EUR', 'income:books -50.00 EUR', 'income:cards -30.00 EUR', 'liabilities:duty -3.20 EUR', 'liabilities:vat -16.00 EUR']
```

Two levies may share one account; each still keeps its own leg.

## Quantity, price and a discount

A line's amount is the caller's arithmetic: multiply the quantity by the price with `multiplyExact` and round once with `roundWithResidual`, then pass that line amount to `assess`. A discount is a negative amount of the line, named by the rule and included in each levy's `base` where it comes before the levy.

```ts
import { money } from '@ducatjs/money';
import { exact, multiplyExact } from '@ducatjs/money/exact';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const gross = exact(multiplyExact(money('1.99', 'EUR'), '2.5')).roundWithResidual();
gross.value; // → 4.98 EUR
gross.residual; // → -1/200 EUR (exact − rounded)
const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price', 'discount'],
  levies: [{ id: 'vat', rate: { percent: '20' }, base: ['price', 'discount'] }],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [
    {
      id: '1',
      amounts: { price: gross.value, discount: money('-0.50', 'EUR') },
      levies: ['vat'],
    },
  ],
});
assessment.net; // → 4.48 EUR
assessment.totals[0]!.amount; // → 0.90 EUR
const sale = invoice(assessment, {
  as: 'seller',
  party: 'assets:receivable',
  net: 'income:sales',
  levies: { vat: 'liabilities:vat' },
  rounding: 'income:rounding',
  id: 'inv-1',
  effective: '2026-03-01',
})!;
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable 5.38 EUR', 'income:sales -4.48 EUR', 'liabilities:vat -0.90 EUR']
sale.residuals?.map((note) => `${note.on} ${note.account} ${note.amount}`); // → ['liabilities:vat income:rounding 1/250 EUR']
```

A discount given as a levy of a negative percent would be posted as a tax: it would post on a levy account and would not reduce the net.

## Clear the receivable

A payment moves the receivable to the bank. The invoice's `party` is cleared by its own transaction.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const eur = (n: string) => money(n, 'EUR');
const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [{ id: 'vat', rate: { percent: '20' } }],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [{ id: '1', amounts: { price: eur('100.00') }, levies: ['vat'] }],
});
const books = journal();
books.post(
  invoice(assessment, {
    as: 'seller',
    party: 'assets:receivable',
    net: 'income:sales',
    levies: { vat: 'liabilities:vat' },
    rounding: 'income:rounding',
    id: 'inv-1',
    effective: '2026-03-01',
    recorded: '2026-03-01T09:00:00.000Z',
  })!,
);
books.post(
  transaction(
    [debit('assets:bank', assessment.payable), credit('assets:receivable', assessment.payable)],
    { id: 'payment-1', effective: '2026-03-05', recorded: '2026-03-05T09:00:00.000Z' },
  ),
);
books.balance('assets:receivable').get('EUR'); // → 0.00 EUR
books.balance('assets:bank').get('EUR'); // → 120.00 EUR
```

## Credit a whole invoice

Negating every amount and every quantity of the document, with the same rates, makes every figure of the assessment negated. `invoice` posts it as the exact negation of the sale, leg for leg and note for note, so the two cancel. If a quantity is left positive, a `perUnit` levy is not negated: when the sum of the line's amounts, converted, is zero it posts the same legs again, booking the levy twice, while when that sum is not zero `assess` throws a `RangeError` for opposite signs.

```ts
import { money } from '@ducatjs/money';
import { journal } from '@ducatjs/money/ledger';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [{ id: 'vat', rate: { percent: '20' } }],
  rounding: { level: 'line' },
});
const document = (price: string) => ({
  lines: [{ id: '1', amounts: { price: money(price, 'EUR') }, levies: ['vat'] }],
});
const fields = {
  as: 'seller' as const,
  party: 'assets:receivable',
  net: 'income:sales',
  levies: { vat: 'liabilities:vat' },
  rounding: 'income:rounding',
};
const books = journal();
const sale = invoice(assess(rule, document('100.00')), {
  ...fields,
  id: 'inv-1',
  effective: '2026-03-01',
  recorded: '2026-03-01T09:00:00.000Z',
})!;
const credit = invoice(assess(rule, document('-100.00')), {
  ...fields,
  id: 'credit-1',
  effective: '2026-03-02',
  recorded: '2026-03-02T09:00:00.000Z',
})!;
credit.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable -120.00 EUR', 'income:sales 100.00 EUR', 'liabilities:vat 20.00 EUR']
books.post(sale);
books.post(credit);
books.balance('assets:receivable').get('EUR'); // → 0.00 EUR
books.balance('liabilities:vat').get('EUR'); // → 0.00 EUR
```

## Book a purchase

A purchase is the other side of the same kind of assessment: every leg is negated. The supplier is owed the payable, the purchase takes the net, and a levy booked to an asset account is a debit.

```ts
import { money } from '@ducatjs/money';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [{ id: 'vat', rate: { percent: '20' } }],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('120.00', 'EUR') }, levies: ['vat'] }],
});
const purchase = invoice(assessment, {
  as: 'buyer',
  party: 'liabilities:payable',
  net: 'expenses:purchases',
  levies: { vat: 'assets:vat-recoverable' },
  rounding: 'income:rounding',
  id: 'bill-1',
  effective: '2026-03-03',
})!;
purchase.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['liabilities:payable -144.00 EUR', 'expenses:purchases 120.00 EUR', 'assets:vat-recoverable 24.00 EUR']
```

## Round cash

A rule with `payable` rounds the gross to cash; the adjustment is an ordinary leg on `rounding`. The billed levy is still owed as billed: its [residual note](../reference/ledger.md#residuals) records what rounding left out and does not settle it.

```ts
import { money } from '@ducatjs/money';
import { cashRule } from '@ducatjs/money/cash';
import { invoice } from '@ducatjs/money/ledger/invoice';
import { assess, levyRule } from '@ducatjs/money/levies';

const cash = cashRule('CHF')!;
const rule = levyRule({
  currency: 'CHF',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [{ id: 'vat', rate: { percent: '8.1' } }],
  rounding: { level: 'line' },
  payable: { increment: cash.increment, mode: cash.rounding ?? 'halfExpand' },
});
const assessment = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('9.95', 'CHF') }, levies: ['vat'] }],
});
assessment.gross; // → 10.76 CHF
assessment.adjustment; // → -0.01 CHF
assessment.payable; // → 10.75 CHF
const sale = invoice(assessment, {
  as: 'seller',
  party: 'assets:cash',
  net: 'income:sales',
  levies: { vat: 'liabilities:vat' },
  rounding: 'expenses:cash-rounding',
  id: 'cash-1',
  effective: '2026-03-04',
})!;
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:cash 10.75 CHF', 'income:sales -9.95 CHF', 'liabilities:vat -0.81 CHF', 'expenses:cash-rounding 0.01 CHF']
sale.residuals?.map(({ on, account, amount }) => `${on} ${account} ${amount}`); // → ['liabilities:vat expenses:cash-rounding 81/20000 CHF']
```

## Imports

An import is not covered by `invoice`: `party` is one counterparty, which owes the whole payable for a sale and is owed it for a purchase. In the example below, duty and import VAT are owed to customs, not to `party`, and import VAT that is reclaimed is booked to an asset account while the price is owed to the supplier. Post the legs by hand from `net`, `totals` and `adjustment`:

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price'],
  levies: [
    { id: 'duty', rate: { percent: '5' } },
    { id: 'vat', rate: { percent: '20' } },
  ],
  rounding: { level: 'line' },
});
const assessment = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('100.00', 'EUR') }, levies: ['duty', 'vat'] }],
});
const amount = (id: string) => assessment.totals.find((total) => total.id === id)!.amount;
const entry = transaction(
  [
    debit('expenses:goods', assessment.net),
    debit('expenses:duty', amount('duty')),
    debit('assets:vat-recoverable', amount('vat')),
    credit('liabilities:supplier', assessment.net),
    credit('liabilities:customs', amount('duty').add(amount('vat'))),
  ],
  { id: 'import-1', effective: '2026-03-06', recorded: '2026-03-06T09:00:00.000Z' },
);
entry.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['expenses:goods 100.00 EUR', 'expenses:duty 5.00 EUR', 'assets:vat-recoverable 20.00 EUR', 'liabilities:supplier -100.00 EUR', 'liabilities:customs -25.00 EUR']
journal().post(entry).duplicate; // → false
```
