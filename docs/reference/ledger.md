# `@ducatjs/money/ledger`

Transactions that balance in every currency, and a journal that stores them and reports balances. **Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `transaction` and `debit` would say too little.

Related: [the design](../explanation/ledger-design.md), which also describes what isn't built yet: idempotency keys, reversals and more.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, transaction, transactionToJSON } from '@ducatjs/money/ledger';

const sale = transaction(
  [debit('assets:bank', money('100', 'EUR')), credit('income:sales', money('100', 'EUR'))],
  { id: 'inv-7', effective: '2026-03-01' },
);
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:bank 100.00 EUR', 'income:sales -100.00 EUR']
transactionToJSON(sale).version; // → 1
```

## What it doesn't do

It is arithmetic and rules, not a system of record. It is not a database: what `journal()` holds is gone when the program ends. It doesn't control who may post, or claim that the books meet any accounting standard or law.

## Functions

### debit and credit

`debit(account: string, amount: Money): Leg`

`credit(account: string, amount: Money): Leg`

A leg with one signed amount: `debit` keeps the positive `amount`, `credit` negates it. They throw `RangeError` for a zero or negative amount or an [invalid account name](#account-names), and `TypeError` for what isn't Money or a string.

### transaction

`transaction(legs: readonly Leg[], fields: TransactionFields): Transaction`

The legs and fields as one transaction, or an error:

- `UnbalancedTransactionError` unless the amounts of each currency sum to zero. Legs of different scales are summed exactly.
- `RangeError`: no legs, a zero amount, an invalid account name, an empty `id`, or a date that isn't in its exact form or isn't a real day and time (`2026-02-30`, `24:00`, a second of 60).
- `TypeError`: an unknown field, an amount that isn't Money (a second installed copy of ducat included), or a wrong type, `null` included.

When a value breaks several rules, which error is thrown isn't promised; the sums are checked last.

The result is a copy, frozen at every depth, its `Money` too: changing what was passed in changes nothing, and the caller's `Money` stays unfrozen.

A field set to `undefined` counts as absent. An unknown field is any other enumerable name, own or inherited, of the fields or a leg, except one that is only inherited from `Object.prototype`. `metadata` must be a plain object (or one with no prototype): a `Map` or a class instance throws `TypeError`. Its own enumerable string keys are copied, `__proto__` among them. A `description` of `''` and a `metadata` of `{}` are left out.

### transactionToJSON

`transactionToJSON(t: Transaction): TransactionJSON`

The JSON form, `version: 1`, with absent fields left out. It applies the rules of `transaction()` to `t` first, so a value built by hand is refused rather than written in part.

```json
{
  "version": 1,
  "id": "inv-7",
  "effective": "2026-03-01",
  "legs": [
    { "account": "assets:bank", "amount": { "amount": "100.00", "currency": "EUR" } },
    { "account": "income:sales", "amount": { "amount": "-100.00", "currency": "EUR" } }
  ]
}
```

**Version 1 stays readable**: every later release of ducat reads a version 1 transaction. A later release may add optional fields and values to it, which an older one refuses rather than reads in part.

**Store only this form.** `JSON.stringify(t)` writes the transaction's fields and no `version`, so `transactionFromJSON` refuses it:

```ts
import { money } from '@ducatjs/money';
import {
  credit,
  debit,
  transaction,
  transactionFromJSON,
  transactionToJSON,
} from '@ducatjs/money/ledger';

const fee = transaction(
  [debit('expenses:fees', money('2', 'EUR')), credit('assets:bank', money('2', 'EUR'))],
  { id: 'fee-1', effective: '2026-03-01' },
);
const readBack = (text: string) => {
  try {
    return transactionFromJSON(text).id;
  } catch (error) {
    return (error as Error).message;
  }
};
readBack(JSON.stringify(transactionToJSON(fee))); // → 'fee-1'
readBack(JSON.stringify(fee)); // → 'version must be a number'
```

### transactionFromJSON

`transactionFromJSON(json: unknown): Transaction`

Reads that form, as an object or a string, and applies every rule again. Each amount's scale comes from its string: the currency's exponent, or the decimals written (after any exponent) if more, so `'1.005'` EUR reads back. A leg coarser than the exponent reads back at the exponent, equal in value.

It throws `TypeError` for a value that is no object, a wrong shape or type, or an unknown field; `RangeError` for another `version` or a bad value; `SyntaxError` for a string that isn't JSON; and what [`money()`](money.md) throws for an amount that isn't a number. The version is looked at before any other field. A custom currency must be [defined](currencies.md) first.

## The journal

`journal(options?: { chart?, history? }): Journal`

The books in memory: synchronous, and gone when the program ends. It stores transactions that carry `recorded` (ducat reads no clock) and derives balances from them.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal({ chart: { till: { type: 'asset' } } });
const sale = transaction(
  [debit('till', money('12', 'EUR')), credit('income:sales', money('12', 'EUR'))],
  { id: 'sale-1', effective: '2026-03-01', recorded: '2026-03-01T09:30:00.000Z' },
);
books.post(sale).duplicate; // → false
books.post(sale).duplicate; // → true (a retry: nothing is written)
books.balance('till').get('EUR'); // → 12.00 EUR
books.balance('income').get('EUR'); // → 12.00 EUR (income is credit-normal)
books.trialBalance().totals.map((total) => `${total.debit} = ${total.credit}`); // → ['12.00 EUR = 12.00 EUR']
```

### The chart

