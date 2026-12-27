# `@ducatjs/money/ledger`

Transactions that balance in every currency, a journal that stores them and reports balances, idempotency keys, reversals, holds with their captures, voids and expiries, floors on what is available, notes of what rounding left out with their settlement, exchange between currencies, book values with average cost, and the check a database makes before it writes. **Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `transaction` and `debit` would say too little.

Related: [keep books](../how-to/keep-books.md), [revaluation](ledger-revalue.md), [reconciliation](ledger-reconcile.md), and [the design](../explanation/ledger-design.md), which also describes what isn't built yet.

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

The books are kept per currency code. Shares, points and other commodities are codes you register with [`defineCurrency`](money.md), in the one list the whole program uses: an ISO 4217 code can't be redefined, and a code registered twice with the same number of decimals is one currency, so two commodities under it would be added together. [How to track shares, crypto and points](../how-to/track-shares-crypto-and-points.md) buys, sells and values them.

## Functions

### debit and credit

`debit(account: string, amount: Money, book?: Money): Leg`

`credit(account: string, amount: Money, book?: Money): Leg`

A leg with one signed amount: `debit` keeps the positive `amount`, `credit` negates it. They take the [`book`](#book-values) the same way, positive or zero, and `credit` negates it too. They throw `RangeError` for a zero or negative amount, a negative book, a book in the amount's currency or an [invalid account name](#account-names), and `TypeError` for what isn't Money or a string.

### transaction

`transaction(legs: readonly Leg[], fields: TransactionFields): Transaction`

The legs and fields, [`residuals`](#residuals) and [`rates`](#rates) among them, as one transaction, or an error:

- `UnbalancedTransactionError` unless the amounts of each currency sum to zero, and then, with [book values](#book-values), unless the books do. Legs of different scales are summed exactly.
- `RangeError`: neither a leg nor a residual (but for a [void or expiry](#holds), which has neither), a [hold or what resolves one](#holds) that breaks its rules, a leg or residual of zero, a leg that is [both an output and a spend, an empty spent id or two legs spending one output](#outputs), a [book that breaks the rules of books](#book-values), a residual whose `on` is its `account` or whose currency is unknown, an invalid account name, an empty `id` or `key`, a `follows` of another `kind` than `'reverses'`, `'captures'`, `'voids'` or `'expires'` or with an empty `id`, [`rates`](#rates) beside a `follows` of `'reverses'`, or a date that isn't in its exact form or isn't a real day and time (`2026-02-30`, `24:00`, a second of 60).
- `TypeError`: an unknown field, a leg's amount or book that isn't Money or a residual's that isn't an [`ExactMoney`](exact.md) (those of a second installed copy of ducat included), or a wrong type, `null` included.

When a value breaks several rules, which error is thrown isn't promised; the sums are checked after what each leg and field may be, the amounts before the books.

The result is a copy, frozen at every depth, its `Money` and `ExactMoney` too: changing what was passed in changes nothing, and the caller's amounts stay unfrozen.

A field set to `undefined` counts as absent. An unknown field is any other enumerable name, own or inherited, of the fields, a leg, a residual, `follows`, `pending` or a [rate](#rates), except one that is only inherited from `Object.prototype`. `metadata` and `pending` must each be a plain object (or one with no prototype): a `Map` or a class instance throws `TypeError`. The own enumerable string keys of `metadata` are copied, `__proto__` among them; `pending` has no field but `expires`. A `description` of `''`, a `metadata` of `{}`, and `residuals` or `rates` of `[]` are left out.

`follows` is `{ kind, id }` and nothing else: [`reversal`](#reversal) writes `'reverses'`, and you write the three kinds that [resolve a hold](#holds).

### reversal

`reversal(t: Transaction, fields: Omit<TransactionFields, 'follows' | 'pending' | 'residuals' | 'rates'>): Transaction`

The transaction that undoes `t`: its legs, their [books](#book-values) and its residuals negated, in order, [what was made now spent and what was spent made](#outputs), with `follows: { kind: 'reverses', id: t.id }`. Nothing is edited or deleted: you post it beside `t`. It applies the rules of a transaction to `t` and to the result, and takes nothing else from `t`: `key`, `recorded`, `description` and `metadata` are those you give. `fields` with a `follows`, `pending`, `residuals` or `rates` is a `TypeError`. A [hold, void or expiry](#holds) as `t` is a `RangeError`: void the hold instead. A capture can be reversed. A reversal has no `rates`, whatever `t` has: it undoes a conversion and makes none, and `follows` names the original.

It only builds. **A reversal whose `effective` is before `t`'s is built, and refused when it is posted** (`follows`): the books would show the undoing of something not yet there. On the same date, the pair drops out of every balance by effective date; a later date shows that `t` stood until then. ducat doesn't know which periods are closed. To move a wrong date, reverse on that date and post again.

### transactionToJSON

`transactionToJSON(t: Transaction): TransactionJSON`

The JSON form, `version: 1`, with absent fields left out; `legs` is always written, `[]` too. It applies the rules of `transaction()` to `t` first, so a value built by hand is refused rather than written in part.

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

Residuals are written after the legs, each amount as the exact value in major units, `'numerator/denominator'`, in lowest terms with a positive denominator:

```json
{
  "version": 1,
  "id": "day-1",
  "effective": "2026-03-01",
  "legs": [],
  "residuals": [
    {
      "account": "income:interest",
      "on": "assets:receivable",
      "amount": { "amount": "1/7300", "currency": "EUR" }
    }
  ]
}
```

[`rates`](#rates) follow the residuals, only when there are any. An older ducat, which doesn't know `residuals` or `rates`, refuses such a file (`TypeError`, an unknown field) rather than reading it without them.

**Version 1 stays readable**: every later release of ducat reads a version 1 transaction. A later release may add optional fields and values to it, which an older one refuses rather than reads in part.

**Store only this form.** `JSON.stringify(t)` writes the transaction's fields and no `version`, so `transactionFromJSON` refuses it, and it throws `TypeError` for a transaction with residuals, since an `ExactMoney` has no JSON form of its own:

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

A leg's [`book`](#book-values) is read as its amount is. [`revalues`](#legs-that-revalue) follows a leg's amount, only where there is one, in version 1 still; a release without revaluation refuses such a file for the unknown field. A residual's amount is read only as an optional minus, digits, `/`, digits, neither with a leading zero: another string, or a denominator of zero, is a `RangeError`. One not in lowest terms reads as its value (`'2/4'` as `'1/2'`).

It throws `TypeError` for a value that is no object, a wrong shape or type, or an unknown field; `RangeError` for another `version` or a bad value; `SyntaxError` for a string that isn't JSON; and what [`money()`](money.md) throws for an amount that isn't a number. The version is looked at before any other field. A custom currency must be [defined](currencies.md) first.

## Residuals

A residual is what rounding left out of a leg, `exact - posted`, as an [`ExactMoney`](exact.md). It is not money, so it is never a leg: it is a note beside the legs, which takes no part in the zero rule, a balance or a trial balance.

<!-- doctest: skip (declaration) -->

```ts
interface Residual {
  account: string; // where a settlement of it goes, such as a rounding or income account
  on: string; // the account whose leg was rounded
  amount: ExactMoney; // exact - posted, debit-positive; not zero
}
```

For each `on` and currency, **posted + carried = exact**, where _carried_ is the sum of the notes, kept per `on`, `account` and currency. **A residual is debit-positive: the note of a debit is `residual`, that of a credit `residual.negate()`**, `residual` being what [`roundWithResidual`](exact.md) returns for the figure of the leg. `on` needs no leg, since an amount can round to nothing, so a transaction may have notes and no legs. A transaction may hold several notes of one pair and currency.

### Who notes what

When one rounding makes two legs, the note goes on the leg that was not really held.

**A conversion**, on the trading account: the bank holds exactly what it was paid. [`exchange`](#exchange) does this for you; by hand it is:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exact } from '@ducatjs/money/exact';
import { credit, debit, transaction } from '@ducatjs/money/ledger';

const rate = exchangeRate('EUR', 'USD', '1.08373'); // an illustration
const bought = exact(money('100', 'EUR')).convert(rate).roundWithResidual();
bought.value; // → 108.37 USD
const trade = transaction(
  [
    debit('assets:bank:usd', bought.value),
    credit('equity:trading', bought.value),
    debit('equity:trading', money('100', 'EUR')),
    credit('assets:bank:eur', money('100', 'EUR')),
  ],
  {
    id: 'fx-1',
    effective: '2026-03-01',
    residuals: [
      { on: 'equity:trading', account: 'income:rounding', amount: bought.residual.negate() },
    ],
  },
);
trade.residuals?.map((note) => String(note.amount)); // → ['-3/1000 USD']
```

**A tax**, on the tax account: a credit, so the residual negated. It is for the record: a billed tax is owed as billed, and is not settled.

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const price = money('9.95', 'CHF');
const tax = exact(price).percentage('8.1').roundWithResidual(); // the rate is an illustration
const books = journal();
for (const id of ['sale-1', 'sale-2', 'sale-3']) {
  books.post(
    transaction(
      [
        debit('assets:receivable', price.add(tax.value)),
        credit('income:sales', price),
        credit('liabilities:tax', tax.value),
      ],
      {
        id,
        effective: '2026-03-01',
        recorded: '2026-03-01T09:00:00.000Z',
        residuals: [
          { on: 'liabilities:tax', account: 'income:rounding', amount: tax.residual.negate() },
        ],
      },
    ),
  );
}
books.balance('liabilities:tax').get('CHF'); // → 2.43 CHF
books.carried('liabilities:tax', 'income:rounding', 'CHF'); // → 243/20000 CHF
```

**Interest**, on the receivable: what the contract accrues is the exact figure, not the posted one. Here 5% a year on 1,000 EUR, over a 365-day year, is posted daily for 30 days and then [settled](#settle):

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';
import { credit, debit, journal, settle, transaction } from '@ducatjs/money/ledger';

const on = 'assets:receivable';
const account = 'income:interest';
const recorded = '2026-04-01T09:00:00.000Z';
const day = exact(money('1000', 'EUR')).percentage('5').divide(365).roundWithResidual();
day.value; // → 0.14 EUR
day.residual; // → -11/3650 EUR

const books = journal();
for (let n = 1; n <= 30; n++) {
  books.post(
    transaction([debit(on, day.value), credit(account, day.value)], {
      id: `interest-${n}`,
      effective: `2026-03-${String(n).padStart(2, '0')}`,
      recorded,
      residuals: [{ on, account, amount: day.residual }],
    }),
  );
}
const carried = books.carried(on, account, 'EUR');
carried; // → -33/365 EUR

const settlement = settle({
  carried,
  on,
  account,
  id: 'settle-3',
  effective: '2026-03-31',
  recorded,
});
if (settlement !== undefined) {
  books.post(settlement.transaction, settlement.expect);
}
books.balance(on).get('EUR'); // → 4.11 EUR (30 × 0.14 - 0.09; exactly 30 days are 4.1095…)
books.carried(on, account, 'EUR'); // → -3/7300 EUR
```

**A day that posts nothing** is a note alone. 5% a year on 1.00 EUR is less than a cent a day:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';
import { transaction } from '@ducatjs/money/ledger';

const day = exact(money('1', 'EUR')).percentage('5').divide(365).roundWithResidual();
day.value; // → 0.00 EUR
const accrual = transaction([], {
  id: 'interest-1',
  effective: '2026-03-01',
  residuals: [{ on: 'assets:receivable', account: 'income:interest', amount: day.residual }],
});
accrual.residuals?.map((note) => String(note.amount)); // → ['1/7300 EUR']
day.residual.multiply(73).round('trunc'); // → 0.01 EUR (73 such days settle as a cent)
```

**A split** notes nothing: what is left over is whole money, and an ordinary leg. Truncate each share and post the rest to the account you choose:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const total = money('100', 'EUR');
const parts = [3, 3, 1].map((weight) => exact(total).multiply(weight).divide(7).round('trunc'));
parts.map(String); // → ['42.85 EUR', '42.85 EUR', '14.28 EUR']
parts.reduce((left, part) => left.subtract(part), total); // → 0.02 EUR (the leg of the rest)
```

### settle

`settle(fields: SettlementFields): { transaction: Transaction; expect: Expectations } | undefined`

Posts what has piled up. `fields` are `carried` (an `ExactMoney`, as `journal.carried` gives it), `on`, `account`, and those of a transaction but `follows`, `pending`, `residuals` and `rates`. With `w` the whole minor units of `carried`, toward zero, at the currency's exponent, the transaction has a leg of `w` on `on` and one of `-w` on `account`, and a note of `-w` on `on` and `account`. So posted + carried doesn't change, and less than one minor unit stays carried.

It returns `undefined` if `w` is zero: there is nothing to post, as a monthly run over many accounts often finds. Every field is checked before that, so a wrong one throws then too (`TypeError` or `RangeError`, `on` equal to `account` included).

**Post `transaction` with `expect`**: it is then stored only if what is carried is still the amount the settlement was computed from, so two of them can't post it twice. Send a retry as it was: a settlement computed again after the first one was stored has other figures, or nothing to post.

**You choose what to settle.** Accruals and conversion differences can be; a billed tax is not one, since 2.43 invoiced is 2.43 owed.

### Expectations

`{ carried?: readonly { on, account, amount: ExactMoney }[] }`, the second argument of `post` and `commit`: what must still be carried, before the transaction is written, for it to be stored. An `amount` may be zero. Two entries for one pair and currency are a `RangeError`; an unknown field is a `TypeError`; `undefined`, `{}` and `{ carried: [] }` expect nothing. A wrong type is a `TypeError`; an invalid account name or an unknown currency is a `RangeError`. The accounts named must be typed by the chart (`post` and `checkCommit` refuse one that isn't with `account`). An amount that differs in value refuses the transaction with a `LedgerConflictError` of reason `carried`.

## Holds

A hold reserves money that hasn't moved yet: a card authorisation, an order not yet shipped. It is a balanced transaction with `pending: { expires? }`, stored and **not posted**, and another transaction then resolves it, once: a capture posts it or a part of it (a hold of [outputs](#outputs) only whole), a void or an expiry releases it. There are no builders of their own:

| you want to    | `transaction(legs, { …, follows })`                                    |
| -------------- | ---------------------------------------------------------------------- |
| hold           | legs, with `pending: {}` or `pending: { expires }` and no `follows`    |
| capture it all | `hold.legs`, `follows: { kind: 'captures', id: hold.id }`              |
| capture a part | smaller legs, the same `follows`; not for [outputs](#outputs)          |
| give it up     | `[]`, `follows: { kind: 'voids', id: hold.id }`                        |
| expire it      | `[]`, `follows: { kind: 'expires', id: hold.id }`, once it has expired |

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal();
const eur = (n: string) => money(n, 'EUR');
const date = { effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' };
const move = (to: string, from: string, amount: string) => [
  debit(to, eur(amount)),
  credit(from, eur(amount)),
];
books.post(transaction(move('assets:bank', 'income:sales', '100'), { id: 'sale', ...date }));

const hold = transaction(move('expenses:hotel', 'assets:bank', '30'), {
  id: 'auth-1',
  ...date,
  pending: { expires: '2026-03-08T09:00:00.000Z' },
});
books.post(hold);
books.balance('assets:bank').get('EUR'); // → 100.00 EUR (nothing has moved)
books.available('assets:bank').get('EUR'); // → 70.00 EUR
books.holds().map((open) => open.id); // → ['auth-1']

books.post(
  transaction(move('expenses:hotel', 'assets:bank', '25'), {
    id: 'cap-1',
    ...date,
    follows: { kind: 'captures', id: 'auth-1' },
  }),
);
books.balance('assets:bank').get('EUR'); // → 75.00 EUR
books.available('assets:bank').get('EUR'); // → 75.00 EUR (the other 5.00 is released)

books.post(transaction(hold.legs, { id: 'auth-2', ...date, pending: {} }));
books.post(transaction([], { id: 'void-2', ...date, follows: { kind: 'voids', id: 'auth-2' } }));
books.holds(); // → []
```

**The rules of a hold and of what resolves it**, which `transaction()` applies (`RangeError`):

- A hold has legs, no residuals and no `follows`. It may have `rates`: they record what the reserve was reckoned with. `pending` is `{}` or `{ expires }`, an instant in the form of `recorded`, and with both it is later than `recorded`. A `pending` that is no plain object, an unknown field of it or an `expires` that is no string is a `TypeError`.
- A void or an expiry has no legs, no residuals and no `rates`.
- A capture of a hold with an output or a spend has [exactly its legs](#outputs).
- A capture has a leg: residuals alone are refused, since taking nothing is a void. It may have residuals and `rates` of its own.

**What a journal or store refuses**, each with reason `follows` and a message that names the cause:

- the hold isn't stored, or what is named isn't a hold;
- it already has a capture, void or expiry;
- the new transaction is effective before the hold;
- a capture takes more than the hold has of an (account, currency, side), totals compared, or has one the hold lacks;
- a capture is `recorded` at or after `expires`;
- an expiry of a hold without `expires`, or `recorded` before it;
- a reversal of a hold, void or expiry.

A void is allowed at any time, after `expires` too. A capture can be [reversed](#reversal), and its hold stays resolved. One capture per hold is a choice: for several shipments, place one hold for each, or capture the first and hold the rest again. Between those two the released money is free, so the second hold can be refused.

**Nothing happens by itself.** ducat reads no clock, so a hold that has expired **keeps reserving** until you post its expiry (or a void). `books.holds()` lists the expired ones with the rest: that is where you find what to expire.

**Balances leave holds out altogether**: `balance`, `trialBalance` and `carried` take no account of them, and a hold adds no row and no currency. `transactions()` does include holds, voids and expiries, so whoever sums it, or a table of legs, must leave out those with `pending`.

### available

`journal().available(account: string): MoneyBag`

The [balance](#reading-the-books) of `account` less the amounts of the open holds' legs that **lower** it: those against the normal side of the account you ask for, on it or under it. So a credit of an asset counts, and a debit of one doesn't: what a hold would bring in is not there yet. Legs that [revalue](#legs-that-revalue) move no money and are left out, of the balance and of its currencies.

Each lowering leg counts in full, also when the same hold raises the account or one under it, because a capture may take the one without the other. So a hold that moves money from `assets:bank` to `assets:savings` lowers what is available in `assets`, though its capture leaves that balance as it was.

It takes no date: every posted transaction counts, one dated in the future too (make a hold of money you can't spend yet), and every open hold. Currencies are those of the balance without the legs that revalue, then those only lowering holds bring, in the order stored. An account is refused as `balance` refuses it.

### holds

`journal().holds(at?): readonly Transaction[]`

The open holds, expired ones included, in the order stored, as a new frozen array. With [`at`](#reading-the-books), those that `at` includes and whose capture, void or expiry it doesn't.

## Outputs

An output is a leg that can be spent **once, as a whole**: a voucher, a coin, a lot of points. A leg makes one with `output`, and spends one with `spends`. [`@ducatjs/money/ledger/utxo`](ledger-utxo.md) builds such legs and chooses what to spend; the rules here are the journal's, and hold without it.

- `output: { metadata? }` makes an output of the leg. `spends: { id, metadata? }` spends the output `id`. A leg with both is a `RangeError`, as is an empty `id` and two legs of one transaction that spend one id. An unknown field or a wrong type in either is a `TypeError`. Their `metadata` is strings in a plain object, as a transaction's, and `{}` is the same as none; `output: {}` is an output without metadata.
- An output's id is `${transaction.id}:${leg index}`, of the stored transaction. The index is what follows the last `:`, so an id may hold colons.
- Such legs take part in the zero rule like any other: **change** is another output, and a **fee** is an ordinary leg that you write. Nothing is implied by a difference.

**Accounts of outputs** are those a [chart](#the-chart) entry with `outputs: true` covers. They take only legs that make or spend outputs, and no other account takes one. **An output has its account's normal sign**: a voucher you owe is a credit on a liability. So such an account never goes below zero, though a balance of a parent of it may: a chart can put `outputs: false` on a prefix under it, and the ordinary legs there count in the parent's balance. A [residual](#residuals) can't be `on` or go to one, since it could never be settled there. Each of these is refused with reason `account`. An account that already has ordinary legs can't become one of outputs, since a [replay](#replay) would refuse those: use a new name. `checkCommit` is given one transaction and can't see the older legs: a store that changes its chart checks that itself.

**A spend is checked against the stored output**, and refused with `LedgerConflictError`, reason `output`, and a message that names the id and why:

- no such output is stored;
- it is spent already;
- a hold locks it;
- the leg names another account than the output's, another amount than exactly its negation (currency and value; the scale doesn't matter), another [`book`](#book-values) than the output's negated (one where the output has none, or none where it has one, included), or other metadata;
- the transaction is effective before the one that made the output, so that no balance by effective date of an account of outputs is below zero.

**Holds.** What a [hold](#holds) spends is **locked** until its capture, void or expiry: it can't be spent or locked again, and still counts in the balance. What a hold would make doesn't exist until it is captured, and then has the capture's id. **The capture of a hold with an output or a spend has exactly the hold's legs, in order** (reason `follows`); it may add residuals and `rates`. For another amount, void the hold and post anew.

**Reversal.** [`reversal`](#reversal) turns each output into a spend of it, and each spend into an output of the same amount, book and metadata, which has **a new id**. It is refused (`output`) if something the transaction made is spent or locked. So **once a spend has been reversed, the transaction that made the original output can't be reversed any more**: that output stays spent, and the restored one has another id. Spend the restored one in an ordinary transaction instead.

**JSON and retries.** `output` or `spends` follows a leg's `amount` in the JSON, only where there is one, in version 1; a release without outputs refuses such a file for the unknown field. Both are part of a retry's [content](#post), their metadata as a set of pairs.

### unspent

`journal().unspent(account: string, currency?: string): readonly Output[]`

The outputs of `account` and everything under it that are neither spent nor locked, in the order stored (by transaction, then leg): a new frozen list of frozen [`Output`s](ledger-utxo.md). One that a void or an expiry unlocks is back in its old place. The account is refused as [`balance`](#reading-the-books) refuses it, and an unknown currency is a `RangeError`, a non-string a `TypeError`.

For one account of outputs with no ordinary account under it, `balance` is the sum of its unspent and locked outputs, and [`available`](#available) the sum of the unspent ones. Both include everything under the account, so where the chart puts `outputs: false` under it, they also count the ordinary legs there. A floor there is a minimum of unspent outputs to keep.

### Converting outputs

[`exchange`](#exchange) makes ordinary legs, so an account of outputs refuses what it returns. Write the same legs with a spend and an output, and the note on the trading account. The rate is an illustration.

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';
import { exchangeRate } from '@ducatjs/money/convert';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { output, spend } from '@ducatjs/money/ledger/utxo';

const books = journal({ chart: { 'assets:wallet': { outputs: true } } });
const at = { effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' };
const eur = money('100', 'EUR');
books.post(
  transaction([output(debit('assets:wallet', eur)), credit('equity:capital', eur)], {
    id: 'in',
    ...at,
  }),
);

const rate = exchangeRate('EUR', 'USD', '1.083712');
const { value, residual } = exact(eur).convert(rate).roundWithResidual();
books.post(
  spend(
    books.unspent('assets:wallet', 'EUR'),
    [
      debit('equity:trading:EUR-USD', eur),
      credit('equity:trading:EUR-USD', value),
      output(debit('assets:wallet', value)),
    ],
    {
      id: 'fx',
      ...at,
      residuals: [
        { on: 'equity:trading:EUR-USD', account: 'income:rounding', amount: residual.negate() },
      ],
      rates: [rate.toJSON()],
    },
  ),
);
books.unspent('assets:wallet').map((o) => `${o.id} ${o.amount}`); // → ['fx:3 108.37 USD']
```

## Book values

Books in a reporting currency need to know what a foreign balance cost there. A leg may say it: `book`, what its amount is carried at, as Money in the books' currency. `journal({ book: 'EUR' })` names that currency, `journal().carrying()` sums what an account carries, and `averageCost` gives the cost of a part of it. **`book` is** your figure: ducat checks its sign and that the books sum to zero, not that it is right. **It is not** a claim that the books satisfy an accounting standard. Every name, rate and figure here is an illustration.

```ts
import { money } from '@ducatjs/money';
import { averageCost, credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const at = { effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' };
const books = journal({ book: 'EUR' });

// 68 USD bought for 60 EUR: both legs in USD have the book, the legs in EUR none
books.post(
  transaction(
    [
      debit('assets:bank:usd', usd('68'), eur('60')),
      credit('equity:trading', usd('68'), eur('60')),
      debit('equity:trading', eur('60')),
      credit('assets:bank:eur', eur('60')),
    ],
    { id: 'buy', ...at },
  ),
);
const held = books.carrying('assets:bank:usd', 'USD')!;
`${held.quantity} at ${held.book}`; // → '68.00 USD at 60.00 EUR'

// 14 of them sold for 13 EUR: they leave at what they cost, not at what they fetched
const cost = averageCost(held, usd('14'));
cost; // → 12.35 EUR
books.post(
  transaction(
    [
      credit('assets:bank:usd', usd('14'), cost),
      debit('equity:trading', usd('14'), cost),
      debit('assets:bank:eur', eur('13')),
      credit('equity:trading', eur('13')),
    ],
    { id: 'sell', ...at },
  ),
);
books.carrying('assets:bank:usd', 'USD')!.book; // → 47.65 EUR
books.balance('assets:bank:usd').get('USD'); // → 54.00 USD
```

### The rules of books

A transaction where any leg has a `book`, or [revalues](#legs-that-revalue) a currency, is one with books, in the currency of those books or of that leg's amount, and then:

- every leg in another currency has a `book`, **of the sign of its amount or zero** (a small part of a lot rounds to 0.00);
- a leg in the books' currency has none: its amount is its own book;
- all books are in one currency;
- the books sum to zero. With the zero rule, which holds as before, that is the same as books plus amounts in the books' currency summing to zero.

Each breach is a `RangeError`; the last is an `UnbalancedTransactionError` whose `imbalances` holds that one sum, at the largest scale of the books, with the message `Unbalanced book values: EUR 1.00`. So buying a foreign currency passes through a [trading account](#exchange-1), as above: its leg in the foreign currency carries the other book. A transaction without any `book` is allowed, whatever its currencies. Notes don't count. A book that isn't Money is a `TypeError`.

**Outputs keep their book** ([outputs](#outputs)), and a spend negates it. So an output in another currency than the books', made without a book, can only be spent by a transaction without books: give the book when you make it. One in the books' currency never has a book, and is spent with books or without.

`transaction()` doesn't know which currency your books are in. A journal does: one without `book` refuses a transaction with books, and one with it refuses books in another currency, both with `LedgerConflictError` of reason `book`, in a [replay](#replay) too.

Balances, the trial balance, `available`, floors and `carried` read a leg's amount, never its `book`. A [reversal](#reversal) negates them. A [retry](#post) compares them by value, as amounts. A [capture](#holds) has books of its own, which aren't compared with its hold's, except where its legs must be exactly the hold's ([outputs](#outputs)).

### Legs that revalue

A leg in the books' currency may say `revalues: 'USD'`: it changes what the account's USD is carried at, not the USD. [`revalue`](ledger-revalue.md) builds them; a leg of your own is one more field: `{ account: 'assets:bank:usd', amount: money('3', 'EUR'), revalues: 'USD' }`.

- `revalues` is a known currency code other than that of the leg's amount. A non-string is a `TypeError`; an unknown code, the amount's own, a leg that has `book`, `output` or `spends` too, or one in a [hold](#holds), is a `RangeError`.
- The transaction is one with books, in the currency of the leg's amount, wherever the leg stands: [the rules of books](#the-rules-of-books) hold for all its legs.
- A journal wants its `book` to be the currency of the amount (else `book`) and the account to be an asset or a liability (else `account`). An [account of outputs](#outputs) takes no such leg. The account need never have held the currency.
- A capture can't have one, whatever its hold has: `follows`.
- [`reversal`](#reversal) keeps `revalues` and negates the amount, and a [retry](#post) compares it.
- `balance` and `trialBalance` count the leg as its amount, so the account's balance **in the books' currency** holds the differences. **Don't value the account from that balance**, which counts them twice: [what it is worth](ledger-revalue.md#what-a-revalued-account-holds).
- `available` and floors leave the leg out: it moves no money, so a loss is never refused and a gain gives nothing to spend.

### carrying

`journal().carrying(account: string, currency: string, at?: { effective?, recorded? }): { quantity: Money; book: Money } | undefined`

The sums over the posted legs in `currency` of **exactly that account**, not those under it, open [holds](#holds) left out: `quantity` of their amounts, `book` of their books, plus the amounts of the legs that [revalue](#legs-that-revalue) `currency`. With `at`, of the legs that the bounds include, read as [`balance`](#reading-the-books) reads them. Each has the largest scale summed, and at least its currency's decimals. Both are zero when there is no leg.

**It is `undefined` when one of those legs in `currency` has no `book`**: the cost isn't known then, and a sum of the others would look like one. It stays `undefined` after that transaction is reversed. With `at`, a leg that the bounds leave out doesn't count.

It is a `RangeError` in a journal without `book`, for the books' currency itself, and for an account or currency that [`carried`](#reading-the-books) would refuse; a non-string is a `TypeError`. Without `at`, or with neither bound, it takes no time in proportion to the history; with a bound it reads the history.

### Legs that `settle` and `exchange` build

[`settle`](#settle) and [`exchange`](#exchange-1) make legs **without books**. Post one of theirs in another currency than your books', and `carrying` of its accounts in that currency is `undefined` from then on. Add the books before you post: a transaction is plain data, and `transaction()` takes its legs again with the rest of its fields. In books kept in EUR, here are the 108.37 USD that 100 EUR bought, carried at those 100 EUR:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange, journal, transaction } from '@ducatjs/money/ledger';

const built = exchange({
  from: 'assets:bank:eur',
  to: 'assets:bank:usd',
  trading: 'equity:trading:EUR-USD',
  account: 'income:rounding',
  amount: money('100', 'EUR'),
  rate: exchangeRate('EUR', 'USD', '1.083712'),
  id: 'fx-1',
  effective: '2026-03-01',
  recorded: '2026-03-01T09:00:00.000Z',
});
const cost = money('100', 'EUR');
const { legs, ...fields } = built;
const booked = transaction(
  legs.map((leg) =>
    leg.amount.currency === 'EUR'
      ? leg
      : { ...leg, book: leg.amount.isNegative() ? cost.negate() : cost },
  ),
  fields,
);
const books = journal({ book: 'EUR' });
books.post(booked);
books.carrying('assets:bank:usd', 'USD')?.book; // → 100.00 EUR
```

A conversion between two currencies that are both foreign has books on all four legs, at what you take them to be worth. A settlement of a foreign amount needs them too.

### averageCost

`averageCost(of: { quantity: Money; book: Money }, sold: Money, rounding?: RoundingMode): Money`

What `sold` of a quantity carried at `book` cost: `book × sold ÷ quantity`, rounded **once**, `halfExpand` by default, at the currency's decimals of the book or the book's scale if that is finer. `of` is what `carrying` returns, or your own database's figures. The whole quantity takes the whole book.

`sold` is positive and the cost positive or zero, **for an asset and a liability alike**: paying back part of a foreign loan is the same sum, with a negative quantity and book. The cost never exceeds the book, in any mode, so selling to the end leaves zero.

- `RangeError`: a `sold` of zero or less or more than there is, a quantity of zero, a book of the other sign than the quantity, and an unknown mode (met, as elsewhere, when there is something to round; `'unnecessary'` throws if there is).
- `TypeError`: a field of `of` other than the two, what isn't Money, a `rounding` that is no string, `null` aside, which counts as left out (a [rounding policy](policy.md) is not taken: it picks its own scale and step, and could round past the book). A `sold` in another currency than the quantity is a `CurrencyMismatchError`.

**Nothing guards an average cost.** No [expectation](#expectations) covers it: a purchase stored between your computation and the sale changes the average, and the sale keeps the older one. No money is lost, since what isn't taken stays on the account, but it can leave a book on no units. So can reversing an earlier purchase after a sale: buy 14 for 14.00 and 54 for 46.00, sell 14 at the average book of 12.35, then reverse the second purchase: 0 units, carried at 1.65 (other figures leave it negative). The reversal is not refused, since it corrects the record. ducat has no revaluation yet; it is to clear such a rest.

## The journal

`journal(options?: { book?, chart?, history? }): Journal`

The books in memory: synchronous, and gone when the program ends. It stores transactions that carry `recorded` (ducat reads no clock) and derives balances from them. They are append-only: there is no edit or delete, and a mistake is undone by a [reversal](#reversal) (of a [hold](#holds), by a void). That is the journal's rule, not a control over who may change your records.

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

A chart types accounts by prefix (`'asset' | 'liability' | 'equity' | 'income' | 'expense'`), and may set [floors](#floors) and mark [accounts of outputs](#outputs). It starts with `assets`, `liabilities`, `equity`, `income` and `expenses`; yours are added, and one of the same name replaces what it gives of that one only. The longest prefix of whole segments that has a property gives it, `type`, `floor` and `outputs` each by itself: `assets:bank` types `assets:bank:eur` and not `assets:banking`. An account no prefix types can't be posted to, so a misspelt `asset:bank` doesn't open a second set of books.

An entry is `{ type?, floor?, outputs? }` with at least one of them. An entry with none, an `outputs` that is no boolean, a non-string `type`, a `floor` that is no array of Money, an unknown field, an entry that is no object, or a `chart` that isn't a plain object is a `TypeError`; an unknown type, two floors of one currency or an invalid name is a `RangeError`. An entry, or a property of it, set to `undefined` is absent. The chart is copied.

#### Floors

`floor` is a list of Money, one amount at most for a currency, of any sign: the least that may be [available](#available) in each account under the prefix, in the account's normal sign. A currency that isn't listed is floored at **zero**, so `floor: []` forbids going below zero in any. A negative figure is an overdraft limit, a positive one a minimum to keep.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal({ chart: { 'assets:bank': { floor: [money('-50', 'EUR')] } } });
const pay = (id: string, amount: string) =>
  transaction(
    [debit('expenses:rent', money(amount, 'EUR')), credit('assets:bank', money(amount, 'EUR'))],
    {
      id,
      effective: '2026-03-01',
      recorded: '2026-03-01T09:00:00.000Z',
    },
  );
books.post(pay('a', '40')).duplicate; // → false
const tooMuch = () => {
  try {
    books.post(pay('b', '10.01'));
  } catch (error) {
    return (error as Error).message;
  }
};
tooMuch(); // → 'assets:bank would have -50.01 EUR available, below its floor of -50.00 EUR'
```

- **A floor holds for each account by its exact name**, and counts only the legs that name that account, not those under it. So money in `x:child` can't be spent from `x`, though `available('x')` shows both, and a limit shared by several accounts isn't offered. The reason: one sum for each leg, which a database reads by equality.
- A **list replaces** a shorter prefix's list as a whole, and there is no lifting a floor below a prefix that has one: put it on narrower prefixes.
- A plain transaction changes what is available in an account by the net of its legs there that don't [revalue](#legs-that-revalue), a hold by its lowering legs alone. It is refused, with `LedgerConflictError` of reason `floor`, if that change is below zero and leaves the account below its floor. So a plain transaction that raises an account, or nets to nothing on it, never is, also when the account is below already. A [settlement](#settle) and an [exchange](#exchange) are plain transactions.
- An account of [outputs](#outputs) may have a floor: what is available there, as a floor counts it (the legs of that account alone), is the sum of its unspent outputs.
- **Captures, voids, expiries, reversals and [replay](#replay) are not asked**: they correct or complete what is already recorded. So an account can be below its floor after a reversal, or after a floor is added.

### post

`post(t: Transaction, expect?: Expectations): { transaction: Transaction; duplicate: boolean }`

`post` applies every rule of `transaction()` to `t`, so a value built by hand is checked too, checks the shape of [`expect`](#expectations), and stores its own frozen copy of `t`. Then, in this order:

1. **Idempotency**, so that a retry is never refused for what its first attempt did. A transaction's key is `key`, or its `id` when it has none, and no two stored ones share an id or a key.
   - A stored one has this id and another key: `LedgerConflictError`, `id`.
   - A stored one has this key and other content: `LedgerConflictError`, `key`.
   - A stored one has this key and the same content: that stored transaction is returned with `duplicate: true`, and nothing is written, whatever `id` and `recorded` say now; use the one returned.
2. `recorded` is missing: `RangeError`. It is before the last stored one: `LedgerConflictError`, `recorded`. An equal one is accepted. So once something recorded after a time T is stored, the books as recorded at T never change; up to then, another transaction recorded at T can still join them. `effective` has no such order: backdating is ordinary. Writers whose clocks differ each stamp the later of their own time and the last stored one, and try again if refused.
3. An account of a leg, of a residual (`on` or `account`) or of an expectation has no type, or a leg or residual breaks the rules of the [accounts of outputs](#outputs), or a leg that [revalues](#legs-that-revalue) is on an account that is no asset or liability: `LedgerConflictError`, `account`.
4. The transaction has [book values](#book-values), or a leg that revalues, and the journal no `book`, or another currency: `LedgerConflictError`, `book`.
5. With `follows`: the transaction it names (by id, not key) is stored, nothing follows it yet and `effective` is not before its own; a reversal's legs and residuals are its exact reversal in order, their books and what they make and spend too, and what resolves a hold keeps the [rules above](#holds). Otherwise `LedgerConflictError`, `follows`. A transaction built by hand with `follows` passes the same checks. The scale of an amount doesn't matter here: `1 EUR` reverses `1.00 EUR`.
6. A leg spends what it [can't](#outputs): `LedgerConflictError`, `output`.
7. What is carried differs from an amount of `expect`: `LedgerConflictError`, `carried`.
8. It would take an account below its [floor](#floors): `LedgerConflictError`, `floor`.

When several legs fail a check, which one the message names isn't promised.

A retry is step 1, so the retry of a settlement that was stored is a duplicate although what is carried has changed since.

A reversal can be reversed, once, which restores the original's effect (its [outputs](#outputs) under new ids). The original stays reversed: to undo again, reverse the last one.

Content is every field but `id`, `key` and `recorded`: `effective`, `description`, `follows` (its kind and id), `pending` (whether it is there, and `expires` as text), the legs in order, by account, currency and value (1.5 EUR is 1.50 EUR), by their [`book`](#book-values) (there or not, currency and value) and by their [`output` or `spends`](#outputs), the residuals in order, by `on`, `account`, currency and value, the rates in order, field by field and as text, trails included (`'1.10'` is not `'1.1'`, since the published digits are part of the record; the order of an object's fields doesn't matter), and metadata as a set of pairs. Send a retry again as it was; don't compute it again. Give a `key` when a retry may make a new `id`:

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal();
const sale = (id: string) =>
  transaction([debit('assets:bank', money('9', 'EUR')), credit('income', money('9', 'EUR'))], {
    id,
    key: 'order-7',
    effective: '2026-03-01',
    recorded: '2026-03-01T09:30:00.000Z',
  });
books.post(sale('inv-7')).duplicate; // → false
const again = books.post(sale('inv-8'));
again.duplicate; // → true
again.transaction.id; // → 'inv-7'
books.get('inv-7'); // → undefined (get is by key, byId by id)
```

A refused post writes nothing. `LedgerConflictError` is an `Error` with a `reason`: `'id'`, `'key'`, `'recorded'`, `'account'`, `'book'`, `'follows'`, `'output'`, `'carried'` or `'floor'`. Later releases may add reasons, so handle one you don't know.

A sale, its payment and the payment's reversal:

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, reversal, transaction } from '@ducatjs/money/ledger';

const j = journal();
const at = '2026-03-01T09:00:00.000Z';
const eur = (n: string) => money(n, 'EUR');
j.post(
  transaction([debit('assets:receivable', eur('100')), credit('income:sales', eur('100'))], {
    id: 'sale-1',
    effective: '2026-03-01',
    recorded: at,
  }),
);
const paid = transaction(
  [debit('assets:bank:eur', eur('100')), credit('assets:receivable', eur('100'))],
  { id: 'pay-1', effective: '2026-03-02', recorded: at },
);
j.post(paid);
j.balance('assets:bank').get('EUR'); // → 100.00 EUR
j.balance('assets').get('EUR'); // → 100.00 EUR (all of it in the bank)
j.balance('assets', { effective: '2026-03-01' }).get('EUR'); // → 100.00 EUR (the receivable)

j.post(reversal(paid, { id: 'rev-1', effective: '2026-03-03', recorded: at }));
j.balance('assets').get('EUR'); // → 100.00 EUR (the receivable again)
j.balance('assets:bank').get('EUR'); // → 0.00 EUR
j.balance('assets:bank', { effective: '2026-03-02' }).get('EUR'); // → 100.00 EUR
```

### Reading the books

- `get(key)` and `byId(id)`: the stored transaction, or `undefined`. `get` is by key (`key`, or the id of a transaction without one), `byId` by id.
- `carried(on, account, currency)`: the exact sum, an `ExactMoney`, of the stored notes of exactly that pair and currency, zero if there are none. Unlike `balance`, it doesn't include the accounts under `on`, and it takes no date: a settlement posts to one account and must match all that is stored. A name that is invalid or untyped, or an unknown currency, is a `RangeError`; a non-string is a `TypeError`.
- [`available(account)`](#available) and [`holds(at?)`](#holds): what open holds leave, and the holds themselves.
- [`unspent(account, currency?)`](#unspent): the outputs that can be spent.
- [`carrying(account, currency)`](#carrying): what one account holds of a foreign currency, and what it is carried at.
- `transactions()`: a frozen list, in the order stored, holds, voids and expiries among them. `lastRecorded()`: the last one's `recorded`, or `undefined`.
- `balance(account, at?)`: a [`MoneyBag`](convert.md) of the posted legs (no [hold's](#holds)) of the account and everything under it, in the account's **normal sign**: debits less credits for assets and expenses, credits less debits for the rest. An invalid or untyped account is a `RangeError`; the account, its form and then its type, is checked before `at`; a typed one without legs gives an empty bag. Currencies are in the order they first appear among the legs summed, a zero total stays in, and each total has the largest scale summed.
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

`journal({ book, chart, history: books.transactions() })` posts each transaction of `history` in order, by the same rules but the [floors](#floors), and gives the same transactions and reports, what is available and the open holds among them. A repeated key with the same content is a retry. No floor is asked, so one added later doesn't refuse the past; what is stored still counts for the next post. No expectations are replayed: each held, or did not, when its transaction was first stored. It throws what `post` throws, and `TypeError` for a `history` that isn't an array. The rules of [outputs](#outputs) are applied too.

### Cost

`post` without expectations takes time in proportion to the transaction and, for a capture, void or expiry, the hold it resolves, however long the history. `balance` and `trialBalance` read every stored leg on each call, `available` reads them and the legs of the open holds, `holds()` the open holds (with `at`, the history), and `transactions()` copies the list. ducat keeps no running totals for reports: keep the figure if you ask for it often. It does keep, for a chart with floors, what is available in each account that has one, with `book` the two sums that `carrying` returns for each account and currency, and every output, with the unspent ones by account: `unspent` takes time in proportion to the unspent outputs under the account (sorted into the order stored), however many were spent. Measured once, in Node on one core of the development machine: 100,000 postings to one floored account in about 0.8 s, 20,000 holds on it in 0.16 s and their voids in 0.14 s, a hold of 10,000 legs or its capture in 15 to 40 ms, and `available` over 100,000 transactions and 20,000 open holds in about 20 ms a call. What is carried is the exception: the journal keeps a sum of numerators for each pair, currency and denominator, and `carried`, or a `post` that expects an amount, adds those up. So it takes longer the more **different** denominators the notes of the pair have, not the more notes: on one machine, 20,000 daily interest notes of amounts in cents add up in under 1 ms, 2,000 notes whose seven-digit denominators are all different in about 0.15 s, and 4,000 of those in about 0.7 s. The sum of such notes is thousands of digits long, and the time grows faster than the number of different denominators; if notes come from sources you don't trust, limit them. `checkCommit` reads the chart and copies `t` and everything in `found` on each call, so it takes time in proportion to all of them.

## A database

`journal()` is in memory and is not a database interface. A database that holds a ledger implements `LedgerStore`, one method:

<!-- doctest: skip (declaration) -->

```ts
interface LedgerStore {
  commit(
    t: Transaction,
    expect?: Expectations,
  ): Promise<{ transaction: Transaction; duplicate: boolean }>;
}
```

ducat ships the type and the check, not a store, and promises no durability, concurrency control or access control.

### checkCommit

`checkCommit(t: Transaction, found, chart?, expect?: Expectations): 'write' | 'duplicate'`

What `journal().post` decides, for a store that has looked up what bears on `t`: `'write'` it; or `'duplicate'`, in which case `found.byKey` is what to return and nothing is written; or it throws what `post` throws, in the same order. It applies every rule of `transaction()` to `t` and to each transaction in `found`, and reads `expect` as `post` does. Without a `chart`, the five default prefixes type accounts. It looks nothing up and writes nothing.

| `found`            | load                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `byKey`            | the stored transaction with `t`'s key, `t.key ?? t.id`                                                                  |
| `byId`             | the one with `t.id`                                                                                                     |
| `target`           | with `t.follows`: the one whose id is `t.follows.id`                                                                    |
| `targetFollowedBy` | with `t.follows`: the one whose `follows.id` is `t.follows.id`                                                          |
| `lastRecorded`     | the last stored `recorded`, on **every** commit, retries too; absent in an empty ledger                                 |
| `carried`          | with `expect`: what is stored for each pair and currency it names, retries too                                          |
| `supports`         | the features your store handles: `'residuals'`, `'rates'`, `'pending'`, `'floors'`, `'outputs'`, `'book'`, `'revalues'` |
| `book`             | the currency of your store's book values, if it keeps books in one; [below](#books-in-a-store)                          |
| `available`        | with floors: what stands in the accounts `t` lowers, [below](#floors-in-a-store)                                        |
| `outputs`          | the outputs `t` spends that are stored, [below](#outputs-in-a-store)                                                    |

Leave out, or set to `undefined`, what isn't there. An unknown field is a `TypeError`.

**`supports`** says what the store does, so that one which would drop something is not given it. Without `'residuals'`, a `t` with residuals, an `expect` that names an amount, or a found transaction with residuals is a `RangeError` that names the feature, before any conflict. List it only once the store keeps the notes, loads `carried` and passes `expect` on. Without `'rates'`, a `t` or a found transaction with rates is a `RangeError` that names it; list it once the store keeps them. An exchange that leaves a remainder needs both. Without `'pending'`, a hold, capture, void or expiry, as `t` or in `found`, is refused the same way, a reversal of a capture among them, since `found` holds the capture; list it once the store keeps `pending` and lets one transaction follow a hold. Without `'floors'`, a chart with any `floor` is refused; list it once the store loads `available`. Without `'outputs'`, a `t` or a found transaction with an output or a spend, or a chart with any `outputs: true`, is refused; list it once the store keeps the two leg fields and a table of outputs and loads `outputs`. Without `'book'`, a `t`, a found transaction or a found output with a [book](#book-values) is refused, and so is a `found.book`; list it once the store keeps each leg's `book`, in its outputs too. Without `'revalues'`, a `t` or a found transaction with a leg that [revalues](#legs-that-revalue) is refused (a store that lacks `'book'` as well is told of that one); list it once the store keeps each leg's `revalues` and leaves those legs out of what is available. Another string is a `RangeError`, so that a misspelt one doesn't look like a missing feature; a value that is no array of strings is a `TypeError`.

#### Books in a store

`book` is the currency of the store's books, one for all of it, as `journal({ book })` is for a journal: an unknown currency is a `RangeError`, a non-string a `TypeError`. A store that lists `'book'` and gives none keeps books in no currency, so a transaction with books is refused with reason `book`.

#### Floors in a store

`available` is `{ account, amount }[]`: what stands before `t`, **by exact account name**, as the [floors](#floors) count it, in the account's normal sign. It needs an entry for each account and currency whose available `t` lowers where the chart has a floor, zero too; one missing is a `RangeError`, for a retry as well. Another account and currency of `t`'s legs may be given and is ignored, so you may load one for each. One for a pair that no leg of `t` has, or two for one pair, are a `RangeError`. A capture, void, expiry or reversal needs none.

`carried` is `{ on, account, amount }` for each pair and currency of `expect`, zero included, and no others: one missing, one not asked for or one twice is a `RangeError`. It is what stands before `t` is written.

#### Outputs in a store

`outputs` is `{ output, spentBy?, lockedBy? }[]`: what stands before `t`, one entry for each output `t` spends **that is stored**, `spentBy` being the id of the transaction that spent it and `lockedBy` that of the hold that locks it. **One that is missing means "not stored"**, and is refused with `output`: check the query. An entry for an id `t` doesn't spend, or two for one, is a `RangeError`, as is an empty `spentBy` or `lockedBy`; a wrong type or an unknown field is a `TypeError`. The capture of a hold accepts `lockedBy` equal to `follows.id`. A reversal spends what its target made, so it needs them too. With a floor on an account of outputs, give both `outputs` and `available`.

**The answer must say one consistent thing**, or it is a `RangeError`, so that a wrong query doesn't pass for "not found": each transaction in `found` is the one asked for, and is a stored one.

- `byKey` has `t`'s key, `byId` `t`'s id, `target` the id `follows` names, and `targetFollowedBy` comes with a `target` and follows it. A `t` without `follows` has neither.
- Each has a `recorded`, and `lastRecorded` is there and not before any of them.
- Two with one id or one key are one transaction: the same id, key, `recorded` and content.
- One with `t`'s id is also in `byId`, and one with `t`'s key in `byKey`.

It can't tell whether an absent one really isn't stored.

### Writing a store

`commit` must load, check and write **in one atomic step**. In a relational database, that is one database transaction, three unique constraints and one locked row:

```sql
CREATE TABLE ledger (
  seq        bigint GENERATED ALWAYS AS IDENTITY UNIQUE, -- the order of commits
  id         text NOT NULL PRIMARY KEY,
  key        text NOT NULL UNIQUE, -- the effective key, key ?? id: never null
  follows_id text UNIQUE,          -- null unless it follows one: so one resolution for a hold
  pending    boolean NOT NULL,     -- a hold
  body       text NOT NULL         -- transactionToJSON's form, rates and all; jsonb does too
);
CREATE TABLE ledger_head (
  only_row      integer NOT NULL PRIMARY KEY CHECK (only_row = 1),
  last_recorded text                -- null until the first commit
);
INSERT INTO ledger_head (only_row) VALUES (1);
CREATE TABLE ledger_note (
  seq         bigint NOT NULL REFERENCES ledger (seq),
  line        integer NOT NULL,     -- its place in the transaction
  on_account  text NOT NULL,
  account     text NOT NULL,
  currency    text NOT NULL,
  numerator   numeric NOT NULL,     -- whole numbers, which may be longer than a bigint
  denominator numeric NOT NULL,
  PRIMARY KEY (seq, line)
);
CREATE INDEX ledger_note_pair ON ledger_note (on_account, account, currency);
CREATE TABLE ledger_leg (
  seq      bigint NOT NULL REFERENCES ledger (seq),
  line     integer NOT NULL,
  account  text NOT NULL,
  currency text NOT NULL,
  amount   numeric NOT NULL,      -- in major units, positive a debit
  book     numeric,               -- in the books' currency; null for none
  revalues text,                  -- the currency revalued; null for none
  PRIMARY KEY (seq, line)
);
CREATE INDEX ledger_leg_account ON ledger_leg (account, currency);
CREATE TABLE ledger_output (
  id        text NOT NULL PRIMARY KEY, -- the transaction's id, ':' and the leg's index
  seq       bigint NOT NULL REFERENCES ledger (seq), -- with line, the order stored
  line      integer NOT NULL,
  account   text NOT NULL,
  currency  text NOT NULL,
  amount    numeric NOT NULL,
  book      numeric,          -- in the books' currency; null for none
  metadata  text,             -- as JSON; null for none
  effective text NOT NULL,
  spent_by  text,             -- a transaction's id
  locked_by text              -- a hold's id
);
CREATE INDEX ledger_output_account ON ledger_output (account, currency)
  WHERE spent_by IS NULL AND locked_by IS NULL;
CREATE INDEX ledger_output_locked ON ledger_output (locked_by) WHERE locked_by IS NOT NULL;
```

1. Take one copy of the argument, `transactionToJSON(t)`, and read it back with `transactionFromJSON`: what is checked is then what is written.
2. Begin, and lock the row of `ledger_head` (`SELECT … FOR UPDATE`) before reading anything else.
3. Load the table above and call `checkCommit`, with `supports: ['residuals', 'rates', 'pending', 'floors', 'outputs', 'book', 'revalues']`, the `book` of your books' currency, your chart and the `expect` that `commit` was given. The reads must see what was committed while the lock was waited for: in PostgreSQL, `READ COMMITTED` does, and a stricter level fails the commit instead, which you then try again.
4. For `'write'`, insert the row, its notes and its legs, set `last_recorded` and keep the [outputs](#the-table-of-outputs). For `'duplicate'`, write nothing and return `found.byKey`. Commit.

For `found.available`, run this once for each account and currency among `t`'s legs, after the row is locked. `$3` is `1` for an asset or expense account and `-1` for another, by your chart, and the answer is `$3` times the sum:

```sql
SELECT COALESCE(SUM(l.amount), 0) FROM ledger_leg l JOIN ledger t ON t.seq = l.seq
WHERE l.account = $1 AND l.currency = $2 AND l.revalues IS NULL
  AND (NOT t.pending
       OR (l.amount * $3 < 0
           AND NOT EXISTS (SELECT 1 FROM ledger r WHERE r.follows_id = t.id)));
```

Read the figure with `money(text, currency, { scale })`, `scale` being the decimals of the text if they are more than the currency's. A balance of your own reads the same table, the legs that revalue among them, and **leaves out every hold** (`NOT t.pending`). The open holds, to list them or to find those to expire:

```sql
SELECT body FROM ledger h
WHERE pending AND NOT EXISTS (SELECT 1 FROM ledger r WHERE r.follows_id = h.id)
ORDER BY seq;
```

For what `carrying` gives, sum the same table: a leg that revalues counts for the book of the currency it revalues, and for no quantity. For its `at`, keep `effective` and `recorded` in columns of `ledger` too, and bound them. It is a query of your own, not part of a commit: `averageCost` takes its two figures. If `unbooked` isn't zero, the cost isn't known.

```sql
SELECT COALESCE(SUM(CASE WHEN l.revalues IS NULL THEN l.amount END), 0) AS quantity,
       COALESCE(SUM(CASE WHEN l.revalues IS NULL THEN l.book ELSE l.amount END), 0) AS book,
       COUNT(CASE WHEN l.revalues IS NULL AND l.book IS NULL THEN 1 END) AS unbooked
FROM ledger_leg l JOIN ledger t ON t.seq = l.seq
WHERE l.account = $1 AND COALESCE(l.revalues, l.currency) = $2 AND NOT t.pending;
```

#### The table of outputs

After the locked row and in the same transaction, for each id that `t` spends:

```sql
SELECT id, account, currency, amount, book, metadata, effective, spent_by, locked_by
FROM ledger_output WHERE id = $1;
```

An id with no row has no entry. Each row that there is becomes one entry of `found.outputs`, with the amount read as for `found.available` and every `NULL` column left out:

```ts
import { currencyExponent, money } from '@ducatjs/money';

interface OutputRow {
  id: string;
  account: string;
  currency: string;
  amount: string; // the numeric column, as text
  book: string | null; // the same
  metadata: string | null;
  effective: string;
  spent_by: string | null;
  locked_by: string | null;
}

/** `books` is the currency of the store's book values. */
function storedOutput(row: OutputRow, books: string) {
  const read = (text: string, currency: string) => {
    const decimals = text.split('.')[1]?.length ?? 0;
    return money(text, currency, { scale: Math.max(decimals, currencyExponent(currency)) });
  };
  return {
    output: {
      id: row.id,
      account: row.account,
      amount: read(row.amount, row.currency),
      ...(row.book === null ? {} : { book: read(row.book, books) }),
      ...(row.metadata === null ? {} : { metadata: JSON.parse(row.metadata) }),
      effective: row.effective,
    },
    ...(row.spent_by === null ? {} : { spentBy: row.spent_by }),
    ...(row.locked_by === null ? {} : { lockedBy: row.locked_by }),
  };
}

const row = {
  id: 'sale:1',
  account: 'liabilities:vouchers:ann',
  currency: 'USD',
  amount: '-50.00',
  book: '-46.00',
  metadata: null,
  effective: '2026-03-01',
  spent_by: null,
  locked_by: null,
};
const entry = storedOutput(row, 'EUR');
Object.keys(entry); // → ['output']
String(entry.output.book); // → '-46.00 EUR'
```

For a `'write'`, in this order:

1. If `t` captures, voids or expires: `UPDATE ledger_output SET locked_by = NULL WHERE locked_by = $1`, with `t.follows.id`.
2. For each spend of `t`: set `spent_by` to `t.id`, or for a hold `locked_by`.
3. Unless `t` is a hold: insert a row for each output leg, its book with it. [`outputsOf(t)`](ledger-utxo.md#outputsof) gives them with their ids.

What can be spent is then `WHERE spent_by IS NULL AND locked_by IS NULL`, `ORDER BY seq, line`, for an account and, with `OR`, the accounts under it (by a prefix that ends in `:`, compared exactly).

For `found.carried`, sum the numerators of each denominator in the database and add the few fractions in JavaScript, **in pairs**: one running sum grows with every denominator, and each addition with it. For each entry of `expect.carried`:

```sql
SELECT denominator, SUM(numerator) AS numerator FROM ledger_note
WHERE on_account = $1 AND account = $2 AND currency = $3
GROUP BY denominator;
```

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

/** The sum of those rows, each column as a string of digits. */
function carriedOf(rows: { numerator: string; denominator: string }[], currency: string) {
  let terms = rows.map((row) =>
    exact(money(row.numerator, currency)).divide(BigInt(row.denominator)),
  );
  while (terms.length > 1) {
    terms = terms.flatMap((term, i) => {
      const next = terms[i + 1];
      return i % 2 === 1 ? [] : [next === undefined ? term : term.add(next)];
    });
  }
  return terms[0] ?? exact(money('0', currency));
}

const rows = [
  { numerator: '-660', denominator: '7300' },
  { numerator: '9', denominator: '100' },
];
String(carriedOf(rows, 'EUR')); // → '-3/7300 EUR'
```

What goes wrong without each:

- **Without the lock**, two commits read the same state and both write. The constraints stop a second id, key, reversal, capture, void or expiry, but not one `recorded` earlier than another just committed, which changes a report already made "as recorded". Nor do they stop two holds that together pass a floor, two settlements of one carried amount, which are then both stored, or a settlement computed before a note that has just been added, which passes as if the note weren't there.
- **Without one database transaction**, the lock doesn't hold over the reads and writes, and a failure can store a transaction without moving `last_recorded`.
- **Without the unique constraints**, a writer that skips the lock, or a fault in a query, can write a retry twice, reverse a transaction twice or resolve a hold twice. A violated constraint means the commit didn't run as above.
- **With `'residuals'` listed and `expect` not passed on**, two settlements of one carried amount are both stored, and it is posted twice. `checkCommit` can't tell: it is not given what was expected.
- **With a `key` column that is null** for a transaction without a key, the constraint lets in both a transaction `x` and another with the key `x`.

The columns must compare exactly, as JavaScript strings do (the accounts and currency of a note too): a case-insensitive collation would call the ids `A` and `a` one. The unique index on `follows_id` must let any number of rows be null. PostgreSQL's `text` refuses the character U+0000, and a lone surrogate doesn't survive UTF-8: refuse ids, keys and account names that hold either before you commit them. With a `jsonb` body, the insert also fails, and nothing is stored, when `description`, `metadata` (a name or a value) or a rate's `from`, `to`, `source` or `type`, or the currency code of a leg or a residual (possible only through `defineCurrency`), holds one. It also limits an index entry to about 2,700 bytes, so an id, a key, a followed id, or a note's two accounts and currency together, longer than that fails the insert unless it compresses well enough, and a `numeric` holds at most 131,072 digits before the point, which limits a note's numerator and denominator. ducat accepts all of these: refuse what your columns can't hold before you commit. The one lock puts all commits in line: that is the cost of the date rule.

A store computes its own balances (without the holds), or loads transactions into `journal({ book, chart, history })` to report them, with the `book` and the `chart` you give `checkCommit` (without them a history that has books or outputs is refused, reason `book` or `account`), and **in the order committed** (`ORDER BY seq`, filled under the lock). `recorded` can't give that order: transactions may share it, and a journal refuses a reversal that comes before what it reverses.

## Exchange

`/ledger` converts only when you ask: in `exchange`, or when you call `total` or `exactTotal` on a [balance](#reading-the-books), which is a `MoneyBag`. A balance in several currencies is not converted behind your back. Currencies don't mix in one sum, so a conversion needs legs that balance each one: they pass through a **trading account**. Every rate on this page is an illustration.

### exchange

`exchange(fields: ExchangeFields): Transaction`

`fields` are `from`, `to`, `trading` and `account` (accounts), `amount` (`Money` in `rate.from`), `rate` (a [`Rate`](convert.md)), optionally `rounding`, and those of a transaction but `follows`, `pending`, `residuals` and `rates`. The legs, in this order, are `from` -amount, `trading` +amount, `trading` -value and `to` +value, where value is `amount` at `rate` in `rate.to`, rounded once. A value of zero has no legs in that currency. What rounding left out is one [residual](#residuals) on `trading` with `account`, `exact - posted`; there is none when nothing was left out. `rates` holds the rate used. It builds the transaction; you post it.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange } from '@ducatjs/money/ledger';

const sale = exchange({
  from: 'assets:bank:eur',
  to: 'assets:bank:usd',
  trading: 'equity:trading:EUR-USD',
  account: 'income:rounding',
  amount: money('100', 'EUR'),
  rate: exchangeRate('EUR', 'USD', '1.083712'),
  id: 'fx-1',
  effective: '2026-03-01',
});
sale.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:bank:eur -100.00 EUR', 'equity:trading:EUR-USD 100.00 EUR', 'equity:trading:EUR-USD -108.37 USD', 'assets:bank:usd 108.37 USD']
sale.residuals?.map((note) => String(note.amount)); // → ['-3/2500 USD']
sale.rates?.map((rate) => rate.rate); // → ['1.083712']
```

- `rounding` is what [`convertDetailed`](convert.md) takes, a mode or a [rounding policy](policy.md), default `halfExpand`. There is no `scale` or `strictValidity` (`TypeError`, as any unknown field): the latter reads the clock, which the ledger never does.
- The rate's `asOf`, `availableAt` and `validUntil` are **not compared** with `effective`: your lookup chose the rate.
- `from` and `to` may be one account, as a wallet that holds both currencies.
- **`RangeError`**: `trading` equal to `from`, `to` or `account` (whether or not there is a residual), a rate from a currency to itself, an unknown target currency, a zero amount, an invalid account name. **`CurrencyMismatchError`**: an amount in another currency than `rate.from`; nothing is inverted for you. **`TypeError`**: a `rate` with no `toJSON()` method, a `RateJSON` included (read it with `rateFromJSON`), or a wrong type. Any other object with one is taken for a Rate, and what it returns has to pass the [rules of a rate](#rates).
- The rate is read once, through its `toJSON()`, and the amount is converted by what that returns, so what is converted is what is kept. Of the amount, only its currency is compared with the rate, and no expiry is checked: that check is yours.

`exchange` doesn't check the name or the type of the trading account. `equity:trading:` and the two codes sorted gives one account for both directions. Type it equity, as the default chart does: its balance in each currency is what passed through, and a revaluation of assets and liabilities leaves it alone.

### The sign of the amount

A positive `amount` is right between accounts the books own: `from` is credited what it gives. **A customer's balance is a liability**, so converting it debits the currency given and credits the one received, which a negative `amount` does:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange } from '@ducatjs/money/ledger';

const wallet = exchange({
  from: 'liabilities:customer:ann',
  to: 'liabilities:customer:ann',
  trading: 'equity:trading:EUR-USD',
  account: 'income:rounding',
  amount: money('-100', 'EUR'),
  rate: exchangeRate('EUR', 'USD', '1.083712'),
  id: 'fx-2',
  effective: '2026-03-01',
});
wallet.legs.map((leg) => `${leg.amount}`); // → ['100.00 EUR', '-100.00 EUR', '108.37 USD', '-108.37 USD']
wallet.residuals?.map((note) => String(note.amount)); // → ['3/2500 USD']
```

`exchange` of `-a` is the leg-for-leg negation of `exchange` of `a`, residual included, with `halfEven`, `halfExpand`, `halfTrunc`, `expand`, `trunc` and `unnecessary`. `floor` and `ceil` exchange places, as do `halfFloor` and `halfCeil`: **with `floor` or `ceil`, a customer's conversion rounds the other way from the books' own**. With `floor`, the amount above gives Ann 108.38 USD, where the books' own 100 EUR buys 108.37.

### There and back

Converted and converted back at another rate, the difference stays on the trading account: it is what was gained or lost.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange, journal } from '@ducatjs/money/ledger';

const accounts = { trading: 'equity:trading:EUR-USD', account: 'income:rounding' };
const books = journal();
books.post(
  exchange({
    ...accounts,
    from: 'assets:bank:eur',
    to: 'assets:bank:usd',
    amount: money('100', 'EUR'),
    rate: exchangeRate('EUR', 'USD', '1.10'),
    id: 'buy',
    effective: '2026-03-01',
    recorded: '2026-03-01T09:00:00.000Z',
  }),
);
books.post(
  exchange({
    ...accounts,
    from: 'assets:bank:usd',
    to: 'assets:bank:eur',
    amount: money('110', 'USD'),
    rate: exchangeRate('USD', 'EUR', '0.95'),
    id: 'sell',
    effective: '2026-04-01',
    recorded: '2026-04-01T09:00:00.000Z',
  }),
);
books.balance('equity:trading:EUR-USD').get('EUR'); // → 4.50 EUR (a gain: equity is credit-normal)
books.balance('equity:trading:EUR-USD').get('USD'); // → 0.00 USD
```

The balance holds what was posted. What rounding left out is carried beside it, and is [settled](#settle) once it makes a minor unit:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange, journal, settle } from '@ducatjs/money/ledger';

const on = 'equity:trading:EUR-USD';
const account = 'income:rounding';
const recorded = '2026-03-31T09:00:00.000Z';
const books = journal();
for (let n = 1; n <= 10; n++) {
  books.post(
    exchange({
      from: 'assets:bank:eur',
      to: 'assets:bank:usd',
      trading: on,
      account,
      amount: money('100', 'EUR'),
      rate: exchangeRate('EUR', 'USD', '1.083712'),
      id: `fx-${n}`,
      effective: '2026-03-31',
      recorded,
    }),
  );
}
const carried = books.carried(on, account, 'USD');
carried; // → -3/250 USD
const settlement = settle({
  carried,
  on,
  account,
  id: 'settle',
  effective: '2026-03-31',
  recorded,
});
if (settlement !== undefined) {
  books.post(settlement.transaction, settlement.expect);
}
books.balance(account).get('USD'); // → -0.01 USD
books.carried(on, account, 'USD'); // → -1/500 USD
```

### A stated amount

A bank that says what it paid, and not a rate, has its own: [`impliedRate`](convert.md) of what was given and received. The legs are then exactly those amounts, with no residual, if both have their currency's decimals.

```ts
import { money } from '@ducatjs/money';
import { impliedRate } from '@ducatjs/money/convert';
import { exchange } from '@ducatjs/money/ledger';

const given = money('100', 'EUR');
const paid = exchange({
  from: 'assets:bank:eur',
  to: 'assets:bank:usd',
  trading: 'equity:trading:EUR-USD',
  account: 'income:rounding',
  amount: given,
  rate: impliedRate(given, money('107.99', 'USD')),
  id: 'fx-3',
  effective: '2026-03-01',
});
paid.legs.map((leg) => `${leg.amount}`); // → ['-100.00 EUR', '100.00 EUR', '-107.99 USD', '107.99 USD']
paid.residuals; // → undefined
```

### Rates

`rates?: readonly RateJSON[]`, on any transaction: the rates of the conversions it books, in the order used, for those you book yourself as much as for `exchange`. It is **plain JSON as `rate.toJSON()` writes it**, never a `Rate` object (`TypeError`), since what is stored must be plain and frozen. It is copied and frozen at every depth. `[]` is the same as none and is left out, and so is `derivedFrom: []`. Rates **aren't compared with the legs**, take no part in the zero rule, and **their currencies needn't be defined**, since a trail may name one this program doesn't use.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate, rateFromJSON } from '@ducatjs/money/convert';
import {
  credit,
  debit,
  transaction,
  transactionFromJSON,
  transactionToJSON,
} from '@ducatjs/money/ledger';

const rate = exchangeRate('EUR', 'USD', '1.083712', { source: 'desk', asOf: '2026-03-01' });
const booked = transaction(
  [debit('assets:bank', money('1', 'EUR')), credit('income', money('1', 'EUR'))],
  { id: 'a', effective: '2026-03-01', rates: [rate.toJSON()] },
);
const stored = JSON.stringify(transactionToJSON(booked));
const [kept] = transactionFromJSON(stored).rates!;
rateFromJSON(kept!).toString(); // → '1.083712'
rateFromJSON(kept!).source; // → 'desk'
```

`rateFromJSON` reads every rate the ledger accepts, and its `toJSON()` has the same value and trail. What is accepted:

- `from` and `to`: non-empty strings. `rate`: a string [`ratio()`](math.md) reads (a decimal of at most 1,000 places, or `num/den`), positive. `source` and `type`: strings.
- `asOf`, `availableAt`, `validUntil`: a day or an instant, in the two forms `toJSON()` writes (`'2026-03-01'`, `'2026-03-01T09:00:00.000Z'`).
- `quote`: `{ rate, per?, inverted? }` that agrees with `rate`: `rate / per`, or `per / rate` when inverted.
- `derivedFrom`: a list of rates of this form, at most 100 levels below the rate, so that a list that holds itself ends.

A missing `from`, `to` or `rate`, a wrong type or an unknown field at any depth is a `TypeError`; a bad value a `RangeError`. `rateFromJSON` itself is more lenient: it ignores unknown fields and reads times with an offset. Not everything the `toJSON()` of a well-typed `Rate` writes is accepted. Refused, for example: more than 100 levels of `derivedFrom`, an empty `from` or `to`, a `Date` outside the years 0 to 9999 (each a `RangeError`), and a scaled or inverted quote with a property of its own besides `rate`, `per` and `inverted` (a `TypeError`). `rateFromJSON` reads the levels, the empty code and the extra property, and refuses the `Date`.

## Account names

Non-empty segments joined by `:`, case-sensitive (`assets:bank:eur`), with no white space at either end of a segment. White space is what `String.prototype.trim` removes: ECMAScript's WhiteSpace and LineTerminator characters. That has U+FEFF and lacks U+0085.

## Types

- `Leg`: `account: string`, `amount: Money`, optionally `book: Money` (see [book values](#book-values)) or `revalues: string` ([legs that revalue](#legs-that-revalue)), and at most one of `output` (`{ metadata? }`) and `spends` (`{ id, metadata? }`), for [outputs](#outputs). A positive amount is a debit, a negative one a credit. `Output` is on the [page of the entry](ledger-utxo.md).
- `TransactionFields`: `id` (the caller's), `effective` (`'YYYY-MM-DD'`, the day it counts in the books), and optionally `recorded` (`'YYYY-MM-DDTHH:mm:ss.sssZ'`, when the books learned of it), `key` (the idempotency key), `follows` (`{ kind: 'reverses' | 'captures' | 'voids' | 'expires', id }`), `pending` (`{ expires? }`), `description`, `metadata` (string values), `residuals` and `rates`.
- `Transaction`: the fields and `legs`.
- `TransactionJSON`: the fields, `version: 1`, `legs` with their amounts as [`Money`'s JSON](money.md), `residuals` with theirs as `{ amount: 'numerator/denominator', currency }`, and `rates` as [`RateJSON`](convert.md).
- `Residual` and `Carried`: `on`, `account` and an `ExactMoney` `amount`; a `Residual`'s is not zero. `Expectations`: `{ carried?: readonly Carried[] }`.
- `SettlementFields`: `TransactionFields` without `follows`, `pending`, `residuals` and `rates`, with `on`, `account` and `carried`.
- `ExchangeFields`: the same omissions, with `from`, `to`, `trading`, `account`, `amount`, `rate` and `rounding`.
- `ChartEntry`: `{ type?: AccountType; floor?: readonly Money[]; outputs?: boolean }`, at least one of the three.
- `Carrying`: `{ quantity: Money; book: Money }`.
- `AccountType`, `Journal`, `TrialBalance` and `LedgerStore`: as above.
- `LedgerConflictError`, an `Error`, with `reason: 'id' | 'key' | 'recorded' | 'account' | 'book' | 'follows' | 'output' | 'carried' | 'floor'`.
- `UnbalancedTransactionError`, a `RangeError`. `imbalances: readonly Money[]` holds each non-zero sum, in the order the currencies first appear among the legs, at the largest scale of that currency's legs. The message names them: `Unbalanced transaction: EUR 1.00, USD -0.50`.
