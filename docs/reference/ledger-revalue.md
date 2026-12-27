# `@ducatjs/money/ledger/revalue`

Revaluation: the transaction that takes what foreign balances of a [ledger](ledger.md) are carried at to their value at given rates. It only builds; the rules that a journal and a store apply to its legs are in [Legs that revalue](ledger.md#legs-that-revalue). ducat computes what is described here and makes no claim that the books then satisfy an accounting standard. Every name, rate and figure is an illustration.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { revalue } from '@ducatjs/money/ledger/revalue';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const books = journal({ book: 'EUR' });

// 100 USD bought for 92 EUR
books.post(
  transaction(
    [
      debit('assets:bank:usd', usd('100'), eur('92')),
      credit('equity:trading', usd('100'), eur('92')),
      debit('equity:trading', eur('92')),
      credit('assets:bank:eur', eur('92')),
    ],
    { id: 'buy', effective: '2026-03-02', recorded: '2026-03-02T09:00:00.000Z' },
  ),
);

const day = '2026-03-31';
const balances = ['assets:bank:usd'].map((account) => ({
  account,
  ...books.carrying(account, 'USD', { effective: day })!,
}));
const fields = {
  balances,
  rates: [exchangeRate('USD', 'EUR', '0.95')],
  gain: 'income:fx',
  id: 'fx-march',
  key: 'fx:2026-03:1',
  effective: day,
  recorded: '2026-04-01T09:00:00.000Z',
};
const entry = revalue(fields)!;
entry.legs.map((leg) => `${leg.account} ${leg.amount} ${leg.revalues ?? ''}`.trim()); // → ['assets:bank:usd 3.00 EUR USD', 'income:fx -3.00 EUR']
books.post(entry);
books.carrying('assets:bank:usd', 'USD')!.book; // → 95.00 EUR

// computed again from what is stored, there is nothing to post
const stored = books.carrying('assets:bank:usd', 'USD')!;
const again = revalue({ ...fields, balances: [{ account: 'assets:bank:usd', ...stored }] });
again; // → undefined
```

## revalue

`revalue(about: RevaluationFields): Transaction | undefined`, the fields being

<!-- doctest: skip (declarations) -->

```ts
revalue(about: {
  balances: readonly { account: string; quantity: Money; book: Money }[];
  rates: readonly Rate[];
  gain: string;
  rounding?: RoundingMode | RoundingPolicy;
  id: string; effective: string; recorded?: string; key?: string;
  description?: string; metadata?: Record<string, string>;
}): Transaction | undefined
```

- **`balances`**: one currency of one account each, with what it is carried at: what [`carrying`](ledger.md#carrying) returns, and its account. You name the accounts: revalue the assets and liabilities that you count as money, and no others. A liability has a negative `quantity` and `book`.
- **The value** of a balance is its `quantity` times its rate, rounded **once** to the decimals of the books' currency, the currency of the `book`s, by `rounding`: a mode, `halfExpand` by default, or a [rounding policy](policy.md), which rounds to its own scale and step.
- **The legs**, for each balance in the order given: value less `book` on its account, which [revalues](ledger.md#legs-that-revalue) the currency of the quantity, and the negation on `gain`. None for a difference of zero. Each balance is then carried at exactly its value.
- **`undefined`** when no balance differs from its value.
- **`rates`**: a [`Rate`](convert.md) from each currency of the balances to the books' currency. None is inverted or chained, and their dates aren't compared with `effective`. The transaction keeps those that valued a quantity, each once, in the order first used; others are ignored. A quantity of zero is worth nothing at every rate and needs none: what is left of its book is taken off.
- **No residual note** is made. The sum of values rounded one by one can differ from the rounded sum.
- The other fields are a transaction's.

It throws before anything is built, also when nothing differs:

- `RangeError`: no balances; an account twice with the same currency; a quantity in the books' currency; books of two currencies; `gain` among the accounts; two rates from one currency to one other; a rate from a currency to itself; a quantity that isn't zero and no rate for it (the message names the two currencies); a `gain` or a balance's `account` that is no [account name](ledger.md#account-names); and what `transaction()` throws it for in the other fields.
- `RoundingError`: a value that needs rounding, with the mode `'unnecessary'`.
- `TypeError`: a balance without `quantity` or `book`, which is what spreading an `undefined` from `carrying` leaves (some leg of the account has no [book](ledger.md#book-values)); a rate that isn't a `Rate`; a `rounding` that is no mode or policy, `null` among them; an unknown field; a value of a wrong type.

An unknown rounding mode is met, as elsewhere in ducat, only when there is something to round.

## What a revalued account holds

The account's balance **in the books' currency** holds the differences. Valuing the balance at the closing rate counts them twice: after the revaluation above, the account holds 100.00 USD and 3.00 EUR, and is worth 95.00 EUR, not 98.00.

```ts
import { money } from '@ducatjs/money';
import { convert, exchangeRate } from '@ducatjs/money/convert';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const books = journal({ book: 'EUR' });
books.post(
  transaction(
    [
      debit('assets:bank:usd', usd('100'), eur('92')),
      credit('equity:trading', usd('100'), eur('92')),
      debit('equity:trading', eur('92')),
      credit('assets:bank:eur', eur('92')),
    ],
    { id: 'buy', effective: '2026-03-02', recorded: '2026-03-02T09:00:00.000Z' },
  ),
);
books.post(
  transaction(
    [
      { account: 'assets:bank:usd', amount: eur('3'), revalues: 'USD' },
      credit('income:fx', eur('3')),
    ],
    { id: 'fx', effective: '2026-03-31', recorded: '2026-04-01T09:00:00.000Z' },
  ),
);

const held = books.balance('assets:bank:usd');
`${held.get('USD')} and ${held.get('EUR')}`; // → '100.00 USD and 3.00 EUR'
const valued = convert(held.get('USD')!, exchangeRate('USD', 'EUR', '0.95'));
valued.add(held.get('EUR')!); // → 98.00 EUR (wrong: the 3.00 is counted twice)

// what it is worth, as carried: the books of the foreign legs, and the amounts of the others
const worth = books
  .transactions()
  .filter((entry) => entry.pending === undefined)
  .flatMap((entry) => entry.legs)
  .filter((leg) => leg.account === 'assets:bank:usd')
  .reduce((sum, leg) => sum.add(leg.book ?? leg.amount), eur('0'));
worth; // → 95.00 EUR
```

That sum is right if every leg of the account in another currency has a `book`.

## Reverse it, or don't

A revaluation is left in place, or reversed with [`reversal`](ledger.md#reversal), which keeps `revalues`, on the first day of the next period. Both ways come to the same total gain once everything is sold, and split it differently between what was unrealised and what a sale realised: [how to do either](../how-to/keep-books.md#revalue-foreign-balances-at-the-end-of-a-month).

**Post the reversal right after the revaluation**, dated the next period's first day: until it is stored, `carrying` without `at` includes the unrealised part, and [`averageCost`](ledger.md#averagecost) gives some of it to a sale.

**Give the transaction a [key](ledger.md#post)** of the period and the number of the closing, `fx:2026-03:1`. Two processes can compute a revaluation at once: the second to post writes nothing, or is refused with reason `key` if its figures differ. After a late posting, `revalue` gives only what is left to add; post it under the next number, and reverse it too.