A chart types accounts by prefix: `'asset' | 'liability' | 'equity' | 'income' | 'expense'`. It starts with `assets`, `liabilities`, `equity`, `income` and `expenses`; yours are added, and one of the same name replaces that one only. The longest prefix of whole segments wins: `assets:bank` types `assets:bank:eur` and not `assets:banking`. An account no prefix types can't be posted to, so a misspelt `asset:bank` doesn't open a second set of books.

An entry is `{ type }` and nothing else. A missing or non-string `type`, an unknown field, an entry that is no object, or a `chart` that isn't a plain object is a `TypeError`; an unknown type or an invalid name is a `RangeError`. An entry set to `undefined` is absent. The chart is copied.

### post

`post(t: Transaction): { transaction: Transaction; duplicate: boolean }`

`post` applies every rule of `transaction()` to `t`, so a value built by hand is checked too, and stores its own frozen copy. Then, in this order:

1. **A transaction with the same id is stored.** With the same content, that stored transaction is returned with `duplicate: true`, and nothing is written, whatever `recorded` says now; use the one returned. With other content, `LedgerConflictError`, `key`. Content is every field but `id` and `recorded`: legs in order, by account, currency and value (1.5 EUR is 1.50 EUR), and metadata as a set of pairs. Send a retry again as it was; don't compute it again.
2. `recorded` is missing: `RangeError`. It is before the last stored one: `LedgerConflictError`, `recorded`. An equal one is accepted. So once something recorded after a time T is stored, the books as recorded at T never change; up to then, another transaction recorded at T can still join them. `effective` has no such order.
3. A leg's account has no type: `LedgerConflictError`, `account`.

A refused post writes nothing. `LedgerConflictError` is an `Error` with a `reason`: `'key'`, `'recorded'` or `'account'`. Later releases may add reasons, so handle one you don't know.

### Reading the books

- `get(key)` and `byId(id)`: the stored transaction, or `undefined`. The key is the id in this release.
- `transactions()`: a frozen list, in the order stored. `lastRecorded()`: the last one's `recorded`, or `undefined`.
- `balance(account, at?)`: a [`MoneyBag`](convert.md) of the account and everything under it, in the account's **normal sign**: debits less credits for assets and expenses, credits less debits for the rest. An invalid or untyped account is a `RangeError`; the account, its form and then its type, is checked before `at`; a typed one without legs gives an empty bag. Currencies are in the order they first appear among the legs summed, a zero total stays in, and each total has the largest scale summed.
- `trialBalance(at?)`: `rows` of `account`, `currency`, `debit` and `credit`, one per account and currency with legs, not rolled up, sorted by account and then currency in code-unit order (not the locale's). The net is in one column, never negative, and the other is zero. `totals` has per currency the two sums, which are equal.

`at` is `{ effective?: 'YYYY-MM-DD', recorded?: 'YYYY-MM-DDTHH:mm:ss.sssZ' }`: each bound given includes the transactions dated on or before it. So `recorded` shows the books as they stood then. A value in another form is a `RangeError`; a wrong type or an unknown field is a `TypeError`.

A balance is a `MoneyBag`, so it converts to one currency as any bag does:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate, rateTable } from '@ducatjs/money/convert';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal();
const recorded = '2026-03-01T09:00:00.000Z';
for (const [id, amount] of [
  ['a', money('100', 'EUR')],
  ['b', money('50', 'USD')],
] as const) {
  books.post(
    transaction([debit('assets:bank', amount), credit('equity', amount)], {
      id,
      effective: '2026-03-01',
      recorded,
    }),
  );
}
const rates = rateTable([exchangeRate('USD', 'EUR', '0.9')]);
books.balance('assets').total('EUR', rates, 'halfEven'); // → 145.00 EUR
```

### Replay

`journal({ chart, history: books.transactions() })` posts each transaction of `history` in order, by the same rules, and gives the same transactions and reports. A repeated id is a retry. It throws what `post` throws, and `TypeError` for a `history` that isn't an array.

### Cost

`post` takes time in proportion to the transaction alone. `balance` and `trialBalance` read every stored leg on each call, and `transactions()` copies the list. ducat keeps no running totals: keep the figure if you ask for it often.

## Account names

Non-empty segments joined by `:`, case-sensitive (`assets:bank:eur`), with no white space at either end of a segment. White space is what `String.prototype.trim` removes: ECMAScript's WhiteSpace and LineTerminator characters. That has U+FEFF and lacks U+0085.

## Types

- `Leg`: `account: string` and `amount: Money`. A positive amount is a debit, a negative one a credit.
- `TransactionFields`: `id` (the caller's), `effective` (`'YYYY-MM-DD'`, the day it counts in the books), and optionally `recorded` (`'YYYY-MM-DDTHH:mm:ss.sssZ'`, when the books learned of it), `description` and `metadata` (string values).
- `Transaction`: the fields and `legs`.
- `TransactionJSON`: the fields, `version: 1` and `legs` with their amounts as [`Money`'s JSON](money.md).
- `AccountType`, `Journal` and `TrialBalance`: as above.
- `LedgerConflictError`, an `Error`, with `reason: 'key' | 'recorded' | 'account'`.
- `UnbalancedTransactionError`, a `RangeError`. `imbalances: readonly Money[]` holds each non-zero sum, in the order the currencies first appear among the legs, at the largest scale of that currency's legs. The message names them: `Unbalanced transaction: EUR 1.00, USD -0.50`.
