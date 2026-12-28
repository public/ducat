# `@ducatjs/money/ledger/invoice`

Posting an [`Assessment`](levies.md#the-result) as one [ledger](ledger.md) transaction, for the seller or the buyer. It does no tax arithmetic and looks no rate up: [`assess`](levies.md#assess) computes the assessment. Every name, rate and figure here is an illustration, and nothing on this page says any rule, rate or rounding is a law, a practice or an accounting standard. **A billed tax is not settled** by a note of rounding: the tax is owed as billed.

**Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `invoice` would say too little. Its declarations import only the types of `/levies`, so importing this entry does not load the levy engine.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';
import { invoice } from '@ducatjs/money/ledger/invoice';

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
  effective: '2026-03-01',
})!;
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable 120.00 EUR', 'income:sales -100.00 EUR', 'liabilities:vat -20.00 EUR']
sale.residuals; // → undefined
```

## invoice

`invoice(assessment: Assessment, fields: InvoiceFields): Transaction | undefined`

<!-- doctest: skip (declarations) -->

```ts
invoice(assessment: Assessment, fields: InvoiceFields): Transaction | undefined;
interface InvoiceFields extends Omit<
  TransactionFields,
  'follows' | 'pending' | 'residuals' | 'rates'
> {
  as: 'seller' | 'buyer';
  party: string;
  net: string | Readonly<Record<string, string>>;
  levies: Readonly<Record<string, string>>;
  rounding: string;
}
```

As for a transaction, a field set to `undefined` counts as absent. The header fields are a [transaction's](ledger.md#transaction): `id` and `effective` are required, and `recorded`, `key`, `description` and `metadata` optional. `follows`, `pending`, `residuals`, `rates` and unknown fields are refused, also when there is nothing to post. `pending` is refused even where `transaction()` would have allowed it, since a hold has no notes. The fields are checked before `undefined` is returned.

- **`as`**: `'seller'` or `'buyer'`. A seller books what its customer owes; a buyer books what it owes its supplier. Every amount of the buyer's transaction is the seller's negated.
- **`party`**: the receivable (seller) or payable (buyer).
- **`net`**: one account for every line's net, or an object from each line's id to its account. With an object, the lines' `net` are summed per account, in the order the account first appears among the lines, by `Money`'s `add` (so the sum has the larger scale; two currencies on one account are a `CurrencyMismatchError`, a `TypeError`). A line with no entry is a `RangeError` naming its id, also when its net is zero.
- **`levies`**: an object from each levy's id to its account. Every total in `assessment.totals` needs an entry, also when its amount is zero, so a missing one shows on the first document and not on the first taxed one (`RangeError` naming the id). Extra entries are allowed and not read, so one map can serve many rules. `levies` is not one account for all levies.
- **`rounding`**: the account of the adjustment and of the notes of rounding. Required, also when there is nothing to post.

Both maps are read at their own properties only: an id such as `constructor` or `__proto__` works when the map has it as an own property, and an inherited one does not count. Each account the call reads is checked as [`accountName`](ledger.md#account-names) checks one, whatever its amount.

The assessment is read once per value and **its sums are trusted**: a hand-made assessment whose parts don't add up gives `transaction()`'s `UnbalancedTransactionError`. What is shape-checked is an object with: `lines` an array of objects with a string `id` and Money `net`; `totals` an array of objects with a string `id`, Money `amount` and [`ExactMoney`](exact.md) `residual`; `conversions` an array of objects with a `rate`; and Money `net`, `adjustment` and `payable`. The other fields of an `Assessment` (`rule`, `gross`, `lines[].netResidual`, `lines[].levies`, `lines[].gross`, `totals[].base`, `totals[].rate`, `totals[].exact` and the other fields of a conversion) are not looked at. An id may be empty here, since it is only used to find its account.

The legs of a sale, in this order, each left out when its amount is zero:

| leg       | account                              | amount                                             |
| --------- | ------------------------------------ | -------------------------------------------------- |
| party     | `party`                              | `payable`                                          |
| net       | each net account, in the order above | minus its sum of `net`                             |
| each levy | `levies[totals[i].id]`               | minus `totals[i].amount`, in the order of `totals` |
| rounding  | `rounding`                           | minus `adjustment`                                 |

A purchase has every amount negated. Two levies on one account each keep their leg, and no legs are merged by account: `party`, a net account, a levy's account and `rounding` may be the same account and each keeps its own leg. A negative levy, such as a withholding, and a credit note, the invoice with every amount and every quantity negated and the same rates, need nothing special: the credit note's transaction is the invoice's, leg for leg and note for note negated.

For each total whose `residual` is not zero there is a [residual note](ledger.md#residuals): `on` the levy's account, `account` the rounding account, and `amount` minus the residual for a sale and plus it for a purchase. A note stays when its levy's leg is zero, so a levy that rounds to nothing carries what it left out. Posted plus notes on a levy's account is the exact levy: `-exact` for a sale and `+exact` for a purchase. A billed tax is not settled by them. The note is never for `lines[].netResidual`: with inclusive prices the net's residual is not noted, as the design notes taxes only.

`rates` holds each rate of `assessment.conversions`, once, in the order of first use, as its `toJSON()` writes it. A rate without `toJSON()` is a `TypeError`, as in [`exchange`](ledger.md#exchange); each rate object's `toJSON()` is read once, though it appears in several conversions. Two rates with the same text are one; none is left out. A store given a transaction with residual notes or rates needs the feature `'residuals'` or `'rates'` in `supports` ([a database](ledger.md#a-database)).

- `rounding` equal to a levy's account whose total has a nonzero residual is `transaction()`'s `RangeError`; equal to a levy whose residual is zero, or to `party` or a net account, it is allowed.
- The legs have no [books](ledger.md#book-values), as `exchange`'s and `settlement`'s haven't. In books kept in another currency, `carrying` of these accounts is `undefined` until you add them, as [adding books to `exchange`](ledger.md#legs-that-settle-and-exchange-build) shows.
- `undefined` when there is neither a leg nor a note, as [`settle`](ledger.md#settle) returns `undefined`; every field is checked first. A transaction of notes alone is possible.
- **Imports are not covered**: this posts one counterparty, `party`, which owes `payable` for a sale and is owed it for a purchase. Duty owed to customs and the price owed to a supplier are separate postings; [the how-to](../how-to/post-an-invoice.md#imports) shows one by hand from `net`, `totals` and `adjustment`.

It throws:

- `UnbalancedTransactionError` (a `RangeError`): the legs don't sum to zero in every currency, as for a hand-made assessment whose parts disagree.
- `RangeError`: `as` another string; an account name that isn't one, including one in either map; no entry for a line's net or a total's levy; a `rate` from a currency to itself, or one whose `toJSON()` gives [a value no rate has](../explanation/ledger-design.md#the-rates-a-transaction-keeps); a Money of an unknown currency; a residual whose currency is unknown or whose fraction has a bad or zero denominator; `rounding` equal to the levy account of a total with a nonzero residual; an empty `id` or `key`; a date that isn't in its exact form or isn't a real day or time; any refusal of `transaction()`'s fields.
- `TypeError`: the fields aren't an object, or hold an unknown field, `follows`, `pending`, `residuals` or `rates`; `as` or an account name that isn't a string; `net` neither a string nor an object, or `levies` not an object; a map value that isn't a string; the assessment or a line, total or conversion not an object, or its arrays not arrays; a missing or wrong-shaped field of the assessment's shape above, such as a line's `net` or a total's `residual` that isn't Money or `ExactMoney` (those of a second installed copy of ducat included); a conversion's `rate` that isn't a `Rate`; two lines' nets summed in different currencies (a `CurrencyMismatchError`); any refusal of `transaction()`'s fields.
