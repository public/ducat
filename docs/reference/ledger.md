# `@ducatjs/money/ledger`

Transactions that balance in every currency. **Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `transaction` and `debit` would say too little.

Related: [the design](../explanation/ledger-design.md), which also describes what isn't built yet: a journal, accounts and balances, idempotency keys and reversals.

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

It is arithmetic and rules, not a system of record. It doesn't store anything, control who may post, or claim that the books meet any accounting standard or law.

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

### transactionFromJSON

`transactionFromJSON(json: unknown): Transaction`

Reads that form, as an object or a string, and applies every rule again. Each amount's scale comes from its string: the currency's exponent, or the decimals written (after any exponent) if more, so `'1.005'` EUR reads back. A leg coarser than the exponent reads back at the exponent, equal in value.

It throws `TypeError` for a value that is no object, a wrong shape or type, or an unknown field; `RangeError` for another `version` or a bad value; `SyntaxError` for a string that isn't JSON; and what [`money()`](money.md) throws for an amount that isn't a number. The version is looked at before any other field. A custom currency must be [defined](currencies.md) first.

## Account names

Non-empty segments joined by `:`, case-sensitive (`assets:bank:eur`), with no white space at either end of a segment. White space is what `String.prototype.trim` removes: ECMAScript's WhiteSpace and LineTerminator characters. That has U+FEFF and lacks U+0085.

## Types

- `Leg`: `account: string` and `amount: Money`. A positive amount is a debit, a negative one a credit.
- `TransactionFields`: `id` (the caller's), `effective` (`'YYYY-MM-DD'`, the day it counts in the books), and optionally `recorded` (`'YYYY-MM-DDTHH:mm:ss.sssZ'`, when the books learned of it), `description` and `metadata` (string values).
- `Transaction`: the fields and `legs`.
- `TransactionJSON`: the fields, `version: 1` and `legs` with their amounts as [`Money`'s JSON](money.md).
- `UnbalancedTransactionError`, a `RangeError`. `imbalances: readonly Money[]` holds each non-zero sum, in the order the currencies first appear among the legs, at the largest scale of that currency's legs. The message names them: `Unbalanced transaction: EUR 1.00, USD -0.50`.
