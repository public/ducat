# `@ducatjs/money/ledger`

Transactions that balance in every currency, a journal that stores them and reports balances, idempotency keys, reversals, and the check a database makes before it writes. **Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `transaction` and `debit` would say too little.

Related: [keep books](../how-to/keep-books.md), and [the design](../explanation/ledger-design.md), which also describes what isn't built yet: pending transactions, exchange, outputs and more.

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

The books are kept per currency code. Shares, points and other commodities are codes you register with [`defineCurrency`](money.md), in the one list the whole program uses: an ISO 4217 code can't be redefined, and a code registered twice with the same number of decimals is one currency, so two commodities under it would be added together.

## Functions

### debit and credit

`debit(account: string, amount: Money): Leg`

`credit(account: string, amount: Money): Leg`

A leg with one signed amount: `debit` keeps the positive `amount`, `credit` negates it. They throw `RangeError` for a zero or negative amount or an [invalid account name](#account-names), and `TypeError` for what isn't Money or a string.

### transaction

`transaction(legs: readonly Leg[], fields: TransactionFields): Transaction`

The legs and fields as one transaction, or an error:

- `UnbalancedTransactionError` unless the amounts of each currency sum to zero. Legs of different scales are summed exactly.
- `RangeError`: no legs, a zero amount, an invalid account name, an empty `id` or `key`, a `follows` of another `kind` than `'reverses'` or with an empty `id`, or a date that isn't in its exact form or isn't a real day and time (`2026-02-30`, `24:00`, a second of 60).
- `TypeError`: an unknown field, an amount that isn't Money (a second installed copy of ducat included), or a wrong type, `null` included.

When a value breaks several rules, which error is thrown isn't promised; the sums are checked last.

The result is a copy, frozen at every depth, its `Money` too: changing what was passed in changes nothing, and the caller's `Money` stays unfrozen.

A field set to `undefined` counts as absent. An unknown field is any other enumerable name, own or inherited, of the fields, a leg or `follows`, except one that is only inherited from `Object.prototype`. `metadata` must be a plain object (or one with no prototype): a `Map` or a class instance throws `TypeError`. Its own enumerable string keys are copied, `__proto__` among them. A `description` of `''` and a `metadata` of `{}` are left out.

`follows` is `{ kind: 'reverses', id }` and nothing else. [`reversal`](#reversal) writes it.

### reversal

`reversal(t: Transaction, fields: Omit<TransactionFields, 'follows'>): Transaction`

The transaction that undoes `t`: its legs negated, in order, with `follows: { kind: 'reverses', id: t.id }`. Nothing is edited or deleted: you post it beside `t`. It applies the rules of a transaction to `t` and to the result, and takes nothing else from `t`: `key`, `recorded`, `description` and `metadata` are those you give. `fields` with a `follows` is a `TypeError`.

It only builds. **A reversal whose `effective` is before `t`'s is built, and refused when it is posted** (`follows`): the books would show the undoing of something not yet there. On the same date, the pair drops out of every balance by effective date; a later date shows that `t` stood until then. ducat doesn't know which periods are closed. To move a wrong date, reverse on that date and post again.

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

The books in memory: synchronous, and gone when the program ends. It stores transactions that carry `recorded` (ducat reads no clock) and derives balances from them. They are append-only: there is no edit or delete, and a mistake is undone by a [reversal](#reversal). That is the journal's rule, not a control over who may change your records.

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

1. **Idempotency**, so that a retry is never refused for what its first attempt did. A transaction's key is `key`, or its `id` when it has none, and no two stored ones share an id or a key.
   - A stored one has this id and another key: `LedgerConflictError`, `id`.
   - A stored one has this key and other content: `LedgerConflictError`, `key`.
   - A stored one has this key and the same content: that stored transaction is returned with `duplicate: true`, and nothing is written, whatever `id` and `recorded` say now; use the one returned.
2. `recorded` is missing: `RangeError`. It is before the last stored one: `LedgerConflictError`, `recorded`. An equal one is accepted. So once something recorded after a time T is stored, the books as recorded at T never change; up to then, another transaction recorded at T can still join them. `effective` has no such order: backdating is ordinary. Writers whose clocks differ each stamp the later of their own time and the last stored one, and try again if refused.
3. A leg's account has no type: `LedgerConflictError`, `account`.
4. With `follows`: the transaction it names (by id, not key) is stored, the legs are its exact reversal in order, nothing has reversed it yet, and `effective` is not before its own. Otherwise `LedgerConflictError`, `follows`. A transaction built by hand with `follows` passes the same checks. The scale of an amount doesn't matter here: `1 EUR` reverses `1.00 EUR`.

A reversal can be reversed, once, which restores the original's effect. The original stays reversed: to undo again, reverse the last one.

Content is every field but `id`, `key` and `recorded`: `effective`, `description`, `follows`, the legs in order, by account, currency and value (1.5 EUR is 1.50 EUR), and metadata as a set of pairs. Send a retry again as it was; don't compute it again. Give a `key` when a retry may make a new `id`:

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

A refused post writes nothing. `LedgerConflictError` is an `Error` with a `reason`: `'id'`, `'key'`, `'recorded'`, `'account'` or `'follows'`. Later releases may add reasons, so handle one you don't know.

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

`journal({ chart, history: books.transactions() })` posts each transaction of `history` in order, by the same rules, and gives the same transactions and reports. A repeated key with the same content is a retry. It throws what `post` throws, and `TypeError` for a `history` that isn't an array.

### Cost

`post` takes time in proportion to the transaction alone, a reversal too, however long the history. `balance` and `trialBalance` read every stored leg on each call, and `transactions()` copies the list. ducat keeps no running totals: keep the figure if you ask for it often. `checkCommit` reads the chart and copies `t` and everything in `found` on each call, so it takes time in proportion to all of them.

## A database

`journal()` is in memory and is not a database interface. A database that holds a ledger implements `LedgerStore`, one method:

<!-- doctest: skip (declaration) -->

```ts
interface LedgerStore {
  commit(t: Transaction): Promise<{ transaction: Transaction; duplicate: boolean }>;
}
```

ducat ships the type and the check, not a store, and promises no durability, concurrency control or access control.

### checkCommit

`checkCommit(t: Transaction, found, chart?): 'write' | 'duplicate'`

What `journal().post` decides, for a store that has looked up what bears on `t`: `'write'` it; or `'duplicate'`, in which case `found.byKey` is what to return and nothing is written; or it throws what `post` throws, in the same order. It applies every rule of `transaction()` to `t` and to each transaction in `found`. Without a `chart`, the five default prefixes type accounts. It looks nothing up and writes nothing.

| `found`            | load                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------- |
| `byKey`            | the stored transaction with `t`'s key, `t.key ?? t.id`                                  |
| `byId`             | the one with `t.id`                                                                     |
| `target`           | with `t.follows`: the one whose id is `t.follows.id`                                    |
| `targetFollowedBy` | with `t.follows`: the one whose `follows.id` is `t.follows.id`                          |
| `lastRecorded`     | the last stored `recorded`, on **every** commit, retries too; absent in an empty ledger |

Leave out, or set to `undefined`, what isn't there. An unknown field is a `TypeError`.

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
  follows_id text UNIQUE,          -- null unless it follows one
  body       text NOT NULL         -- transactionToJSON's form
);
CREATE TABLE ledger_head (
  only_row      integer NOT NULL PRIMARY KEY CHECK (only_row = 1),
  last_recorded text                -- null until the first commit
);
INSERT INTO ledger_head (only_row) VALUES (1);
```

1. Take one copy of the argument, `transactionToJSON(t)`, and read it back with `transactionFromJSON`: what is checked is then what is written.
2. Begin, and lock the row of `ledger_head` (`SELECT … FOR UPDATE`) before reading anything else.
3. Load the table above and call `checkCommit`. The reads must see what was committed while the lock was waited for: in PostgreSQL, `READ COMMITTED` does, and a stricter level fails the commit instead, which you then try again.
4. For `'write'`, insert the row and set `last_recorded`. For `'duplicate'`, write nothing and return `found.byKey`. Commit.

What goes wrong without each:

- **Without the lock**, two commits read the same state and both write. The constraints stop a second id, key or reversal, but not one `recorded` earlier than another just committed, which changes a report already made "as recorded".
- **Without one database transaction**, the lock doesn't hold over the reads and writes, and a failure can store a transaction without moving `last_recorded`.
- **Without the unique constraints**, a writer that skips the lock, or a fault in a query, can write a retry twice or reverse a transaction twice. A violated constraint means the commit didn't run as above.
- **With a `key` column that is null** for a transaction without a key, the constraint lets in both a transaction `x` and another with the key `x`.

The columns must compare exactly, as JavaScript strings do: a case-insensitive collation would call the ids `A` and `a` one. The unique index on `follows_id` must let any number of rows be null. PostgreSQL's `text` refuses the character U+0000, and a lone surrogate doesn't survive UTF-8: refuse ids and keys that hold either before you commit them. The one lock puts all commits in line: that is the cost of the date rule.

A store computes its own balances, or loads transactions into `journal({ history })` to report them, **in the order committed** (`ORDER BY seq`, filled under the lock). `recorded` can't give that order: transactions may share it, and a journal refuses a reversal that comes before what it reverses.

## Account names

Non-empty segments joined by `:`, case-sensitive (`assets:bank:eur`), with no white space at either end of a segment. White space is what `String.prototype.trim` removes: ECMAScript's WhiteSpace and LineTerminator characters. That has U+FEFF and lacks U+0085.

## Types

- `Leg`: `account: string` and `amount: Money`. A positive amount is a debit, a negative one a credit.
- `TransactionFields`: `id` (the caller's), `effective` (`'YYYY-MM-DD'`, the day it counts in the books), and optionally `recorded` (`'YYYY-MM-DDTHH:mm:ss.sssZ'`, when the books learned of it), `key` (the idempotency key), `follows` (`{ kind: 'reverses', id }`), `description` and `metadata` (string values).
- `Transaction`: the fields and `legs`.
- `TransactionJSON`: the fields, `version: 1` and `legs` with their amounts as [`Money`'s JSON](money.md).
- `AccountType`, `Journal`, `TrialBalance` and `LedgerStore`: as above.
- `LedgerConflictError`, an `Error`, with `reason: 'id' | 'key' | 'recorded' | 'account' | 'follows'`.
- `UnbalancedTransactionError`, a `RangeError`. `imbalances: readonly Money[]` holds each non-zero sum, in the order the currencies first appear among the legs, at the largest scale of that currency's legs. The message names them: `Unbalanced transaction: EUR 1.00, USD -0.50`.
