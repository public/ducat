# A ledger: design of `@ducatjs/money/ledger`

Status: a design (ducat-523.1), partly built. **Built**, in [`@ducatjs/money/ledger`](../reference/ledger.md): transactions (ducat-523.2: `debit`, `credit`, `transaction`, `UnbalancedTransactionError` and the JSON form), the journal (ducat-523.3: `journal`, accounts, balances, the trial balance, `LedgerConflictError`), completing the first release, idempotency keys, reversals, `checkCommit` and the `LedgerStore` type (ducat-523.8), residual notes with `carried`, `settle`, expectations and `found.supports` (ducat-523.6), `exchange` with the rates a transaction keeps (ducat-523.5), holds with their captures, voids and expiries, `available`, `holds` and floors (ducat-523.7), outputs, spends, `unspent` and [`/ledger/utxo`](#utxo-beads-4-and-9) (ducat-523.4), lots with `buy`, `sell`, `oldestFirst` and `newestFirst` (ducat-523.9), [book values](#book-values-beads-18-12-and-9) with `carrying` and `averageCost` (ducat-523.18), [revaluation](#revaluation-bead-12) with `revalue` (ducat-523.12), [reconciliation](#reconciliation-bead-10) with `reconcile` and `settlement` (ducat-523.10), [invoicing](#invoicing-bead-11) with `invoice` (ducat-523.11), and [commodities](#the-other-beads), which need nothing new (ducat-523.13: [the how-to](../how-to/track-shares-crypto-and-points.md)). Everything else is not built. CI checks the figures of the blocks that run; the others are sketches, marked so that the doctests skip them.

The ledger keeps books exactly: transactions that balance in every currency, and balances derived from them. It is arithmetic and rules, not a system of record. It is not a database and keeps nothing durably. It does not check who may post, or claim that the books meet any accounting standard or law, as [the README](../../README.md#audit-and-internal-controls) says of ducat: calculations, not controls.

## Entries

| entry                             | holds                                                                   | beads                            |
| --------------------------------- | ----------------------------------------------------------------------- | -------------------------------- |
| `@ducatjs/money/ledger`           | transactions, accounts, journal, pending, reversal, exchange, residuals | .2, .3, .5, .6, .7, .8, .13, .18 |
| `@ducatjs/money/ledger/utxo`      | outputs, spending, coin selection, provenance, lots                     | .4, .9                           |
| `@ducatjs/money/ledger/revalue`   | revaluation                                                             | .12                              |
| `@ducatjs/money/ledger/reconcile` | matching a processor's payout, booking its items                        | .10                              |
| `@ducatjs/money/ledger/invoice`   | posting an assessment as a transaction                                  | .11                              |
| later, one each                   | `/translate`, `/statements`, `/beancount`                               | .16, .14, .15                    |

All are free functions and plain data: no `Money` methods, no global state, no clock and no randomness. Refused: one entry for everything, so that each user of double entry would pay for coin selection.

## The core rule and the leg

**A transaction is a list of legs, and in each currency the legs' amounts sum to zero.** Nothing but those amounts enters the sum: not the [notes](#rounding-residuals-bead-6) a transaction may carry beside its legs.

<!-- doctest: skip (declarations) -->

```ts
interface Leg {
  account: string;
  amount: Money; // positive is a debit, negative a credit; never zero
  // and at most one of `output` and `spends` (see UTXO below), or `revalues` (see Revaluation)
}
```

`debit(account, amount)` and `credit(account, amount)` each take a valid account and a positive amount (otherwise `RangeError`, or `TypeError` for a wrong type), so calling code reads as bookkeeping and no sign is chosen by hand. The stored leg has one signed amount. Refused: a `side` field with unsigned amounts, which every sum would have to branch on; and one record of `from`, `to` and `amount`, which can't say that three legs belong together or hold two currencies. A double-entry posting and a UTXO input or output are both legs ([below](#utxo-beads-4-and-9)).

A leg's `amount` is `Money`, not `ExactMoney`. No account can pay or receive a third of a cent, and exact fractions would put a denominator in every balance. A leg keeps the scale its `Money` has, so one the caller made finer than the currency's exponent stays finer. What rounding leaves out is noted beside the legs ([residuals](#rounding-residuals-bead-6)), never posted as one.

## Transactions (beads .2 and .8)

<!-- doctest: skip (declarations) -->

```ts
transaction(legs: readonly Leg[], fields: TransactionFields): Transaction;
transactionToJSON(t: Transaction): TransactionJSON;
transactionFromJSON(json: unknown): Transaction; // applies every rule again

interface TransactionFields {
  id: string;
  effective: string; // 'YYYY-MM-DD': the day it counts in the books
  recorded?: string; // 'YYYY-MM-DDTHH:mm:ss.sssZ': when the books learned of it
  key?: string; // idempotency key
  follows?: { kind: 'reverses' | 'captures' | 'voids' | 'expires'; id: string };
  pending?: { expires?: string }; // a hold; an instant
  description?: string;
  metadata?: Readonly<Record<string, string>>;
  residuals?: readonly Residual[]; // notes of what rounding left out
  rates?: readonly RateJSON[]; // of the conversions booked, in the order used
}
interface Transaction extends Readonly<TransactionFields> {
  readonly legs: readonly Leg[];
}
```

- `transaction()` throws `UnbalancedTransactionError` (a `RangeError`) when a currency doesn't sum to zero. Its `imbalances: Money[]` holds each non-zero sum, at the largest scale of that currency's legs, in the order the currencies first appear among the legs, and its message names them: `Unbalanced transaction: EUR 1.00, USD -0.50`.
- It throws `RangeError` for neither a leg nor a note (a [void or expiry](#pending-transactions-bead-7) alone has neither), a hold or resolution that breaks [its rules](#pending-transactions-bead-7), a zero amount, a note whose `on` is its `account`, an account name that isn't valid, an empty `id` or `key`, or a date that isn't one of the two forms above and a real day and time. A wrong type, `null` included, is a `TypeError`, a missing `id` or `effective` among them. When several rules are broken, which error is thrown isn't promised; the sums are checked last.
- The result is frozen all the way down: the transaction, its legs array, each leg, its `Money`, the notes and their `ExactMoney`, `follows` and `metadata`, all copies of the caller's. `Money` instances are otherwise unfrozen, because freezing costs construction time (`src/money.ts`), so JavaScript could change one the caller still holds; a ledger leg can afford the cost. The caller's own `Money` stays unfrozen.
- An empty `key` is a `RangeError`. One equal to the id is allowed: it is the same key as none, and is stored and written as given.
- `follows` is an object of `kind` and `id` and nothing else. A wrong shape or type, or an unknown field, is a `TypeError`; another `kind` or an empty `id` is a `RangeError`. `pending` is a plain object, as `metadata` is, of `expires` or nothing, and `{}` is kept: it marks a hold.
- `transaction()` and `checkCommit` refuse an unknown field of the fields, a leg, a note or `follows` (`TypeError`; one set to `undefined` counts as absent) and an unknown `follows.kind` (`RangeError`), so a JavaScript caller's misspelt field, or one from a later ducat, is not dropped without a word.
- An **unknown field** is an enumerable name that isn't listed, own or inherited, whose value isn't `undefined`. A name only inherited from `Object.prototype` (of any realm) is not one, or a library that extends it would make every transaction throw. Listed fields are read once each, so getters and inherited ones work. Symbol and non-enumerable keys are ignored.
- `metadata` must be a plain object: its prototype is `null`, or has a `null` prototype, so objects of another realm count. A `Map`, a `Date`, an array or a class instance is a `TypeError`, since it would be emptied without a word. Its own enumerable string keys are copied, `__proto__` as an ordinary one, and their values are strings.
- `id` is the caller's. A generated one would make every retry a new transaction, and the second argument is required for that reason. `effective` is a date string only: a `Date` would need a time zone to say which day it is.
- An absent `description`, `metadata`, `residuals` or `rates`, `''`, `{}` and `[]` are the same, and are left out.

**Errors.** Shape errors are `TypeError` or `RangeError`, as elsewhere in ducat. What a journal or store refuses because of what it already holds is a `LedgerConflictError` with `reason: 'id' | 'key' | 'recorded' | 'account' | 'book' | 'follows' | 'output' | 'carried' | 'floor'`; later beads may add reasons. A release declares only those it can throw: ducat-523.3 brings `key`, `recorded` and `account`, and ducat-523.8 adds `id` and `follows` with `key` and `follows` themselves, ducat-523.6 `carried` with expectations, ducat-523.7 `floor` with floors, ducat-523.4 `output` with outputs and ducat-523.18 `book` with book values.

**JSON.** A leg's [`book`](#book-values-beads-18-12-and-9) or [`revalues`](#revaluation-bead-12) follows its `amount`, and then its `output` or `spends`, each only when there is one, in version 1 still. `transactionToJSON` applies every rule to what it is given, so it never writes in part a value built by hand. `version` is 1; absent fields are left out, never `null`; amounts have the shape of `Money`'s own JSON. The ledger's reader takes each amount's scale from its string: the currency's exponent, or the number of decimals written if that is more, so a finer leg reads back as written (`fromJSON` alone would refuse `'1.005'` EUR). A reader takes an object or a string. A value that is no object is a `TypeError`; then the version is looked at, before any other field (a missing or non-number one is a `TypeError`, another number a `RangeError`, so a newer file is refused for its version). Then it refuses any unknown field at every level and an unknown `follows.kind`. The decimals written count as `money()` counts them, after any exponent. A leg coarser than its currency's exponent reads back at the exponent, equal in value. That is why later beads need no new type: they add optional fields and values, and an older reader refuses a newer file instead of reading it without them.

```json
{
  "version": 1,
  "id": "inv-7",
  "effective": "2026-03-01",
  "recorded": "2026-03-01T09:30:00.000Z",
  "key": "order-7",
  "legs": [
    { "account": "assets:bank", "amount": { "amount": "100.00", "currency": "EUR" } },
    { "account": "income:sales", "amount": { "amount": "-100.00", "currency": "EUR" } }
  ]
}
```

A custom currency must be defined before a file that uses it is read, as for any `Money` JSON.

With today's ducat, the rule is a `MoneyBag` whose every total is zero:

```ts
import { money } from '@ducatjs/money';
import { bag } from '@ducatjs/money/convert';

const legs = [money('100', 'EUR'), money('-81', 'EUR'), money('-19', 'EUR')];
bag(...legs).get('EUR'); // → 0.00 EUR
bag(money('100', 'EUR'), money('-99', 'EUR')).get('EUR'); // → 1.00 EUR (unbalanced by this)
```

### Idempotency

No two stored transactions have the same id, or the same key. A transaction's key is `key`, or its `id` when it has none; `get(key)` and `byKey` mean that key, so `get('inv-7')` finds nothing when `inv-7` has the key `order-7`. An id may equal another transaction's key. `byId(id)` looks up by id, which is what `follows` names. Posting checks it **before anything else the journal checks**, so that a retry is never refused for what its first attempt did. Only the rules of a transaction come earlier: a retry with a `recorded` that isn't an instant, or with a field this release doesn't know, is refused like any other. So the retry of a reversal is a duplicate, not a second reversal.

1. A stored transaction has the same id and another key: `LedgerConflictError`, `id`.
2. A stored transaction has the same key and other content: `LedgerConflictError`, `key`.
3. A stored transaction has the same key and content: nothing is written, and the **stored** one is returned, with `duplicate: true`. The caller must use it.

Content is every field except `id`, `recorded` and `key`, since a retry often makes a new id and time. It includes `pending` (whether it is there, and `expires` as text) and `follows`, by kind and id, so a void sent again as a capture, or a reversal sent again without `follows`, is refused (`key`), the notes in order, by `on`, `account`, currency and value, the [rates](#the-rates-a-transaction-keeps) in order, as text, and every field of every leg, those later beads add too. Without a `key`, a new id is a new transaction. Legs are compared in order, by account, currency and value (`1.5` and `1.50` EUR are equal), and by their [`output` and `spends`](#utxo-beads-4-and-9); metadata, theirs too, as a set of pairs.

A retry must **send the same transaction again**, not compute it again: a settlement or revaluation computed after the first attempt landed has other figures, or nothing to post. `journal.get(key)` says what was stored. So `inv-7` with key `order-7`, sent again as `inv-8`, writes nothing and returns `inv-7`.

### Reversals

<!-- doctest: skip (declarations) -->

```ts
reversal(t: Transaction, fields: Omit<TransactionFields, 'follows' | 'pending' | 'residuals' | 'rates'>): Transaction;
```

It returns `t`'s legs, their books and notes negated, in order (an output and a spend also [swap](#utxo-beads-4-and-9)), with `follows: { kind: 'reverses', id: t.id }`. Nothing is edited or deleted. It applies the rules of a transaction to `t` and to what it makes, and takes nothing else from `t`: the key, `recorded`, description and metadata are those of `fields`. `fields` with a `follows`, `pending`, `residuals` or `rates` is a `TypeError`, and a hold, void or expiry as `t` a `RangeError`: no journal could take the result.

- A journal checks that it has `t`, that the legs and the notes are its reversal exactly, in order, and that `t` has not been reversed already (`follows`). A transaction built by hand with `follows` passes the same checks. The legs are compared as a retry's are: by account, currency and value, by their books, and by what they make and spend, the scale aside, since a leg coarser than its currency's exponent reads back from JSON at the exponent.
- `follows.id` is an id, not a key.
- A reversal can itself be reversed, once, which restores the original's effect. The original stays reversed: to undo again, reverse the last one.
- `effective` is required and may not be before `t`'s (`follows`): earlier, the books would show the undoing of something not yet there. `reversal()` builds it all the same; posting it is refused. The same date removes `t` from every balance by effective date; a later date shows that it stood until then. ducat doesn't know which periods are closed. To move a wrong date, reverse on that date and post again.
- A reversed pair changes no balance in value from the later date on. A currency or a trial-balance row that the pair brought stays, at zero.

### The two dates

`effective` is when a transaction counts; `recorded` is when the books learned of it. A journal requires `recorded` (ducat reads no clock) and **refuses one earlier than the last it stored** (`recorded`); an equal one is accepted. So once something recorded after time T is stored, "the books as recorded at T" never changes, which is the reason to keep the field. Refused: accepting any order, which alters past reports without a sign. The price falls on writers whose clocks differ: each stamps the later of its own time and the last stored one, and tries again if refused. A store obeys the same rule.

`effective` has no such order: backdating is ordinary, and reports by effective date change when it happens. After a transaction recorded at 09:00, one effective last month and recorded at 09:00 is accepted; one recorded at 08:59 is refused.

## Accounts, balances and the journal (bead .3)

An account is a name: non-empty segments joined by `:`, with no white space at a segment's ends, case-sensitive (`assets:bank:eur`). White space is what `String.prototype.trim` removes, ECMAScript's WhiteSpace and LineTerminator: U+FEFF is among them and U+0085 is not. Rust's `char::is_whitespace` has it the other way round, so the port follows this set and not that function, or a stored ledger would load in one language only. There is no list of accounts to open first. A **chart** gives types to prefixes:

<!-- doctest: skip (declarations) -->

```ts
type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
journal(options?: {
  book?: string; // the currency of its book values
  chart?: Record<string, ChartEntry>;
  history?: readonly Transaction[];
}): Journal;

// at least one of the three
interface ChartEntry { type?: AccountType; floor?: readonly Money[]; outputs?: boolean }

interface Journal {
  post(t: Transaction, expect?: Expectations): { transaction: Transaction; duplicate: boolean };
  carried(on: string, account: string, currency: string): ExactMoney;
  carrying(account: string, currency: string): { quantity: Money; book: Money } | undefined;
  get(key: string): Transaction | undefined; // by effective key
  byId(id: string): Transaction | undefined;

  transactions(): readonly Transaction[]; // in the order stored
  lastRecorded(): string | undefined;
  balance(account: string, at?: { effective?: string; recorded?: string }): MoneyBag;
  available(account: string): MoneyBag;
  holds(at?: { effective?: string; recorded?: string }): readonly Transaction[];
  unspent(account: string, currency?: string): readonly Output[];
  trialBalance(at?: { effective?: string; recorded?: string }): TrialBalance;
}
interface TrialBalance {
  rows: { account: string; currency: string; debit: Money; credit: Money }[];
  totals: { currency: string; debit: Money; credit: Money }[];
}
```

- The chart starts with `assets` (asset), `liabilities` (liability), `equity` (equity), `income` (income) and `expenses` (expense). The caller's entries are added to these; one of the same name replaces that one only. The longest prefix that matches whole segments and has a property gives it, each property separately (`type`, `floor` and [`outputs`](#utxo-beads-4-and-9)): an entry without a `type` takes it from a shorter one, so `{ assets: { floor: [] } }` leaves assets assets. `post` refuses a leg whose account no prefix types (`account`), so that `asset:bank` doesn't quietly open a second set of books. A type never changes the zero rule.
- **The options, a chart entry and `at`** are refused for an unknown field as a transaction is (`TypeError`), and each of their values is read once; one set to `undefined` is absent. `options` and `at` may be left out or `{}`; `null` or a non-object is a `TypeError`. The `chart` is a plain object, as `metadata` is, since a `Map` would be read as empty; its own enumerable string keys are the prefixes, each an account name (`RangeError`). An entry set to `undefined` is absent; otherwise it is an object (`TypeError`) with at least one of `type`, `floor` and `outputs` (`TypeError` for none). An `outputs` that is no boolean is a `TypeError`. A `type` that is no string is a `TypeError`, another string a `RangeError`; a `floor` is a list of Money (`TypeError`), at most one for a currency (`RangeError`). The chart is copied. `history` is an array (`TypeError`), read by its length and indexes.
- **A balance is in the account's normal sign**: debits less credits for assets and expenses, credits less debits for the rest. It includes the account and everything under it, summed as signed amounts first and then signed by the type of the account asked for. Asking for an account that isn't a valid name, or has no type, is a `RangeError`; the account, its form and then its type, is checked before `at`; a typed one with no legs gives an empty bag. The currencies are those of the legs summed, in the order they first appear among them in the order stored (not by effective date), and a zero total stays in. Each total has the largest scale among the legs summed.
- `at` includes a transaction whose date is on or before the bound, for each bound given. `effective` takes a date only and `recorded` an instant only, in the forms above; anything else is a `RangeError` (`TypeError` for a non-string).
- `get` and `byId` take a string (`TypeError`) and return `undefined` for one that names nothing. `transactions()` returns a new frozen array each time, and the stored, frozen transactions.
- **The trial balance** has one row per account and currency among the legs `at` includes, not rolled up, sorted by account and then currency in UTF-16 code-unit order (the whole name, not segment by segment). The net is in `debit` or `credit`, never negative, the other being zero; a net of zero keeps its row. A row has the largest scale of its legs. `totals` are sorted by currency code; in each the two are equal, and have the largest scale of that currency's included legs.
- `post` first applies every rule of `transaction()` to what it is given, since `Transaction` is a structural type, and keeps its own frozen copy. Then it checks, in this order: idempotency; `recorded` is there (`RangeError`) and not too early (`recorded`); every account is typed (`account`), those of legs, notes and expectations; [books](#book-values-beads-18-12-and-9) are in the journal's currency (`book`); `follows`; the [outputs](#utxo-beads-4-and-9) it spends (`output`); what is expected to be [carried](#rounding-residuals-bead-6) (`carried`); and then [floors](#pending-transactions-bead-7) (`floor`). Which leg a message names, when several fail a check, isn't promised. It writes all or nothing.

**Cost.** `post` without expectations takes time in proportion to the transaction and the hold it resolves, however many are stored: the journal indexes them by id, by key and by the id followed. For a chart with floors it also keeps what is available in each account that has one, and with `book` the two sums of `carrying` for each account and currency. It keeps each output it has stored, and those unspent by account. `balance` and `trialBalance` read every stored leg each time, and `available` the open holds' too (the trial balance also sorts its accounts), and `transactions()` copies the list. A journal that holds running totals would not answer for past dates.

**Replay.** `journal({ book, chart, history: j.transactions() })` posts stored transactions in their order, applying every rule to them but floors, and gives the same balances and reports. A repeat within `history` is treated as `post` treats it: the same key and content is a retry, the same key with other content is refused (`key`), and a stored id with another key is refused (`id`).

A sale, its payment and the payment's reversal:

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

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
```

The reversal puts the receivable back and empties the bank:

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, reversal, transaction } from '@ducatjs/money/ledger';

const j = journal();
const at = '2026-03-01T09:00:00.000Z';
const eur = money('100', 'EUR');
const paid = transaction([debit('assets:bank:eur', eur), credit('assets:receivable', eur)], {
  id: 'pay-1',
  effective: '2026-03-02',
  recorded: at,
});
j.post(
  transaction([debit('assets:receivable', eur), credit('income:sales', eur)], {
    id: 'sale-1',
    effective: '2026-03-01',
    recorded: at,
  }),
);
j.post(paid);
j.post(reversal(paid, { id: 'rev-1', effective: '2026-03-03', recorded: at }));
j.balance('assets').get('EUR'); // → 100.00 EUR (the receivable again)
j.balance('assets:bank').get('EUR'); // → 0.00 EUR
j.balance('assets:bank', { effective: '2026-03-02' }).get('EUR'); // → 100.00 EUR
```

## Storage

`journal()` is synchronous and in memory. It holds the transactions and indexes them by id, key and followed id. It is not a database interface. A database implements this, which the first release exports as a type, with the check that the journal itself uses:

<!-- doctest: skip (declarations) -->

```ts
interface LedgerStore {
  commit(
    t: Transaction,
    expect?: Expectations,
  ): Promise<{ transaction: Transaction; duplicate: boolean }>;
}
checkCommit(
  t: Transaction,
  found: {
    byKey?: Transaction; // stored with t's effective key
    byId?: Transaction; // stored with t's id
    target?: Transaction; // the one t.follows names
    targetFollowedBy?: Transaction; // one that already follows the target
    lastRecorded?: string;
    carried?: readonly { on: string; account: string; amount: ExactMoney }[];
    supports?: readonly ('residuals' | 'rates' | 'pending' | 'floors' | 'outputs' | 'book' | 'revalues')[];
    book?: string; // the currency of the store's book values
    available?: readonly { account: string; amount: Money }[];
    outputs?: readonly { output: Output; spentBy?: string; lockedBy?: string }[];
  },
  chart?: Record<string, ChartEntry>,
  expect?: Expectations,
): 'write' | 'duplicate'; // or throws LedgerConflictError
```

With no `chart`, the five default prefixes are checked, as by `journal()`. `checkCommit` applies every rule of `transaction()` to `t` and to every transaction in `found`, reads each value once, and refuses an unknown field of `found` (`TypeError`; one set to `undefined` is absent). `lastRecorded` is an instant (`RangeError`; `TypeError` for a non-string).

**`found` is what a store holds, so it must say one consistent thing**, or it is a `RangeError`, before any conflict: a wrong query must not pass for "not found". The rule: each transaction in it is the one asked for, and is a stored one.

- `byKey` has `t`'s effective key, `byId` `t`'s id, `target` the id `follows` names, and `targetFollowedBy` comes with a `target` and follows it. A `t` without `follows` has neither.
- Each has a `recorded`, and `lastRecorded` is there and not before any of them. So a store loads `lastRecorded` on every commit, retries included.
- Two with one id or one effective key are one transaction: the same id, key, `recorded` and content.
- One with `t`'s id is also in `byId`, and one with `t`'s effective key in `byKey`.

What it can't verify is that `undefined` means there is none. Idempotency comes before `follows`, so a retry of a reversal is a duplicate even if no `target` was loaded.

`commit` must load what `checkCommit` needs, check and write **in one atomic step**, and return `found.byKey` for a duplicate. In a relational database: unique constraints on the id, on the **effective** key in a column that is never null, and on the followed id, and one row holding the last `recorded`, locked before anything else is read. That row puts commits in one line; it is the cost of the date rule. With a key column that is null for a transaction without a key, a unique constraint would let in both `x` and another with the key `x`. A store computes its own balances, or loads transactions into a journal to report them, in the order committed, which it has to keep: `recorded` doesn't give it, since transactions may share one.

ducat promises no durability, concurrency control or access control. A store that skips the check or the single step can write a retry twice.

Outputs (bead .4) are created and spent by legs, so their store is this store: a second one could not commit atomically with it. Later beads add to `found` what their checks need.

**Features.** `found.supports` lists the features a store handles. This release knows `'residuals'`, `'rates'`, `'pending'`, `'floors'`, `'outputs'`, `'book'` and `'revalues'`. An absent list means those of the first release, which are none of these. A store lists `'rates'` once it keeps them; without it, a `t` or a found transaction with rates is a `RangeError` that names the feature, before any conflict. Without `'residuals'`, `checkCommit` refuses a transaction with notes, an expectation, or a found transaction with notes (`RangeError`, naming the feature), before any conflict, so that a store written for the first release rejects notes from a newer ducat rather than dropping them. A store lists a feature only when it does all the feature needs: for this one it keeps the notes, loads `found.carried` and passes `expect` on. One that lists it and doesn't pass `expect` on can post a settlement twice, and `checkCommit` can't tell.

Two decisions about the list. A string it doesn't know is a `RangeError`, because a misspelt feature would otherwise look like a missing one and be reported as such. A value that is no array, or an entry that is no string, is a `TypeError`.

A store lists `'pending'` once it keeps the field and lets one transaction follow a hold: without it, a hold, capture, void or expiry, as `t` or in `found`, is a `RangeError`. A reversal of a capture needs it too, since `found` holds the capture. It lists `'floors'` once it loads `found.available`: without it, a chart with any `floor`, `[]` too, is a `RangeError`. It lists `'outputs'` once it keeps the two leg fields and the table of outputs and loads `found.outputs`: without it, a `t` or a found transaction with an output or spend leg, or a chart with any `outputs: true`, is a `RangeError`.

**`found.available`** holds what stands before `t` in an account and currency, by **exact account name**, in its normal sign, as the floors count it (D: the figure that `available()` would give for the account, without the accounts under it). It needs one for each account and currency whose available `t` lowers where the chart has a floor, which only a plain transaction or a hold is asked about; one missing is a `RangeError`, for a retry too. Another pair of `t`'s legs may be given and is ignored, so that a store may load one for each leg; a pair that no leg has, or one twice, is a `RangeError`. Zero is a value and must be given.

A store needs a mark on holds and two queries, run after the locked row: the open holds (those that nothing follows) and, by exact account and currency, the posted legs plus the lowering legs of open holds. The unique constraint on the followed id already allows one resolution per hold.

**`found.outputs`** holds what stands before `t` for the outputs `t` spends: one entry for each that is stored, with `spentBy` or `lockedBy` the id of the transaction or hold. One that is missing means "not stored", and the answer is reason `output`; a `RangeError` would not tell a wrong query from that. An entry for an id `t` doesn't spend, or two for one, is a `RangeError`, as are an empty `spentBy` or `lockedBy`; another field or type is a `TypeError`. The capture of a hold accepts `lockedBy` equal to `follows.id`. A reversal spends outputs too, so it needs them likewise. A retry is a duplicate whatever they say.

**An account with both `outputs` and a `floor`** is allowed: what is available there, as a floor counts it (the legs of that account alone), is the sum of its unspent outputs, and a spend or a hold that lowers it is asked. Then `found` holds both `outputs` and `available`. A floor below zero means nothing there.

A store keeps a table of outputs: the id as primary key, account, currency, amount, metadata, effective, position, `spent_by` and `locked_by`, read and written after the locked row, in the same transaction. A transaction that isn't a hold adds a row for each output leg and sets `spent_by` for each spend; a hold sets `locked_by`; and whatever resolves a hold first clears its locks.

**`found.carried`** holds, for each pair and currency of `expect`, what is stored before `t` is written, zero included, and nothing else: one missing, one not asked for or one twice is a `RangeError`, for a retry too. A store sums the numerators of each denominator in the database, then adds those sums in pairs.

## Rounding residuals (bead .6)

A residual is what rounding left out: `exact − rounded`, an `ExactMoney`, as `roundWithResidual` returns it. It is not money, so it is **never a leg**. A transaction may carry notes of it:

<!-- doctest: skip (declarations) -->

```ts
interface Residual {
  account: string; // where a settlement of it goes (a rounding or income account); not `on`
  on: string; // the account whose leg was rounded
  amount: ExactMoney; // exact − posted, debit-positive; not zero
}
// Transaction gains: residuals?: readonly Residual[]
```

For each `on` and currency, **posted + carried = exact**, where carried is the sum of the notes, kept per `on`, `account` and currency. A note is debit-positive: a debit's is the `residual`, a credit's `residual.negate()`. `on` and `account` are accounts the chart types; **`on` needs no leg**, since an amount can round to nothing. So a transaction needs a leg or a note, and may have notes and no legs. Two notes of one pair and currency are allowed. Notes are not part of the zero rule or the trial balance, and are negated by a reversal. Idempotency compares notes as it does legs, in order and by value.

**JSON**, still version 1: `residuals` follows `legs`, only when there are notes, and `legs` is always written. An amount is `{ "amount": "-3/2500", "currency": "EUR" }`, the fraction of major units; `ExactMoney.toJSON` throws on purpose, so the ledger writes it itself. The denominator is **always written**, positive, in lowest terms, so that an amount has one written form (an earlier draft allowed `"num"` alone). A reader takes an optional minus, digits, `/` and digits, without leading zeros; anything else, or a zero denominator, is a `RangeError`; a fraction not in lowest terms reads as its value. An older ducat refuses a file with notes for its unknown field.

**Carried.** `journal.carried(on, account, currency)` returns the sum of the notes of exactly that pair, zero if there are none. It doesn't include the accounts under `on`, unlike `balance`, since a settlement posts to one account; it takes no date, since a settlement must match all that is stored. A name that is invalid or untyped, or an unknown currency, is a `RangeError`; a non-string a `TypeError`.

**The journal keeps no running fraction.** With unrelated denominators one sum grows with every note, and each addition with it: measured, 2,000 such notes took 35 s that way and 0.2 s summed per denominator and then in pairs. So `post` adds each numerator to the sum for its pair, currency and denominator, in proportion to the transaction, and the sums are added in pairs when asked.

When one rounding makes two legs, the note goes on **the leg that was not really held**:

| rounding   | legs                                           | note on                                                           |
| ---------- | ---------------------------------------------- | ----------------------------------------------------------------- |
| conversion | bank +108.37 USD, trading −108.37 USD          | trading: the bank holds exactly 108.37                            |
| tax        | customer pays gross; revenue; tax payable      | tax payable, for the record; a billed tax is owed as billed       |
| interest   | receivable +0.14, income −0.14                 | the receivable: the contract's figure accrues, not the posted one |
| allocate   | every part and every leftover is whole `Money` | none: a leftover is an ordinary leg                               |

**A remainder as its own leg.** `allocate` and `split` always hand the leftover to the parts, whatever the strategy. No new function is needed: the caller truncates each share and posts what is left to the account it chooses.

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const total = money('100', 'EUR');
const parts = [3, 3, 1].map((weight) => exact(total).multiply(weight).divide(7).round('trunc'));
parts.map(String); // → ['42.85 EUR', '42.85 EUR', '14.28 EUR']
parts.reduce((left, part) => left.subtract(part), total); // → 0.02 EUR (the remainder leg)
```

`settle({ carried, on, account, ...fields })`, the fields those of a transaction but `follows`, `pending`, `residuals` and `rates`, posts the whole minor units of that carried amount, toward zero: `w` to `on` and `−w` to `account`, with a note of `−w` on `on`, so the sum `posted + carried` doesn't change and less than one minor unit stays carried. It returns `{ transaction, expect }`, or `undefined` when `w` is zero and there is nothing to post. `expect` comes with it so that a settlement isn't posted by accident without its check; `undefined` is not an error, since a monthly run over many accounts often finds nothing. Every field is checked first, so a wrong one throws when `w` is zero too. **The caller chooses what to settle**: accruals and conversion differences can be; a billed tax is not one, since 2.43 invoiced is 2.43 owed.

**Expectations.** A store commits a settlement only if the carried amount is still the one it was computed from, so two settlements can't post it twice. `post(t, expect?)`, `LedgerStore.commit(t, expect?)` and `checkCommit(t, found, chart?, expect?)` take `{ carried?: readonly { on, account, amount: ExactMoney }[] }`; an amount may be zero here. Two for one pair and currency are a `RangeError`, and `{}`, `{ carried: [] }` and `undefined` are none. The accounts named are typed by the chart, as a note's are (`account`), so that a misspelt one expecting zero doesn't pass. If what is carried differs in value, it is a `LedgerConflictError`, `carried`, checked last, after `follows`, and nothing is stored. Idempotency comes first, so the retry of a settlement that went through is a duplicate although the carried amount has changed. Replay has no expectations: they held, or did not, when each transaction was first stored.

A day's interest at 5% on 1.00 EUR posts nothing, and is a note alone; 73 days of them settle as a cent:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const day = exact(money('1', 'EUR')).percentage('5').divide(365).roundWithResidual();
day.value; // → 0.00 EUR
day.residual; // → 1/7300 EUR
day.residual.multiply(73).round('trunc'); // → 0.01 EUR
```

Interest of 5% on 1,000 EUR for 30 days (365-day year), posted daily:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const day = exact(money('1000', 'EUR')).percentage('5').divide(365);
const posted = day.roundWithResidual();
posted.value; // → 0.14 EUR
posted.residual; // → -11/3650 EUR (exact − posted)
const carried = posted.residual.multiply(30);
carried; // → -33/365 EUR
const settle = carried.round('trunc');
settle; // → -0.09 EUR (posted to the receivable)
carried.subtract(exact(settle)); // → -3/7300 EUR (still carried)
```

Tax on three 9.95 sales at 8.1% credits 2.43. A note is debit-positive and tax is a credit, so it is the residual negated, and it is left there:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const tax = exact(money('9.95', 'CHF')).percentage('8.1').roundWithResidual();
tax.value; // → 0.81 CHF
tax.residual.multiply(3).negate(); // → 243/20000 CHF
```

## Exchange (bead .5)

Currencies don't mix in one sum, so a conversion needs legs that balance each currency. They go to a **trading account**, one per pair, which `exchange` builds:

<!-- doctest: skip (declarations) -->

```ts
exchange(fields: ExchangeFields): Transaction;
interface ExchangeFields {
  from: string; // the account that gives, for a positive amount
  to: string; // the account that receives; may be `from`
  trading: string; // not `from`, `to` or `account`
  account: string; // where a settlement of what rounding left out goes
  amount: Money; // in rate.from, either sign, not zero
  rate: Rate;
  rounding?: RoundingMode | RoundingPolicy; // default halfExpand
  // and id, effective, recorded, key, description, metadata
}
```

```ts
import { money } from '@ducatjs/money';
import { convertDetailed, exchangeRate } from '@ducatjs/money/convert';

const fx = exchangeRate('EUR', 'USD', '1.083712');
const c = convertDetailed(money('100', 'EUR'), fx);
c.value; // → 108.37 USD
c.residual; // → 3/2500 USD
```

The legs, in this order, are `from` −amount, `trading` +amount, `trading` −value, `to` +value: here bank:eur −100 EUR, trading +100 EUR, trading −108.37 USD, bank:usd +108.37 USD. A value that rounds to zero has no legs in that currency. What rounding left out is one [note](#rounding-residuals-bead-6) on `trading` with `account`: exact − posted, debit-positive, which is the residual negated. The exact dollars are 108.3712, so trading's posted −108.37 is short of its exact −108.3712: the note is **−3/2500 USD**. No note when nothing was left out. The transaction's `rates` holds the one rate used.

Decided:

- **The note's account is `account`**, as in `settle` and in a note. An earlier draft said `rounding`, which everywhere else in ducat says how to round, as it does here: it is what `convertDetailed` takes. There is no `scale`, and no `strictValidity`, which reads the clock, as the ledger never does. The rate's dates aren't compared with `effective`: the caller's lookup chose the rate.
- **`amount` has either sign.** A positive one is right between accounts the books own. A customer's balance is a liability, so converting it debits EUR and credits USD, which a negative amount gives, with the value and the note mirrored. `exchange` of `−a` is the leg-for-leg negation of `exchange` of `a` in the modes that treat both signs alike (`halfEven`, `halfExpand`, `halfTrunc`, `expand`, `trunc`, `unnecessary`); `floor` and `ceil` exchange places, as do `halfFloor` and `halfCeil`. Rounding the magnitude instead would make `floor` mean `trunc`.
- **The rate is read once, as its `toJSON()` writes it**, and the amount is converted by that reading, so what is converted is what is kept. The `Rate` class isn't loaded by `/ledger`: anything with a `toJSON` that returns [a rate](#the-rates-a-transaction-keeps) is taken, and a `RateJSON`, which has none, is a `TypeError`.
- **Errors.** `trading` equal to `from`, `to` or `account` (with or without a note, so that the error doesn't depend on the amount), a rate from a currency to itself, an unknown target currency and a zero amount are a `RangeError`. An amount in another currency than `rate.from` is a `CurrencyMismatchError`: nothing is inverted for the caller.
- **The trading account is the caller's.** `equity:trading:` and the two codes sorted serves both directions; neither the name nor its type is checked.

A bank that states what it paid, and not a rate, is `impliedRate(given, received)`: those legs exactly, and no note. A trading account's balance, valued at one rate, is what has been gained or lost on the conversions through it. It is typed equity, so revaluation leaves it alone. Refused: converting a balance implicitly, which hides where the rate came from. `/ledger` converts only when asked: in `exchange`, or by `total` or `exactTotal` on a balance, which is a `MoneyBag`.

### The rates a transaction keeps

Any transaction may carry `rates?: readonly RateJSON[]`, in the order used, for conversions the caller books itself. It is **plain JSON as `rate.toJSON()` writes it**, never a `Rate` object (`TypeError`): what is stored must be plain and frozen. It is copied and frozen at every depth, each value read once. `[]` is the same as none and is left out, and so is `derivedFrom: []`. Rates aren't compared with the legs, take no part in the zero rule, and their currencies needn't be defined, since a trail may name one this program doesn't use.

`rateFromJSON` reads every rate the ledger accepts, and its `toJSON()` has the same value and trail:

- `from` and `to`: non-empty strings. `rate`: a string `ratio()` reads (a decimal of at most 1,000 places, or `num/den`), positive. `source` and `type`: strings.
- `asOf`, `availableAt`, `validUntil`: a day or an instant, in the two forms `toJSON()` writes.
- `quote`: `{ rate, per?, inverted? }` that agrees with `rate`: `rate / per`, or `per / rate` when inverted.
- `derivedFrom`: a list of the same, at most 100 levels below the rate, so that a list that holds itself doesn't exhaust the stack.

A missing `from`, `to` or `rate`, a wrong type or an unknown field at any depth is a `TypeError`; a bad value a `RangeError` (also for text `ratio()` can't read). `rateFromJSON` is more lenient: it ignores unknown fields and reads times with an offset.

**Idempotency** compares rates in order, field by field and as text, trails included (`key`); the order of an object's fields doesn't matter, since a database may change it. As text, not by value: the published digits are part of the record.

**A reversal has no `rates`**: it undoes a conversion and makes none, and `follows` names the original. `reversal()` doesn't take them (`TypeError`), and `transaction()` refuses them beside `follows.kind` `'reverses'` (`RangeError`). The notes are negated as any are.

**JSON**, still version 1: `rates` follows `residuals`, only when there are any. An older ducat refuses a file with rates for its unknown field.

## Pending transactions (bead .7)

A **hold** is a balanced transaction marked `pending: { expires?: instant }`. It is stored but not posted. Its legs say what a capture may take.

- `follows.kind` gains `'captures'`, `'voids'` and `'expires'`. A hold has at most one of them, and itself follows nothing and carries no notes. It may have `rates`: they record what the reserve was reckoned with. With both `recorded` and `expires`, `expires` is the later (D: a hold recorded expired would be a mistake of its caller).
- A **capture** is a balanced, posted transaction with a leg. One of a hold with outputs or spends has [its legs](#utxo-beads-4-and-9) exactly. For each (account, currency, sign) its total is no larger than the hold's, and it has no group the hold lacks. Totals, because a hold may have two equal legs. It releases the rest. It may have notes and rates of its own. Notes alone are refused (D: taking nothing is a void).
- One capture per hold is a choice, which keeps "how much is still held" out of the model. For several shipments, place one hold per shipment, or capture the first and hold the rest again; between the two the released funds are free, so the second hold can be refused.
- **Void** and **expire** have no legs, notes or rates: `transaction()` allows neither legs nor notes only for them. An expiry needs a hold with `expires` and a `recorded` at or after it; a capture `recorded` at or after it is refused. A void is allowed at any time. A hold stays, reserving funds and locking outputs, until the caller posts one of the two: nothing happens by itself, since ducat reads no clock.
- D: there are **no builder functions**: `transaction(hold.legs, …)` with `follows` captures in full, `transaction([], …)` voids.
- A hold can't be reversed (void it), nor can a void or expiry: they have nothing to reverse, and `reversal()` refuses all three at once. A transaction of notes alone can. A capture can, and its hold stays resolved.
- What a journal refuses because of the hold has reason `follows`, and the message names the cause: the target isn't stored or isn't a hold; it already has a capture, void or expiry; the new one is effective before it; a capture takes more than it holds, or is `recorded` at or after `expires`; an expiry of a hold without `expires`, or before it; a reversal of a hold, void or expiry.
- `available(account)` = the posted balance less the legs of open holds that lower it: those against the normal side of the account **asked for**, on it or under it. D: each lowering leg counts in full, also when the same hold has a raising leg on that account or beneath it, because a capture may take the one without the other; so a hold that moves money between two assets lowers what is available in `assets`. Pending increases don't count. It takes no date: every posted transaction and every open hold counts, so a future-dated deposit can be spent now (post it as a hold if it can't). Its currencies are those of the posted legs it counts, then those that only lowering legs of holds bring, in the order stored.
- D: `holds(at?)` gives the open holds in the order stored, expired ones included, so that a caller finds what to expire. With `at`, those that `at` includes and whose resolution it doesn't. Without it, its time is in proportion to the open holds.
- `balance`, `trialBalance` and `carried` leave holds out altogether: a hold adds no row, no currency and no place in the order. `transactions()` includes holds, voids and expiries, so whoever sums it or a table of legs leaves out those with `pending`.
- **Floors.** A chart prefix may set `floor?: Money[]`, of any sign, per currency in normal sign, a currency not listed being floored at zero. D: a deeper prefix's list replaces a shorter one's as a whole, and there is no lifting a floor below a prefix: put it on narrower prefixes.
- D: a floor holds for each account by its **exact name**, counting only the legs that name it, not those beneath it. So money in `x:child` can't be spent from `x`, though `available('x')` shows both; a shared limit over several accounts isn't offered. One sum per leg, which a database can read by equality, is why.
- A plain transaction changes an account's available by the net of its legs there that don't [revalue](#revaluation-bead-12), a hold by its lowering legs alone. It is refused (`floor`, checked after `follows` and `carried`) if that change is below zero and leaves the account below its floor, naming account, currency, what would be available and the floor. So a plain transaction that raises, or nets to zero, never is, also when the account is below already. A settlement and an exchange are plain transactions. A reversal, capture, void or expiry is never refused: they correct or complete something already recorded, and an account can be below its floor after a reversal. A capture, void or expiry never lowers what is available. [Replay](#accounts-balances-and-the-journal-bead-3) skips floors, so one added later doesn't refuse the past.
- `available` and floors leave out the legs that [revalue](#revaluation-bead-12), which move no money, so that a revaluation loss is never refused.

| kind          | legs and notes      | must follow                                   | floors  |
| ------------- | ------------------- | --------------------------------------------- | ------- |
| plain posting | legs, notes or both | nothing                                       | checked |
| hold          | legs, no notes      | nothing                                       | checked |
| capture       | legs, notes allowed | an open hold, before it expires               | not     |
| void, expiry  | neither             | an open hold                                  | not     |
| reversal      | the target's, back  | an unreversed one, not a hold, void or expiry | not     |

Only a hold is `pending`.

```ts
import { money } from '@ducatjs/money';

const posted = money('50', 'EUR');
const hold = money('30', 'EUR');
posted.subtract(hold); // → 20.00 EUR (available: a second hold of 30 would be refused)
const captured = money('25', 'EUR');
posted.subtract(captured); // → 25.00 EUR (posted and available, the rest of the hold released)
```

## UTXO (beads .4 and .9)

An **output** is a leg that can be spent once, as a whole. Spending it is a leg that is exactly its negation, its [book](#book-values-beads-18-12-and-9) too, with `spends` naming the output's id and repeating its metadata, all checked against the stored output. A journal and a store keep both; `@ducatjs/money/ledger/utxo` holds what builds and reads them.

<!-- doctest: skip (declarations) -->

```ts
interface Leg {
  account: string;
  amount: Money;
  book?: Money; // what it is carried at, see Book values
  output?: { metadata?: Readonly<Record<string, string>> }; // this leg makes an output
  spends?: { id: string; metadata?: Readonly<Record<string, string>> }; // or spends one
}
interface Output {
  id: string;
  account: string;
  amount: Money;
  book?: Money; // of the leg that made it
  metadata?: Readonly<Record<string, string>>;
  effective: string; // of the transaction that made it
}
```

**The leg.** A leg with both `output` and `spends` is a `RangeError`. Both are copied and frozen. An unknown field or a wrong type in either is a `TypeError`, an empty `id` a `RangeError`; their `metadata` follows the rules of a transaction's, so `{}` is the same as none, while `output: {}` is an output without metadata. Two legs of one transaction that spend the same id are a `RangeError` in `transaction()`. Such legs take part in the zero rule as every leg does, and a **fee** is an ordinary leg to an expense account, so inputs = outputs + fee is that rule. Refused: an implicit fee, the difference between inputs and outputs, as bitcoinjs's PSBT computes it: it would let a transaction not balance. **Change** is another output to the spender's account.

**Ids.** An output's id is `${transaction.id}:${legIndex}`, of the stored transaction, so a retry under a new id names the same outputs. A transaction id may hold colons itself: the index is what follows the last one, in decimal with no leading zero, and ids are compared as whole strings.

**Accounts of outputs.** A chart entry may say `outputs: boolean`, found by the longest prefix that has it, separately from `type` and `floor`. An account where it is `true` takes only output and spend legs, and every other account takes neither (reason `account`). D: an output leg has the account's **normal sign** (reason `account`): a voucher a shop owes is a credit output on a liability. So such an account never goes below zero, since each spend takes one output, once, whole. A balance of a parent may: a chart can put `outputs: false` on a prefix under it, which stays allowed, and the ordinary legs there count in the parent's balance. D: a residual note's `on` or `account` can't be such an account (reason `account`), since `settle` could never post there; an expectation that names one is not refused for that. **History is checked too**: replay applies these rules, so a chart can't turn an account that has ordinary legs into one of outputs. Use a new name. A store's `checkCommit` sees only `t`, so a store that changes its chart has to check that itself.

**A spend is checked against the stored output.** It is refused, with reason `output` and a message that names the id and the cause, when: no such output is stored; it is spent; a hold locks it; the leg names another account, another amount than exactly the output's negated (by currency and value, the scale aside) or other metadata; or D: the transaction is **effective before** the one that made the output, so that no balance by effective date is negative.

**Holds.** The spends of a hold **lock** those outputs until its capture, void or expiry. A lock is not a spend: the outputs still count in the balance. The hold's own outputs don't exist until captured, and take the capture's id. D: the capture of a hold that has any output or spend leg has **exactly the hold's legs, in order** (reason `follows`), and may add notes and rates of its own. Reading "of a hold that spends" literally would leave open what a partial capture of an issued output is; whoever wants another amount voids and posts anew. A capture may spend what its own hold locks.

**Reversal.** Each output leg becomes a spend of the output it made, `${t.id}:${index}`, with its metadata; each spend leg becomes an output with the same amount and metadata, and so a new id. The legs carry all of this, so `reversal(t, fields)` needs nothing else, and a journal compares these too. The reversal is refused (`output`) if one of the outputs `t` made is spent or locked. D, found by simulation: once a spend has been reversed, the transaction that made the original output **can't be reversed any more**, since that output stays spent and the restored one has another id. The way out is an ordinary transaction that spends the restored output. A reversal of the reversal works.

**Unspent outputs.** `journal()` is the in-memory implementation: `unspent(account, currency?): readonly Output[]` lists the outputs of the account and everything under it that are neither spent nor locked, in the order stored (by transaction, then leg), as a new frozen array of frozen outputs. One that a void or expiry unlocks is back in its old place. The account is refused as `balance` refuses it, and an unknown currency is a `RangeError` (a non-string a `TypeError`). It takes time in proportion to the unspent outputs under the account, not to the history. For one account of outputs with no ordinary account under it, `balance` is the sum of its unspent and locked outputs, and `available` the sum of the unspent ones. A database lists its own.

### `@ducatjs/money/ledger/utxo`

<!-- doctest: skip (declarations) -->

```ts
output(leg: Leg, metadata?: Record<string, string>): Leg;
outputsOf(t: Transaction): readonly Output[];
spend(inputs: readonly Output[], outputs: readonly Leg[], fields: TransactionFields): Transaction;
select(unspent: readonly Output[], target: Money, strategy: 'inOrder' | 'largestFirst'):
  { inputs: readonly Output[]; change: Money } | undefined;
selectExact(unspent: readonly Output[], target: Money, limit = 100_000):
  { inputs?: readonly Output[]; finished: boolean };
provenance(books: { byId(id: string): Transaction | undefined }, id: string):
  readonly { output: Output; transaction: Transaction; inputs: readonly string[] }[];
```

Each reads each of its caller's values once. A list is an array (`TypeError`). An output given to them is an object of the fields of `Output` and nothing else (`TypeError`), with a non-empty `id`, an account name, a non-zero amount and a date.

- D: `output()` marks a leg made by `debit` or `credit`, so that nobody picks a sign by hand: `output(credit('liabilities:vouchers', money('20', 'EUR')), { expires: '2027-12-31' })`. A leg that already is an output or a spend is a `RangeError`.
- D: `outputsOf()` lists the outputs a transaction makes, with their ids, so that neither callers nor stores build ids; none for a hold.
- `spend()` makes one spend leg for each input, in order, then takes the given legs as they are, ordinary ones too. It returns a transaction under the usual rules, `pending` among its fields. No input is a `RangeError`. It doesn't compare the dates: the journal does.
- D: `select()` and `selectExact()` take `target` **positive**, and give `change` zero or more, whatever the sign of the outputs, as `debit` and `credit` take amounts. The whole list is checked, not only what is taken: a `target` of zero or less, outputs of both signs or the same id twice is a `RangeError`, another currency than the target's a `CurrencyMismatchError`.
- D: `select()` returns `undefined` when the outputs don't reach the target, as `settle` does when there is nothing to post. `'inOrder'` takes outputs in the order given until the target is reached; `'largestFirst'` the largest first, ties in the order given. `inputs` are in the order taken. `change` has the largest scale of the target and the inputs. An unknown strategy is a `RangeError` (a non-string a `TypeError`). `'inOrder'` was `'oldestFirst'`, a name that would be untrue: `unspent()` lists in the order stored, which isn't age (an output of a transaction recorded late with an earlier `effective`, or one that a reversal restores, stands last), and a caller who wants another order sorts the list. Neither strategy drops an input that turns out not to be needed, nor promises the fewest.
- Consolidating is a `spend()` of many outputs to one, not a function. Expiry of a voucher is metadata: ducat reads no clock and refuses nothing for it, so filter before selecting.

**`selectExact()`** looks for inputs that sum to the target exactly. D: the search is fixed, so that a port gives the same answer. The outputs are sorted largest first, ties as given, and looked at in that order; one is taken if it fits in what is left of the target, else skipped together with every output after it of the same value, since none of those fits either. A branch stops when what is taken and all outputs not yet looked at can't reach the target; the search then goes back to the last output taken, drops it, and skips all outputs after it of the same value. Each output looked at is a **step**; one skipped with others of its value is not looked at. It ends when what is taken is the target (`inputs`, in the order given, and `finished: true`), when there is nothing to go back to (`finished: true` and no `inputs`: none exist), or before a step past `limit` (`finished: false` and no `inputs`: not known). `limit` is a positive safe integer (`RangeError`; `TypeError` for a non-number). It is not recursive. Amounts of many different values can use up any limit, so `finished: false` is an ordinary answer: fall back on `select()`.

**`provenance()`** walks from an output to where it came from, breadth first, each output once: the output, the transaction that made it, and `inputs`, the ids that transaction spends in the output's currency, in leg order; then those, in turn. It goes through reversed spends like any other. UTXO doesn't say which input paid which output, and ducat doesn't invent it. An id that names no output stored, the output of a hold, or an input that `books` doesn't have is a `RangeError`. It is not recursive.

A spend of a 50 EUR voucher for 30 EUR of goods:

```ts
import { money } from '@ducatjs/money';

const voucher = money('50', 'EUR');
const goods = money('30', 'EUR');
voucher.subtract(goods); // → 20.00 EUR (change, a new output)
```

### Lots (bead .9)

A **lot** is an output whose leg has a [book value](#book-values-beads-18-12-and-9): its quantity is `amount`, its cost is `book`. There is no second field, so a lot's cost and the books can't disagree. Lots live in accounts of outputs, in a currency other than the books'.

<!-- doctest: skip (declarations) -->

```ts
buy(fields: BuyFields): Transaction;
sell(fields: SellFields): { transaction: Transaction; cost: Money; gain: Money };
oldestFirst(outputs: readonly Output[]): readonly Output[];
newestFirst(outputs: readonly Output[]): readonly Output[];

interface BuyFields extends TransactionFields {
  to: string; // gets the lot
  from: string; // pays for it
  trading: string;
  amount: Money; // the quantity, positive
  cost: Money; // in the books' currency, zero or more
  lotMetadata?: Readonly<Record<string, string>>;
}
interface SellFields extends TransactionFields {
  lots: readonly Output[]; // taken in the order given
  amount: Money; // the quantity sold, positive
  to: string; // gets the proceeds
  trading: string;
  proceeds: Money; // in the books' currency, zero or more
  gain: string; // the account of the gain or loss
}
```

**The day of acquisition** is the lot's metadata `acquired`, `'YYYY-MM-DD'`. An output's `effective` can't serve: what stays of a lot sold in part is a new output, made on the day of the sale. D: `buy` sets `acquired` to the transaction's `effective` unless `lotMetadata` gives one, which must be a real date (`RangeError`); it may be before or after `effective`, being the caller's figure. A price, a rate or a reference can be further metadata; the exact unit price is `impliedRate(amount, cost)` of `/convert`.

D: the lot's metadata is `lotMetadata`, not `metadata`: the fields of `buy` and `sell` that are not named above are those of `transaction()`, `pending`, `key`, `rates`, `residuals`, `follows`, `description` and the transaction's `metadata` among them, and `metadata` means there what it means in every other builder.

**`buy`** makes, in this order: on `to`, `+amount` as an output with book `cost`; on `trading`, `-amount` with book `-cost`; on `trading`, `+cost`; on `from`, `-cost`. A lot received for nothing has `cost` zero and only the first two. `amount` of zero or less, a `cost` below zero or in the currency of `amount` and a `trading` or `from` equal to `to` (whose ordinary legs a journal would refuse) are a `RangeError`.

**Order.** `oldestFirst` and `newestFirst` return a new array of copies, by `acquired`, or `effective` where a lot has none, earliest or latest first. Both keep ties in the order given, so `newestFirst` is not `oldestFirst` backwards. A malformed `acquired` is a `RangeError`: a wrong day would take the wrong lot without a word. They take any outputs, with or without books. **The order of `unspent()` is not the order of acquisition**: it is the order stored, and what stays of an old lot sold in part stands last. In a model of random purchases and sales, selling in that order took another lot than FIFO 3,700 times in 15,700 sales. So is it with lots of one day: ties are in the order given, which for `unspent()` is not the order bought.

**`sell`** takes `lots` in the order given until `amount` is reached and leaves the others alone: FIFO is `lots: oldestFirst(books.unspent(account, 'ACME'))`, LIFO the same with `newestFirst`, and named lots are the caller's own list. Each lot taken is spent whole, the last one too: what it has above `amount` goes back to the lots' account as an output, with the lot's metadata and its share of the cost. D: a lot without `acquired` gives this **rest** `acquired` = the lot's own `effective`, or the day would be lost. A reversal of the sale restores a lot with the metadata the spend leg repeats, so a lot without `acquired` comes back dated by the reversal: give `acquired` when you make a lot by hand. D: `sell` reads `acquired` of no lot it takes beyond whether it is there, and copies a malformed one to the rest: the lot is stored as it is, a spend must repeat its metadata, and refusing the sale would not mend it. The ordering functions refuse it. `spend` the lot into an output with the right one.

**The cost** of the part sold of the last lot is [`averageCost`](#book-values-beads-18-12-and-9)`(lot, sold, 'trunc')`, the lot's amount and book as `quantity` and `book`: `book × sold ÷ quantity`, cut toward zero at the decimals of that lot's book, at least its currency's. The rest keeps the book less that, so the two add to it. That is the split of `allocate(book, [sold, kept], { remainder: 'last' })`; D: `sell` doesn't import `allocate`, which would add 1.6 kB to the entry for one division. The rest has the largest scale of `amount` and the lots taken; `cost` is the sum of the books sold, at the largest scale of their books, `gain` is `proceeds - cost`, negative for a loss.

The legs of a sale, in order: a spend of each lot taken; the rest, if any; on `trading`, `+amount` with book `+cost`; on `trading`, `-cost`; on `gain`, `-(proceeds - cost)`; on `to`, `+proceeds`. Legs of zero are left out. So after a `buy` and after a `sell`, what `trading` got sums to zero in books and amounts of the books' currency. D: there is **one `gain` account**, for gains and losses: a caller who wants two posts a transfer.

`proceeds` of zero is a lot written off. It is in the books' currency (`CurrencyMismatchError`): a sale for a third currency is two transactions, a sale for what the proceeds are worth in the books' currency and an exchange. A fee is a leg or a transaction of the caller's own: paid on an expense account it leaves the gain as it is; taken off `proceeds` it lowers it. ducat takes no position on which is right for any tax or accounting rule.

**What `sell` refuses.** A `RangeError`: no lots; an `amount` of zero or less, or more than the lots hold; the same id twice; lots of different accounts; a lot without a book, books of different currencies, or an amount below zero (a position owed: not offered yet); `proceeds` below zero; `to`, `trading` or `gain` equal to the lots' account. A `CurrencyMismatchError`: a lot or an `amount` of another currency than the first lot's, `proceeds` in another currency than the books'. **All lots are checked**, those after the last one needed too, and every account name, also of a leg that is left out. Each value is read once. `sell` compares no dates and doesn't know what is spent: the journal does, so of two sales that were built from one lot the second is refused (`output`). Sell only lots that are effective on the day of the sale.

**Holds.** A `sell` with `pending` is a hold: it locks the lots, and its capture has exactly its legs (`transaction(hold.legs, …)` with `follows`), so the cost and gain are those reckoned when it was built. The rest exists from the capture on; other proceeds need a void and a new sale. The lot of a `pending` `buy` has `acquired` of the hold's `effective`, unless given.

**Reports** of lots are sums over `unspent()`, not functions: the quantity held, its cost, its value at a rate the caller gives and the difference, the unrealised gain. Convert the total quantity once: the rounded values of single lots need not add up to it, and `allocate` gives each its share. `unspent()` shows the lots of today; for those of an earlier day, replay the history up to it.

**Average cost** is the alternative for an account **without** outputs: `carrying` and [`averageCost`](#book-values-beads-18-12-and-9). An account is one or the other. **Moving a lot** between two accounts of outputs is a `spend` whose output repeats metadata and book. A lot without `acquired` is given one then, its `effective`, or it would be dated by the move.

```ts
import { money } from '@ducatjs/money';
import { allocate } from '@ducatjs/money/allocate';

// 10 shares bought for 1,000.00; 4 sold, so 6 stay.
const [sold, kept] = allocate(money('1000', 'EUR'), [4, 6], { remainder: 'last' });
sold; // → 400.00 EUR
kept; // → 600.00 EUR
```

## Book values (beads .18, .12 and .9)

Revaluation and gains need the cost of foreign balances in the reporting currency. A leg may carry it: `book?: Money`, what its amount is carried at there, and `journal({ book: 'EUR' })` names the one currency. Bead .18 built the books, `carrying` and `averageCost`, bead .9 [lots](#lots-bead-9) and bead .12 [revaluation](#revaluation-bead-12).

`book` **is** the caller's figure: ducat checks its sign and that the books sum to zero, not that it is right. It **is not** a claim that the books satisfy an accounting standard.

<!-- doctest: skip (declarations) -->

```ts
interface Leg {
  account: string;
  amount: Money;
  book?: Money; // signed as the amount is, or zero
}
debit(account: string, amount: Money, book?: Money): Leg;  // book positive or zero
credit(account: string, amount: Money, book?: Money): Leg; // book positive or zero, stored negated

journal(options?: { book?: string; chart?; history? }): Journal;
interface Carrying { quantity: Money; book: Money }
interface Journal { carrying(account: string, currency: string): Carrying | undefined }
averageCost(of: Carrying, sold: Money, rounding?: RoundingMode): Money;
```

**The leg.** `book` is copied, frozen and read once; a value that isn't Money is a `TypeError`. D: `debit()` and `credit()` take it positive or zero, as they take the amount, so that nobody picks its sign by hand; a negative one is a `RangeError`.

**The rules of a transaction.** One where any leg has `book` is a transaction with books, in **the books' currency**, and then:

- every leg in another currency has a `book`, **of the sign of its amount or zero** (a small part of a lot rounds to 0.00);
- a leg in the books' currency has none: its amount is its own book;
- all books are in one currency;
- books plus amounts in the books' currency sum to zero.

Each breach is a `RangeError`. D: the last is an `UnbalancedTransactionError` whose `imbalances` holds that one sum, at the largest scale of the books, with the message `Unbalanced book values: EUR 1.00`: the difference is what a caller has to find. It is checked after the ordinary zero rule, which holds as before; since the amounts in the books' currency then sum to zero by themselves, it says that **the books sum to zero**. So a purchase of a foreign currency passes through a [trading account](#exchange-bead-5), whose leg carries the other book. Notes don't count. A transaction without any `book` is allowed, whatever its currencies.

**The books' currency of a journal.** `journal({ book: 'EUR' })` names it; an unknown currency is a `RangeError` (a non-string a `TypeError`). D: a transaction with books is refused, with the new conflict reason `book`, by a journal without `book` or with another one. It is checked right after `account`, in replay too: the same transaction is right in other books, as it is with another chart. So it is no rule of `transaction()`.

**Carrying.** D: `carrying(account, currency)` is the sums over the posted legs in `currency`, and those that [revalue](#revaluation-bead-12) it, of **exactly that account** (as `carried`, not rolled up, since a sale posts to one account), open holds left out: `quantity` of the amounts in `currency` and `book` of their books, plus the amounts of the legs that revalue it. Each is at the largest scale summed, and at least its currency's exponent; both are zero when there is no leg. It is **`undefined` when some leg there in `currency` has no book**: the cost isn't known, and a sum of the others would look like one. That stays so after the leg is reversed. It is a `RangeError` in a journal without `book`, for the books' currency itself, and for an account or currency that `carried` would refuse (`TypeError` for a non-string currency). The journal keeps the sums as it stores, so without [a bound](#revaluation-bead-12) it takes no time in proportion to the history.

`settle()` and `exchange()` build legs without books, so one of theirs in another currency than the books', once posted, leaves `carrying` of its account `undefined`. A caller who keeps books adds them before posting: the legs are data, and `transaction()` takes them again with the rest of the fields.

**Average cost.** D: `averageCost({ quantity, book }, sold, rounding)` is a plain function of what `carrying` returns, not of a journal, so that a store with its own database can use it. It is `book × sold / quantity`, rounded **once**, halfExpand by default, at the larger of the exponent of the book's currency and the book's scale: at a coarser one, rounding up could exceed a book of 0.005 and break the sign rule. The whole quantity takes the whole book. D: `rounding` is a mode (`null` counts as left out, as elsewhere in ducat), not a [policy](../reference/money.md): a policy chooses its own scale and step, and could round past the book.

D: `sold` is positive and the cost zero or positive, for an asset and a liability alike, since paying back part of a foreign loan is the same sum. A `TypeError` for an argument of a wrong type or a field of `of` other than the two; a `RangeError` for a `sold` of zero or less or more than there is (the magnitude of `quantity`), a quantity of zero and a book of the other sign than the quantity; a `CurrencyMismatchError` for a `sold` in another currency than the quantity. So the cost never exceeds the book, in any mode, and selling to the end leaves zero.

**No expectation guards an average cost.** A purchase stored between the computation and the sale changes the average, and the sale keeps the older one. No money is lost, since what isn't taken stays on the account; it can leave a book on no units. So can reversing an earlier purchase after a sale: buy 14 for 14.00, buy 54 for 46.00, sell 14 at the average book of 12.35, reverse the second buy: 0 units, book 1.65 (other figures leave it negative). The reversal is **not refused**, since it corrects the record. A [revaluation](#revaluation-bead-12) takes the carrying to the value of the quantity, here 0, which clears it.

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';

const sold = exact(money('60', 'EUR')).multiply(14).divide(68).round(); // 68 units carried at 60.00
sold; // → 12.35 EUR
money('14', 'EUR').add(money('46', 'EUR')).subtract(sold).subtract(money('46', 'EUR')); // → 1.65 EUR
```

**Everything else** leaves books out: balances, the trial balance, `available`, floors and `carried` read a leg's amount, never its `book` (for a leg that revalues, see [balances](#revaluation-bead-12)). A [reversal](#reversals) negates them. [Idempotency](#idempotency) compares them by value, as amounts (reason `key`). A capture's books are its own and aren't compared with its hold's, except where its legs must be exactly the hold's ([outputs](#utxo-beads-4-and-9)).

**Outputs.** `output()` keeps a leg's `book`, and `Output` has it, so `outputsOf`, `unspent` and a store's table do. A spend negates the stored book as it does the amount: another value, a book where the output has none, or none where it has one is reason `output`. So the reversal of a spend restores it. When part of an output is spent, the caller gives the change output its share: the book less `averageCost` of the part spent, so that the two sum to the whole. An output in another currency than the books', made without a book, can only be spent by a transaction without books; one in the books' currency never has a book, and is spent with books or without.

**JSON.** `book` follows a leg's `amount`, `{ amount, currency }`, only where there is one, in version 1 still, and is read as an amount is.

**Stores.** D: `found.book` is the currency of the store's books, and `'book'` a new [feature](#storage). A store lists it once it keeps the leg's book, in its outputs too. Without it, a `t` or anything found with a book, or a `found.book`, is a `RangeError` that names the feature, before any conflict. With the feature and no `found.book` the store's books are in no currency, so a transaction with books is reason `book`. The sums of `carrying` are a query over the stored legs.

### Revaluation (bead .12)

A leg in the books' currency may say `revalues: 'USD'`: it changes what the account's USD is carried at, not the USD. `revalue` builds the transaction that takes each balance named to its value at a given rate.

<!-- doctest: skip (declarations) -->

```ts
interface Leg {
  revalues?: string; // never with book, output or spends
}
interface Journal {
  carrying(account: string, currency: string, at?: { effective?: string; recorded?: string }): Carrying | undefined;
}

// @ducatjs/money/ledger/revalue
revalue(about: {
  balances: readonly { account: string; quantity: Money; book: Money }[];
  rates: readonly Rate[];
  gain: string;
  rounding?: RoundingMode | RoundingPolicy;
  id; effective; recorded?; key?; description?; metadata?;
}): Transaction | undefined;
```

**The leg.** D: `revalues` is a known currency code other than that of the leg's amount. A non-string is a `TypeError`; an unknown code, the amount's own, a leg that has `book`, `output` or `spends` beside it, or one in a hold, is a `RangeError`. It is read once, as the rest of a leg.

D: a leg with `revalues` alone makes its transaction one with books, **in the currency of its amount**, wherever it stands among the legs: every leg in another currency then needs a book, all in that one (two books' currencies are a `RangeError`), and they sum to zero.

**The journal.** The amount's currency is the journal's `book`, or the reason is `book`. D: the account is an asset or a liability, else reason `account`, checked before `book`: income, expenses and equity are not carried at anything, and a [trading account](#exchange-bead-5) is equity. An account of outputs takes outputs and spends only, so it refuses such a leg. The account need never have held the currency. `checkCommit` refuses the same.

D: **a capture with such a leg** is reason `follows`. A hold can't have one, and it moves no money, so the capture would pass for a part of what is held.

**Carrying.** The legs that revalue a currency add their amounts to the `book` of the account's balance in it, not to its `quantity`, and never make it `undefined`. With `at`, `carrying` sums the posted legs that the bounds include, as `balance` reads them, and `undefined` is judged on those. D: without `at`, or with neither bound, it takes the sums the journal keeps, in no time in proportion to the history; with a bound it reads the history.

**Balances.** `balance` and the trial balance count such a leg as the amount it is, so the account's balance **in the books' currency** holds the differences. Don't value the account from its balance, which would count them twice: 100 USD bought for 92.00 EUR and revalued at 0.95 holds 100.00 USD and 3.00 EUR, and 100 × 0.95 + 3 is 98.00, not the 95.00 it is worth. What an account is worth in the books' currency is the sum of `leg.book ?? leg.amount` over its posted legs, if every leg in another currency has a book. D: `available` and floors leave these legs out: they move no money, so a loss is never refused and a gain gives nothing to spend.

**`revalue`.** D: the caller names the accounts and passes what each is carried at, as `carrying(account, 'USD', { effective: day })` returns it, so that `revalue` needs no journal and no chart, a store can use it, and which accounts to revalue stays the caller's decision.

- A balance's value is its `quantity` × its rate, rounded **once**, to the books' currency's exponent, by `rounding`: a mode, halfExpand by default, or a policy, which rounds to its own scale and step.
- The difference is the value less `book`. The legs are, for each balance in the order given, the difference on its account, which revalues the currency of the quantity, and the negation on `gain`; none for a difference of zero. Afterwards each balance is carried at exactly its value. D: one pair for each balance, so that the gain account says which account each amount is from.
- When no balance differs, `revalue` returns `undefined`.
- `rates` are `Rate` objects from a currency of the balances to the books' currency, read as [`exchange`](#exchange-bead-5) reads its rate. D: none is inverted or chained, so a rate from the books' currency is not used, and their dates aren't compared with `effective`. The transaction keeps those that valued a quantity, each once, in the order first used; others are ignored. A quantity of zero is worth nothing at every rate, so it needs none, and what is left of its book is taken off.
- D: no residual note. A revaluation says what a balance is worth and converts nothing: the next one starts from the books again. The sum of rounded values can differ from the rounded sum.

D: a `RangeError` for no balances; an account twice with the same currency; a quantity in the books' currency; books of two currencies; `gain` among the accounts; two rates from one currency to one other; a rate from a currency to itself; and a quantity that is not zero without a rate, naming the pair. A `TypeError` for a balance without `quantity` or `book`, which is what spreading an `undefined` from `carrying` leaves: some leg of the account has no book. A `TypeError` also for a rate that isn't a `Rate` and a `rounding` that isn't a mode or a policy, `null` among them, as `exchange` has it. The other fields are a transaction's and are checked as `transaction()` checks them. All of this is checked before anything is built, also when nothing differs. A liability is negative in `quantity` and `book` and works as it is; a book of the other sign than its quantity is taken as it is, and set right.

**Reversals** keep `revalues` and negate the amount. A reversal whose legs differ in `revalues` is reason `follows`.

**Reverse it, or don't.** Both ways come to the same total gain once everything is sold, and split it differently between unrealised and realised. 100 USD bought for 92.00 EUR, revalued at 0.95 on the last day of the month, sold in the next for 95.00 EUR:

| step                           | reversed                                                                                           | left in place                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| buy 100 USD for 92 EUR         | bank:usd +100 USD (92), trading −100 USD (−92), trading +92 EUR, bank:eur −92 EUR                  | the same                                          |
| revalue at 0.95                | bank:usd +3 EUR revalues USD, income:fx −3 EUR                                                     | the same                                          |
| on the next period's first day | bank:usd −3 EUR revalues USD, income:fx +3 EUR                                                     | nothing                                           |
| sell 100 USD for 95 EUR        | it leaves at 92: bank:usd −100 USD (−92), trading +100 USD (92), trading −95 EUR, bank:eur +95 EUR | it leaves at 95: the same with 95 in the brackets |
| realised: proceeds − cost      | trading +3 EUR, income:fx −3 EUR                                                                   | nothing                                           |

The gain realised by a sale is its proceeds less the cost it took (`averageCost`), and is posted from the trading account. What is still to be realised on a trading account is its legs in the books' currency **plus** the books of its other legs, a debit positive: −3 and 0 reversed, −3 and +3 left in place. Closing it by its balance in the books' currency alone is the same only while no revaluation stands unreversed at the time of the sale; else it counts the gain twice. Left in place, the dollar account also keeps a debit of 3.00 EUR on no dollars, and the trading account a credit of 3.00 EUR, which cancel.

A revaluation that is to be reversed: **post the reversal right after it**, dated the next period's first day. Until it is stored, `carrying` without `at` includes the unrealised part, and `averageCost` gives some of it to a sale.

**Once a period.** A second `revalue` of the same day, from `carrying` at that day, returns `undefined`; after a late posting it gives only the rest. Two processes can compute at once, so give the transaction a [key](#idempotency) of the period and the number of the closing, such as `fx:2026-03:1`: the second to post writes nothing, or is refused with reason `key` if its figures differ. A closing after a late posting takes the next number, and its reversal follows it.

[Idempotency](#idempotency) compares `revalues`. **JSON**: `revalues` follows a leg's `amount`, only where there is one, in version 1 still. **Stores**: `'revalues'` is a [feature](#storage). A store lists it once it keeps the leg's `revalues` and leaves such legs out of what is available. Without it, a `t` or anything found with such a leg is a `RangeError` that names the feature, before any conflict (`'book'` is named first). The sums of `carrying` add such legs to the books of the currency revalued, and nothing to its quantity.

```ts
import { money } from '@ducatjs/money';
import { convert, exchangeRate } from '@ducatjs/money/convert';

const value = convert(money('100', 'USD'), exchangeRate('USD', 'EUR', '0.95'));
value; // → 95.00 EUR
value.subtract(money('92', 'EUR')); // → 3.00 EUR (unrealised: value less carrying)
money('-95', 'EUR').add(money('92', 'EUR')); // → -3.00 EUR (left in trading: a gain)
```

## Reconciliation (bead .10)

`@ducatjs/money/ledger/reconcile` answers two questions about a processor's payout: where do my records and the processor's differ, and what do I book for each item it settled. The caller parses rows into entries; statement and report parsers are another bead (.14). Its points marked D were decided by the coordinator and replace an earlier sketch.

<!-- doctest: skip (declarations) -->

```ts
interface Entry<Data = unknown> {
  id: string; // what both sides are matched by
  amount: Money; // what was charged, in the charge's currency
  settled?: Money; // the gross in the currency of the processor's balance; default `amount`
  fee?: Money; // what the processor kept: positive a cost, negative given back; default zero
  net?: Money; // settled - fee
  rate?: Rate; // from the currency of `amount` to that of `settled`
  date?: string; // kept as given, not compared: a payout settles days later
  data?: Data; // the caller's own, such as its row
}
reconcile(ours: readonly Entry[], theirs: readonly Entry[]): {
  matched: { ours: Entry; theirs: Entry }[];
  differences: {
    ours: Entry;
    theirs: Entry;
    fields: { field: 'amount' | 'settled' | 'fee' | 'net'; ours: Money; theirs: Money; difference?: Money }[];
  }[];
  onlyOurs: Entry[];
  onlyTheirs: Entry[];
  totals: { settled: MoneyBag; fee: MoneyBag; net: MoneyBag }; // of `theirs`
};
settlement(fields: ItemFields): Transaction | undefined;
interface ItemFields {
  theirs: Entry;
  from: string; // the receivable
  to: string; // what the processor owes or pays
  fees: string | readonly { account: string; amount: Money }[];
  trading?: string;
  ours?: Entry; // with `difference`
  difference?: string;
  // and id, effective, recorded, key, description, metadata
}
```

### An entry

D: the sketch had no `net` and no settled amount, so a payout could not be added up. All amounts are signed: a refund is negative. `id` is a non-empty string. D: an optional field that is `undefined` is left out, since `stripeRate` returns that; an unknown field is a `TypeError`, so that `fees` for `fee` isn't passed over. D: `data` is handed back untouched: neither copied, frozen nor looked into. An entry is an object (`TypeError`), its amounts are `Money` (`TypeError`) and `date` a string (`TypeError`).

D: `fee` and `net` are in the currency of `settled`. That currency is the one of whichever of `settled`, `fee` and `net` is given (they must all be the same), and of `amount` when none is. Of the three any may be left out:

| given                        | the others                                           |
| ---------------------------- | ---------------------------------------------------- |
| all three                    | must agree: `settled - fee = net`, by value          |
| `fee` and `net`              | `settled = fee + net`                                |
| `settled` and `net`          | `fee = settled - net`                                |
| `settled`, and `fee` or none | `net = settled - fee`, `fee` being zero if left out  |
| `fee` alone                  | `settled` is `amount`, `net = amount - fee`          |
| `net` alone                  | `settled` is `amount`, `fee = amount - net`          |
| none                         | `settled` is `amount`, `fee` zero, `net` is `amount` |

With `fee` or `net` alone in another currency than `amount`, `settled` cannot be `amount`, so another of the three is needed (`RangeError`). Derived amounts are exact, with the larger scale of the two they come from. `settled` in the currency of `amount` must equal it by value, and one of the opposite sign to `amount` is refused; zero passes on either side. All of this is a `RangeError`, also where the arithmetic of `Money` would throw a `CurrencyMismatchError`, which is a `TypeError`; its message names the side, the entry's place and its id.

`rate` is a `Rate`, read once through its `toJSON()` as [`exchange`](#exchange-bead-5) reads one, from the currency of `amount` to that of `settled` (`RangeError`). D: one from a currency to itself is taken if it is exactly 1, since `adyenRate` returns that for a row that wasn't converted, and is never kept in a transaction's `rates`; any other such rate is a `RangeError`.

### Matching

D: entries are matched by `id`, compared as whole strings. There is no tolerance and nothing is matched by amount or date alone, with no option for it. An id may occur more than once on a side, since a charge booked twice is just what this should find. Entries of one id are paired first where `amount` is equal (by value, whatever the scale), each entry of `theirs` in its order taking the first one left in `ours`; then the rest of both, in the order given. What is left over is `onlyOurs` or `onlyTheirs`. So no id is left on both sides, and as many pairs agree in `amount` as can. Two entries equal in id and amount but not in fee pair in the order given, and so may show two differences that cancel.

D: a pair is in `matched` if it agrees in everything **both sides state**, and in `differences` otherwise. A side states:

- `amount`, always;
- `settled`, if it gave `settled`, or both `fee` and `net`;
- `fee` and `net`, if it gave `fee` or `net`.

A default isn't a statement: books that don't know the fee don't differ from a report that does. Two amounts agree if their currency and value are the same. `fields` lists, in the order above, those both state that don't agree, each with the two amounts and `difference = theirs - ours`, left out where the currencies differ. Rates aren't compared; what they lead to is.

`matched`, `differences` and `onlyTheirs` are in the order of `theirs`, `onlyOurs` in that of `ours`. An entry in a result is **as it was given**, without the fields left out and without the derived ones, so that a default doesn't become a statement when `onlyOurs` is reconciled again with the next payout. Its `Money` is copied; its `rate` and `data` are the caller's objects. The result is frozen, `data`, `rate` and the bags of `totals` aside: a `MoneyBag`, and a sum of two or more entries of a currency in it, are immutable by their types and the core leaves them unfrozen. Both lists are arrays (`TypeError`); each, each entry and each value of one is read once. Time is in proportion to the entries, also when all share one id.

D: `totals` adds up `settled`, `fee` and `net` of every entry of `theirs`, each a `MoneyBag` as `balance` returns one, so a currency that sums to zero stays. The caller compares `net` with the payout: that comparison is the point. The payout's own row in a report isn't an item, so the caller takes it out first.

### Booking an item

D: `settlement` returns the transaction that books one item of the processor's, or `undefined` when there is nothing to post, as `settle` does. It takes an entry and not a whole result, so that each item has its own id and a retry is harmless. Its `fields` are a transaction's but `follows`, `pending`, `residuals` and `rates`, checked also when there is nothing to post. The **key** must name the processor's row, not the id both sides are matched by: a charge and its refunds often share that one, and with it as the key the second of two equal refunds is a repeat and is not booked.

It books what the processor did. The legs, in this order, those of zero left out:

| case                                         | legs                                                                                        |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `settled` in the currency of `amount`        | `from` −settled; `fees` +fee; `to` +net                                                     |
| two currencies, with `trading`               | `from` −amount, `trading` +amount, `trading` −settled, `fees` +fee, `to` +net               |
| two currencies, with `ours` and `difference` | `from` −ours.settled, `difference` +(ours.settled − theirs.settled), `fees` +fee, `to` +net |

`fee` and `net` are those of `theirs`. `rates` holds `theirs.rate`, in the two-currency rows, if one is given; a store then needs the feature `'rates'`. Each leg keeps the scale of the amount it comes from.

- The second row is for a receivable booked in the charge's currency. Its legs have no [books](#book-values-beads-18-12-and-9), as `exchange`'s haven't: in a store with books, `carrying` of the receivable is `undefined` after them, unless the caller adds them.
- The third is for a receivable booked in the settlement currency at a rate of one's own: `ours.settled` is what was expected. `ours.id` must equal `theirs.id` and `ours.amount` that of `theirs` by value, and both `settled` be in one currency other than the charge's (`RangeError`). `ours` without `difference`, or the reverse, and either of them beside `trading`, is a `TypeError`.
- D: in one currency a given `trading` has no legs and is no error, so that one call serves every row of a payout.
- D: two currencies with neither `trading` nor `difference` is a `RangeError` that says which to give.
- D: a difference in `amount` is never booked away. With one currency, what the processor settled is booked, so 99 for 100 leaves 1 on the receivable, where it is seen. ducat doesn't know why it is missing; the caller posts that.
- D: there is no residual note. The processor rounded, by a rule ducat doesn't know, and what it settled is what is owed; nothing is carried to a later day. What stands on `trading` is the result of the exchange, as in `exchange`.

`fees` is required, also for a fee of zero (`TypeError`): an account, or a list of `{ account, amount }` whose amounts, in the currency of the fee, sum exactly to it (`RangeError`), for a processor that splits it into its fee and tax. Each gives a leg, in the order given. An empty list is only for a fee of zero. D: `from`, `to` and `trading` must each differ from every other account named, whatever the amounts (`RangeError`); `difference` may be one of the fee accounts, and an account may stand twice in the list.

With every amount negated, those of `ours` and of the fee parts too, and the same rate, `settlement` gives the same legs, negated.

### Processors

D: there is no function for Stripe or Adyen, since the caller parses the rows and a few lines make an entry; the [how-to](../how-to/reconcile-a-payout.md) has tested examples. No claim is made about how either rounds or when it pays.

## Invoicing (bead .11)

`@ducatjs/money/ledger/invoice` posts an `Assessment` of [the tax design](tax-design.md) as a transaction: the sale's or the purchase's side, as the caller says. It does no tax arithmetic and looks no rate up: the caller runs [`assess`](../reference/levies.md#assess), which needs only ducat-eg3.4, built with `/levies`. Its points marked D were decided by the coordinator and replace an earlier sketch. The reference is [ledger-invoice](../reference/ledger-invoice.md) and the how-to is [Post an invoice](../how-to/post-an-invoice.md).

<!-- doctest: skip (declarations) -->

```ts
invoice(assessment: Assessment, fields: InvoiceFields): Transaction | undefined;
interface InvoiceFields extends Omit<TransactionFields, 'follows' | 'pending' | 'residuals' | 'rates'> {
  as: 'seller' | 'buyer';
  party: string; // the customer owes payable in a sale; the supplier is owed it in a purchase
  net: string | Readonly<Record<string, string>>; // one account, or each line's by line id
  levies: Readonly<Record<string, string>>; // each levy's by levy id
  rounding: string; // where the adjustment and the notes go
  // and id, effective, recorded, key, description, metadata
}
```

### Reading the assessment

The assessment is read once per value and trusted for its arithmetic. What is checked is its shape (`TypeError`): it is an object; `lines`, `totals` and `conversions` are arrays; each line is an object with a string `id` and Money `net`; each total is an object with a string `id`, Money `amount` and `ExactMoney` `residual`; each conversion is an object with a `rate`; and `net`, `adjustment` and `payable` are Money. The other fields of an `Assessment` (`rule`, `gross`, `lines[].netResidual`, `lines[].levies`, `lines[].gross`, `totals[].base`, `totals[].rate`, `totals[].exact` and the other fields of a conversion) are not looked at. An id may be empty here, since it is used only to find its account. The sums are not checked: a hand-made assessment whose parts don't add up gives `transaction()`'s `UnbalancedTransactionError`, or a currency mismatch from `Money`'s `add` where one is summed.

D: `net` is one account, or an object from a line's id to its account. With an object, each line's `net` is summed per account, in order the account first appears among the lines, by `Money`'s `add` (so the sum has the larger scale, and two currencies are a `TypeError`). A line without an entry is a `RangeError` naming its id. `levies` is an object from a levy's id to its account: every total needs its entry, also when its `amount` is zero, so a missing one shows on the first document and not on the first taxed one. Entries for ids that are not lines or totals are allowed, so one map serves many rules, and are not read. Both maps are read at their own properties only: a levy named `constructor` or `__proto__` works when it is an own property, as `JSON.parse` makes it, and an inherited one does not count. Each account it reads is checked as `accountName` checks one, whatever the amount; values for other ids are not looked at.

`as` is `'seller'` or `'buyer'`; another string is a `RangeError`, and anything else a `TypeError`. `party`, `rounding` and the accounts of the maps are accounts. The fields are a transaction's header and `as`, `party`, `net`, `levies` and `rounding`; `follows`, `pending`, `residuals`, `rates` and unknown fields are a `TypeError`. D: `pending` is refused always as one of those, though a hold would only be refused by `transaction()` on a document with a residual, since a hold has no notes. Every field is checked before `undefined` is returned for nothing to post, as `settle` does.

### The legs and the notes

The legs of a sale (`as: 'seller'`), in this order, each left out when its amount is zero:

| leg       | account                              | amount                                             |
| --------- | ------------------------------------ | -------------------------------------------------- |
| party     | `party`                              | `payable`                                          |
| net       | each net account, in the order above | minus that account's sum of the lines' `net`       |
| each levy | `levies[totals[i].id]`               | minus `totals[i].amount`, in the order of `totals` |
| rounding  | `rounding`                           | minus `adjustment`                                 |

A purchase (`as: 'buyer'`) has every amount negated, leg for leg. Two levies on one account each keep their leg; no legs are merged by account, and `party`, a net account, a levy's account and `rounding` may all be the same account, each keeping its own leg. A negative levy, such as a withholding, and a credit note, the invoice with every amount and every quantity negated and the same rates, need nothing special: the signs follow the assessment, and a credit note's transaction is the invoice's negated leg for leg and note for note.

D: for each total whose `residual` is not zero there is a [residual note](#rounding-residuals-bead-6): `on` the levy's account, `account` the rounding account, and `amount` minus the `residual` for a sale and plus it for a purchase. A note stays when its levy's leg is zero, so a levy that rounds to nothing carries what it left out. The note is never for `lines[].netResidual`: D: with inclusive prices the net's residual isn't noted, as the design notes taxes only; nobody settles a rounded revenue. `transaction()` refuses a note whose `on` and `account` are the same, so `rounding` equal to a levy's account whose total has a nonzero residual is a `RangeError`; equal to a levy whose residual is zero, or to `party` or a net account, it is allowed. Posted plus notes on a levy's account is the exact levy, `-exact` for a sale and `+exact` for a purchase; a billed tax is not settled by them.

D: `rates` holds each rate of `assessment.conversions`, once, in the order of first use, as its `toJSON()` writes it. `rateOf` reads each rate once, as [`exchange`](#exchange-bead-5) does: a rate without `toJSON()` is a `TypeError`, its rules are `rateCopy`'s, and a rate from a currency to itself is a `RangeError`; a rate object that appears in several conversions is asked once. Two rates with the same text are one; none is left out of the transaction. A store that takes a transaction with residual notes or rates lists the feature `'residuals'` or `'rates'` in `supports`.

D: the legs have no [books](#book-values-beads-18-12-and-9), as `exchange`'s and `settlement`'s haven't: in a store whose books are in another currency than the assessment's, `carrying` of these accounts is `undefined` after them unless the caller adds books as [adding books to `exchange`](#exchange-bead-5) shows. D: `undefined` is returned when there is neither a leg nor a note, after every field is checked; a transaction of notes alone is possible.

### Imports are not covered

D: `invoice` posts one counterparty: `party` owes `payable` for a sale and is owed it for a purchase, and the transaction says nothing about an import, where duty is owed to customs and the price to a supplier. The how-to shows such a posting by hand from `net`, `totals` and `adjustment`, balanced.

## What it uses and what those parts lack

| ducat today                    | gives                                   | lacks, which the ledger adds                   |
| ------------------------------ | --------------------------------------- | ---------------------------------------------- |
| `MoneyBag`                     | immutable totals per currency           | accounts, dates                                |
| `ExactMoney.roundWithResidual` | value and `exact − rounded`             | JSON, carrying, settlement                     |
| `allocate`                     | exact, mirrored split                   | legs                                           |
| `addTax`, `extractTax`         | net, tax, gross                         | no residual: use `exact().percentage()` for it |
| `Fixed`, `multiplyExact`       | exact quantities and products           | nothing                                        |
| `Rate`, `convertDetailed`      | exact rate with its trail, and residual | trading legs                                   |
| `rateHistory`                  | dated rates with lookback               | nothing: it prices commodities too             |
| `adyenRate`, `stripeRate`      | the rate of one row or transaction      | no fee or net: .10 needs its own types         |

**Taxes.** The ledger takes an `Assessment` of [the tax design](tax-design.md) as it is: `payable − net − Σ totals − adjustment = 0`. `invoice()` (bead .11, [above](#invoicing-bead-11)) maps a sale to receivable `+payable`, revenue `−net`, tax payable `−amount` per levy and a rounding account `−adjustment`, **leaving out zero amounts** (no leg is zero); a purchase negates every leg. The adjustment is money and an ordinary leg. The totals' residuals, negated as the tax legs are for a sale, become notes on the tax accounts, which are not settled; a note stays when its zero leg is left out. The tax design said residuals are never posted; they aren't, and a ledger may note them. Bead .6's "residual account" is the note's `account`. Imports are not a mapping of `invoice`: only `party` is posted, so buying goods from a supplier and paying duty to customs are separate entries.

A line's quantity × price is the caller's `multiplyExact` and `roundWithResidual`, and a discount is a negative line amount of the tax design:

```ts
import { money } from '@ducatjs/money';
import { exact, multiplyExact } from '@ducatjs/money/exact';
import { addTax } from '@ducatjs/money/tax';

const gross = exact(multiplyExact(money('1.99', 'EUR'), '2.5')).roundWithResidual();
gross.value; // → 4.98 EUR (2.5 at 1.99; the residual is -1/200)
const net = gross.value.add(money('-0.50', 'EUR')); // → 4.48 EUR
addTax(net, '20').tax; // → 0.90 EUR
```

## The other beads

<!-- doctest: skip (not built) -->

```ts
// .16 translation: closing rate for assets and liabilities, average or transaction for income and
// expenses, historical for equity, the difference to a translation reserve

// .15 /ledger/beancount
toBeancount(journal, { accountNames }): string;
```

### Bank statements (bead .14)

`@ducatjs/money/ledger/statements` reads camt.053 text into statement entries, not transactions; matching and posting remain the caller's. MT940 is read by `parseMt940` (bead .19) and OFX by `parseOfx` (bead .20), both below. The [reference](../reference/ledger-statements.md) lists what was compared, what is refused and what was not read; the [how-to](../how-to/read-a-bank-statement.md) checks an account, compares balances, reconciles a payout and books it. Nothing here claims standard conformance or that a bank's files are read. Examples and fixtures are made up.

D: `parseCamt053(xml: string): readonly Statement[]` returns one statement per `Stmt`, in order: `id`; `account` with optional `iban`, `other` and `currency`; `balances` of `code` or `proprietary`, optional `subtype`, `amount` and `date`; and `entries` of signed `amount`, optional `booked` and `valued`, `status`, optional `statusCode`, `reversal`, optional `reference`, `bankReference` and `text`, and `details`. A detail has optional `amount`, `endToEndId`, `transactionId` and `text`. The result, its arrays and objects and the Money values are frozen. Optional empty fields are left out; an empty required statement id, status, amount, date or indicator is refused. `Acct` is required, but an account without either id is accepted in every version: `Id` becomes optional from .09 and refusing it on earlier versions would buy no safety. The caller checks the account before posting; `account.currency` is text as written, not validated.

D: every entry is returned; a status is never assumed booked. Plain `Sts` through .06 and `Sts/Cd` from .07 are read alike. `BOOK` is `booked`, `PDNG` is `pending`, every other code and every `Prtry` is `other` even if it says `BOOK`. Codes are trimmed of XML whitespace and `statusCode` holds that text. The page posts only `booked`: treating a missing or unknown status as booked could post money that hasn't moved.

D: an amount is signed on the account's side: `CRDT` positive and `DBIT` negative, for balances and entries alike. `RvslInd` is information and does not reverse the sign again; applying it twice can double or hide money. Amounts are decimal text, never a number. A leading `+` and surrounding XML whitespace are accepted, but a minus including `-0`, exponent or empty value is refused. At most 18 significant digits and five fractional digits count, ignoring leading zeros and trailing fractional zeros as the XSD facets do; scale is the larger of the currency exponent and the fractional digits that count. Currency is three capital letters and must be known; malformed codes are syntax errors, well-formed unknown ones range errors naming the place and code. Zero has no negative sign.

D: a balance has exactly one of `code` from `Cd` and `proprietary` from `Prtry`, so a proprietary `OPBD` cannot be mistaken for the opening code. `subtype` is the `Cd` or `Prtry` of `SubTp`, for example `INTM` for one page. These codes are trimmed and remain ISO's in other formats: MT940's `:60F:` and `:62F:` would map to `OPBD` and `CLBD`; an OFX `STMTTRN` could give the signed amount, posted date and `FITID`. This states the shape, not a reader for either format.

D: a batch is one entry, with the `TxDtls` from every `NtryDtls` in file order. Its details are not added or checked against it: posting both would count twice. A detail's own `Amt` wins, otherwise `AmtDtls/TxAmt/Amt` is used; either has its own currency, and neither means no amount. Its own indicator determines its sign, else the entry's; .02 has no detail indicator. Detail `text` joins `RmtInf/Ustrd` values and then `AddtlTxInf` with line feeds. Entry reference is `NtryRef`, bank reference `AcctSvcrRef`, and entry text `AddtlNtryInf`. Missing, `NOTPROVIDED` and `NONREF` do not furnish a unique matching id or idempotency key: retain a stable per-row identifier where needed. The result does not preserve pages, batch counts, charges, parties or entry summaries.

D: dates are `YYYY-MM-DD` as written. A `DtTm` is not shifted through a time zone; an optional zone on a `Dt` is stripped. An impossible day or non-four-digit year is refused. The reader also validates the written time and zone, refusing 24:00:00, as the reference says. D: opening plus booked entries equals closing is not enforced, because a file can be a page; the how-to makes that a caller's check and shows it fail with a missing entry.

The root is `Document` in camt.053.001.02–.13. .01 has a different structure and .14 was not compared, so both are refused with the version named. Namespace prefixes work; fields are found by place and namespace and unknown elements beside read fields are skipped. A read singleton twice, a child element inside a value, non-whitespace text beside children in a read container, no `BkToCstmrStmt` or no `Stmt` is refused. The latter cannot silently yield `[]`. The XML reader parses the entire string, iteratively, before extraction: unclosed or mismatched tags, a second root or text outside it is an error even if earlier entries were complete. Comments, CDATA, processing instructions, character references and the five predefined entities are read; tags in comments and CDATA are not entries. XML characters, bare ampersands and `]]>` in text are checked, and CRLF and CR become LF. D: DOCTYPE is refused, so no user-defined entity expands. XML names are not validated against all Unicode name ranges and text length limits from the XSDs are not enforced; this is not a general XML validator. Errors are `SyntaxError` for the format, `RangeError` for an unknown well-formed currency and `TypeError` for a non-string; XML errors give a line and known cause, extraction errors give the relevant position, without repeating an account or a name. Work is linear in the input.

**Commodities** (bead .13, built as [a how-to](../how-to/track-shares-crypto-and-points.md)) are currencies: `defineCurrency('ACME', 4)` makes a share a `Money`, and a journal and its trial balance work on it unchanged; lots (.9) are to do the same. No function, type or entry was added. Its price history is a [`rateHistory`](../reference/rate-sources.md#ratehistory) of dated tables. A price is quoted commodity to money, but a table has one base and answers only from the base to the others, so each table has the money as its base, with `inverted: true`, and the history is asked through `reversed()`, or `via()` for other currencies too. An earlier draft said a history over a table of prices is enough; it answers commodity to money with `undefined`. The definition is global and a code can't redefine an ISO one. Refused: a second quantity type, which every rule here would need twice.

```ts
import { defineCurrency, money } from '@ducatjs/money';
import { reversed } from '@ducatjs/money/convert';
import { quotedTable, rateHistory } from '@ducatjs/money/convert/history';
import { journal } from '@ducatjs/money/ledger';

defineCurrency('ACME', 4);
const prices = reversed(
  rateHistory([
    quotedTable({ base: 'EUR', inverted: true, asOf: '2026-03-06', rates: { ACME: '20.40' } }),
  ]),
);
const held = journal().balance('assets').add(money('12.5', 'ACME'));
held.total('EUR', prices, 'halfExpand', { asOf: '2026-03-06' }); // → 255.00 EUR
```

An average rate for bead .16 is an exact mean of the rates' `ratio`s, simple or weighted as the caller states, rounded only when an amount is converted.

### MT940 (bead .19)

D: `parseMt940(text: string): readonly Statement[]` shares the entry and the `Statement` types, in its own module so that importing one reader leaves out the other. The standard's text was not read and the compared implementations disagree, so it reads a bounded profile and refuses the rest rather than guessing: a fixed tag order, two framings, `RC` and `RD` signed once, years 2000 to 2099, and an entry date's year inferred as the closest within 183 days, ties refused. The [reference](../reference/ledger-statements.md#parsemt940) states the profile.

### OFX (bead .20)

D: `parseOfx(text: string): readonly Statement[]` shares the entry and the `Statement` types, in its own module. 1.x SGML is told apart by its header and read without a list of tags; 2.x is read by the XML reader of camt.053, with no fallback between them. No specification text was read and the compared implementations disagree, so it reads a bounded profile, all or nothing: signs as written, `booked` from `DTPOSTED` as written, and pending rows, corrections, per-row currencies and statement data out of place refused wherever they stand. The [reference](../reference/ledger-statements.md#parseofx) states the profile.

## Coverage of the beads

| bead | checklist items and where                                                                                                                                                                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| .2   | balanced, many currencies, immutable, the error: Transactions; property tests, Lean: Proofs                                                                                                     |
| .3   | types, normal balances, hierarchy, balances by currency and date, trial balance, journal: Accounts                                                                                              |
| .4   | spend, outputs with owner and metadata, double spend, store of unspent outputs (the journal in memory), selection, change, consolidation, provenance: UTXO, Storage; balances are the journal's |
| .5   | exchange legs, rate trail, residual, trading accounts: Exchange; in UTXO the same legs, spent and created                                                                                       |
| .6   | allocate, the remainder as a leg, tax, conversion, interest, posted + carried = exact: Residuals                                                                                                |
| .7   | holds, capture, void, expiry, available, floors: Pending; locked inputs: UTXO                                                                                                                   |
| .8   | reversals, keys, two dates, replay: Transactions, Accounts                                                                                                                                      |
| .9   | acquisition (rate and date in output metadata), FIFO, LIFO, named, gain: Lots; average: Book values (built by .18); lot reports, as examples: Lots                                              |
| .10  | Stripe and Adyen, exact, differences, fee and FX transactions from the caller's accounts: Reconciliation                                                                                        |
| .11  | discounts, inclusive, compound, totals: the tax design and `invoice()`; quantity × price: the caller's (changed below): Invoicing                                                               |
| .12  | revalue, post unrealised, reverse: Book values                                                                                                                                                  |
| .13  | holdings and price history: The other beads                                                                                                                                                     |
| .14  | camt.053 statement entries: Bank statements; MT940 is .19 and OFX is .20                                                                                                                        |
| .15  | Beancount export: The other beads, syntax to check                                                                                                                                              |
| .16  | remeasurement, translation, average rate: Book values, The other beads, standards to check                                                                                                      |
| .18  | book on a leg, the books' currency, `carrying`, average cost, books on outputs and in a store: Book values                                                                                      |

Left out: access control, persistence, a database adapter, account dimensions (use segments or metadata), tax rates.

## Prior art

Read from the npm packages named; nothing else is claimed about these products.

- **TigerBeetle** (`tigerbeetle-node@0.18.2`): a transfer is one debit account, one credit account and an amount in one ledger; transfers can be linked. Two phases (`pending`, `post_pending_transfer`, `void_pending_transfer`) with a `timeout`; accounts keep `debits_pending` and `credits_pending`; flags such as `debits_must_not_exceed_credits`; statuses such as `pending_transfer_already_posted` and `exists_with_different_amount`. Taken: two phases, one resolution, ids that make retries safe. Ours has many legs in a transaction where it links transfers.
- **Formance** (`@formance/formance-sdk@7.0.1`): a posting is a source, destination, amount and asset, so it balances by construction; a transaction has a `timestamp` and an `insertedAt`; creating takes an idempotency key, a `dryRun` and a `force` that disables balance checks; reverting can take the original's effective date.
- **Modern Treasury** (`modern-treasury@4.24.0`): statuses `pending`, `posted`, `archived`; `effective_at`; an `external_id` unique among pending and posted; reversal and partial-post links; balance and version conditions on creation; "available" is posted incoming less pending and posted outgoing, which is this design's.
- **Bitcoin** (`bitcoinjs-lib@7.0.5`, `coinselect@3.1.13`): the fee is what inputs exceed outputs by; coin selection that accumulates until the target, or refuses to overshoot.
- **Beancount** (`beancount@0.2.7`, a third-party parser): `open`, `close`, `balance`, `pad`, `price` and `commodity` directives, postings with costs and prices.
- **Square** (`square@47.0.0`): the SDK has no general ledger resource.

Bead .9's lots were built without opening Beancount's or hledger's inventory and lot semantics: they were not checked, and no page claims to match them.

**To check before building**, none opened: Beancount syntax (.15); Square's and Modern Treasury's published ledger designs; IAS 21 and ASC 830, including which items are monetary, the rate for each and the average (.16; they can't be opened from here, so revaluation (.12) is designed without them, and no page says that ducat follows them or what they require); MT940's standard (.19) and OFX's specification (.20), whose readers take profiles chosen from other implementations; Stripe and Adyen report columns beyond ducat's own helpers (the how-to of .10 names none). The design relies on none of them.

## Proofs, tests, size and Rust

- **Lean**, on a model with legs as (account, currency, integer): `post`, `capture` and `reversal` keep each currency's sum at zero; an output is spent at most once; inputs = outputs + fee. As for other [proved models](proofs.md), the TypeScript is checked against oracle fixtures in `spec/vectors`, not proved.
- **Property tests**: random balanced legs build, and changing any one leg's amount or currency throws; the trial balance is zero after any sequence; replay; a reversed pair changes no balance; a repeat posts nothing; posted + carried = exact through settlements and reversals; available never goes below a floor through a hold or a payment; outputs unspent equal the balance of an account with no ordinary account under it; `carrying` equals the sums over the legs, and the books of all accounts sum to zero. An independent statement writer varies entries, prefixes, CDATA, escaping and attribute order across seeds, checks every entry and counts the accepted cases.
- **Fixtures**: the examples above, and the tables of the cycle and of the average-cost case.
- **Size**, gzipped over the core today: `exact` 1.63 kB, `allocate` 1.55, `convert` 5.14, `finance` 7.95. Budget: `/ledger` 6 kB by the end of ducat-523.8, `/ledger/utxo` 3 more. These are estimates to hold the build to. With the first release complete `/ledger` is 5.91 kB: about 1.45 for transactions, 1.28 for the journal's own code, 0.96 for keys, reversals and `checkCommit`, and 2.22 for `MoneyBag`, whose `total` and `exactTotal` bring in `exact.ts`, rounding and the rate provider. Bead .6 uses the same `exact.ts` for residual notes, so a smaller balance type would have saved little for long, and a balance in several currencies is where `total` is wanted. Bead .6 brought it to 7.30 kB, under a limit of 7.3 kB set for it: the 1.39 more are the notes, their JSON form, the sums, `settle` and the expectations. Bead .5 brought it to 8.28 kB, under a limit of 8.3 kB: the 0.98 more are `exchange` and the rates, mostly the rules of a rate. Bead .7 brought it to 9.89 kB, under a limit of 9.9 kB: the 1.61 more are holds and what resolves them (about 0.4), the chart with floors (0.3), the floor sums and checks (0.2), `available` and `holds` (0.15), and the new fields, idempotency and the store's check. Bead .4 brought it to 11.44 kB, under a limit of 11.5 kB: the 1.55 more are the two leg fields and their rules, the unspent index by account, the checks of a spend and their messages, holds' locks and the store's check. Bead .18 brought it to 12.37 kB, under a limit of 12.40 kB: the 0.93 more are `averageCost` (about 0.2), the rules of books and `carrying` (about 0.1 each), and the leg's book in its readers and writers, the outputs, the `book` conflict and the store's check. With bead .4 `/ledger/utxo` added 1.2 kB on top of `/ledger`, under a limit of 1.3 kB, and was 5.72 kB over the core taken alone, with what it shares. Bead .9 made these 2.11 kB, under a limit of 2.4, and 6.87 kB: about 0.5 for `sell` and 0.35 for `buy` and the order functions, and alone also `averageCost` with its rounding. The 6.87 is the budget in `scripts/size-budgets.json`; `pnpm size` measures 6.84. Bead .12 added 0.38 kB to `/ledger`, under a limit of 0.5: the leg's `revalues` in its rules, readers and writers, `carrying` within bounds and the store's check. `/ledger/utxo` carries 0.2 of it over the core (2.13 on top of `/ledger`), and `/ledger/revalue` is 0.51 kB on top of `/ledger`, under a limit of 1.2, and 5.15 over the core taken alone. Bead .10: `/ledger/reconcile` is 1.795 kB on top of `/ledger`, under a limit of 1.8, and 7.24 over the core taken alone, since it also loads `add`, `subtract` and `equals`. Bead .11: `/ledger/invoice` is 0.772 kB on top of `/ledger`, under a limit of 0.8, and 5.42 over the core taken alone; it is a small mapping over the ledger's own helpers.
- **Statements size**: `/ledger/statements` adds 4.189 kB gzipped over the core (5.836 kB core; 10.025 kB combined). Its checked budget is 4.189 kB, with the existing 0.020 kB over-core tolerance allowing up to 4.209 kB. The approved ceiling is 4.30 kB, replacing the bead's earlier 4.0 kB ceiling so XML validation, precise safe errors and linear attribute checks need not be weakened for size. In a scratch combined bundle, replacing the XML reader with a `JSON.parse` stand-in leaves 2.292 kB over the core for extraction, integration and the stand-in; restoring the reader adds 1.897 kB. These are indicative comparisons, not independent physical sizes: the stand-in cannot read the XML and gzip interactions change the differences. A separate scratch variant replaces 19 XML cause strings and 21 extraction cause expressions, including expected-field names, with generic text while retaining line/place and other dynamic messages, and saves 0.235 kB; this overlaps the other estimates. Neither substitution is shipped. This entry does not load `/ledger`.
- **Statements size with MT940** (bead .19): the entry with both readers adds 6.084 kB gzipped over the core (5.836 kB core; 11.920 kB combined), 1.895 kB more than with camt.053 alone. Its checked budget is 6.084 kB, with the same 0.020 kB tolerance, under an approved ceiling of 6.20 kB. A bundle that imports `parseCamt053` alone leaves the MT940 reader out.
- **Statements size with OFX** (bead .20): the entry with all three readers adds 8.567 kB gzipped over the core (5.836 kB core), 2.483 kB more than with camt.053 and MT940. Its checked budget is 8.567 kB, with the same 0.020 kB tolerance, under an approved ceiling of 8.65 kB including that tolerance. Imported by name, `parseCamt053`, `parseMt940` and `parseOfx` alone are 7.025, 4.959 and 7.623 kB gzipped, core code they use included; each leaves the other readers out. `parseCamt053` and `parseOfx` share the XML reader, so these do not add up. The XML reader now keeps qualified attribute names, which costs `parseCamt053` 5 bytes.
- **Rust**: after the TypeScript API has been used and settled, with shared vectors. The JSON form is the common ground.

## Build order and changes to the beads

**First release: .2, .3 and .8**: balanced transactions, a journal with balances and a trial balance, idempotency, reversals and both dates. It has no `pending`, `output`, `spends`, `book`, `revalues`, `residuals`, `rates` or other `follows` kinds, since each arrives with its behaviour. Then .6, .5, .7, .13, .4, .18 and .9 (built), then .12, .10 and .11 (built; .11 takes an `Assessment` object and needs only ducat-eg3.4, which is built), and .14 (built for camt.053), .16 and .15 (not built).

| bead | change                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| .4   | "exact match when one exists" is a bounded search that says whether it finished                                                                                          |
| .5   | the "residual output" of a UTXO conversion is a note                                                                                                                     |
| .6   | residuals are notes, not legs, need no leg and may stand alone; a remainder leg is the caller's truncation, not a new strategy                                           |
| .11  | no tax arithmetic of its own and no Quebec example; quantity × price is the caller's `multiplyExact` and `roundWithResidual`, a discount a line amount of the tax design |
| .12  | needs book values, which .18 adds                                                                                                                                        |
| .14  | parsers return statement entries, not transactions                                                                                                                       |

## Decided

- **The names are `@ducatjs/money/ledger` and `/ledger/utxo`** (Alex, 2026-12-26): one entry for the books and one for outputs, so that double entry doesn't pay for coin selection.
- **Version 1 of the JSON form stays readable in later releases** (Alex, 2026-12-26). Stored books outlive the code that wrote them. A stored version 1 file is to be a fixture that every later release reads.
- **A transaction recorded earlier than the last one is refused** (Alex, 2026-12-26). Accepting it would alter past reports without a sign, and relaxing the rule later is compatible where tightening it would not be.
- **Shares, points and other commodities live in the one global currency list** (Alex, 2026-12-26). A second quantity type would need every rule twice. The price, which the reference and the how-to say, is a code clash: a code is defined once for the whole program and can't redefine an ISO one, and a code defined twice with the same number of decimals is silently one currency, so two commodities under it are added together.
