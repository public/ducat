# `@ducatjs/money/ledger/utxo`

Outputs: legs of a [ledger](ledger.md) that can be spent once, as a whole, as a voucher, a coin or a lot of shares is. This page is the reference of the functions that make and read them; the rules that a journal and a store apply to them are in [Outputs](ledger.md#outputs). Every name and figure here is an illustration.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { output, select, spend } from '@ducatjs/money/ledger/utxo';

const books = journal({ chart: { 'liabilities:vouchers': { outputs: true } } });
const eur = (n: string) => money(n, 'EUR');
const at = (day: string) => ({ effective: day, recorded: `${day}T12:00:00.000Z` });

// a 50 EUR voucher is sold
books.post(
  transaction(
    [debit('assets:bank', eur('50')), output(credit('liabilities:vouchers:ann', eur('50')))],
    { id: 'sale', ...at('2026-03-01') },
  ),
);
books.unspent('liabilities:vouchers').map((o) => `${o.id} ${o.amount}`); // → ['sale:1 -50.00 EUR']

// 30 of it is spent: the rest is a new output
const chosen = select(books.unspent('liabilities:vouchers:ann'), eur('30'), 'inOrder')!;
chosen.change; // → 20.00 EUR
// an exact payment has a change of zero, and a leg can't be zero: then there is none
const back = chosen.change.isZero()
  ? []
  : [output(credit('liabilities:vouchers:ann', chosen.change))];
books.post(
  spend(chosen.inputs, [...back, credit('income:sales', eur('30'))], {
    id: 'order-1',
    ...at('2026-03-02'),
  }),
);
books.unspent('liabilities:vouchers').map((o) => `${o.id} ${o.amount}`); // → ['order-1:1 -20.00 EUR']
books.balance('liabilities:vouchers').get('EUR'); // → 20.00 EUR
```

The amounts of outputs keep their sign: a voucher a shop owes is a credit, so it is negative. `select` and `selectExact` take and give positive figures.

## Functions

Each reads each of its caller's values once. A list is an array (`TypeError`). An output given to one of them is an object of the fields of `Output` and nothing else (`TypeError`, for a wrong type too), with a non-empty `id`, a valid account, an amount that isn't zero and a date (`RangeError`).

<!-- doctest: skip (declaration) -->

```ts
interface Output {
  id: string; // `${transaction.id}:${leg index}`
  account: string;
  amount: Money;
  book?: Money; // of the leg that made it
  metadata?: Readonly<Record<string, string>>;
  effective: string; // of the transaction that made it
}
```

The index is what follows the last `:`, so a transaction id may hold colons. Ids are compared as whole strings.

### output

`output(leg: Leg, metadata?: Record<string, string>): Leg`

Marks a leg made by [`debit` or `credit`](ledger.md#debit-and-credit) as one that makes an output, so no sign is chosen by hand. `metadata` follows the rules of a transaction's; none and `{}` are the same. The leg's [`book`](ledger.md#book-values) is kept. A leg that already is an output or a spend, or one that [revalues](ledger.md#legs-that-revalue), is a `RangeError`. The journal refuses an output against the normal side of its account.

### outputsOf

`outputsOf(t: Transaction): readonly Output[]`

The outputs that `t` makes, with their ids, in the order of its legs, so that neither you nor a store builds ids. A [hold](ledger.md#holds) makes none: its capture does, under the capture's id. It applies the rules of a transaction to `t`.

### spend

`spend(inputs: readonly Output[], outputs: readonly Leg[], fields: TransactionFields): Transaction`

One leg that spends each of `inputs`, in order, then the legs of `outputs` as they are: outputs, such as the change, and ordinary ones, such as the goods and a fee. It returns a transaction under the usual rules, so what comes in equals what goes out in each currency (`UnbalancedTransactionError`), and a fee is a leg you write. An input's `book` is spent with it, negated; the legs of `outputs` have their books from you. No input is a `RangeError`, as is one input twice. `fields` are those of [`transaction`](ledger.md#transaction), `pending` among them. It doesn't compare dates or look anything up: the journal does.

There is no function for consolidating: it is a `spend` of many outputs to one.

**The book of change.** An output is spent whole, its [book](ledger.md#book-values) too. What leaves takes its share by [`averageCost`](ledger.md#averagecost), and the change keeps the rest, so that the two sum to the whole. Here 14 of 68 USD carried at 60 EUR leave:

```ts
import { money } from '@ducatjs/money';
import { averageCost, credit, debit, transaction } from '@ducatjs/money/ledger';
import { output, outputsOf, spend } from '@ducatjs/money/ledger/utxo';

const lot = transaction(
  [
    output(debit('assets:wallet', money('68', 'USD'), money('60', 'EUR'))),
    credit('equity:trading', money('68', 'USD'), money('60', 'EUR')),
  ],
  { id: 'lot', effective: '2026-03-01' },
);
const [held] = outputsOf(lot);
const sold = money('14', 'USD');
const cost = averageCost({ quantity: held!.amount, book: held!.book! }, sold);
const rest = held!.book!.subtract(cost);
const sale = spend(
  [held!],
  [
    output(debit('assets:wallet', held!.amount.subtract(sold), rest)),
    debit('equity:trading', sold, cost),
  ],
  { id: 'sale', effective: '2026-03-02' },
);
sale.legs.map((leg) => `${leg.amount} at ${leg.book}`); // → ['-68.00 USD at -60.00 EUR', '54.00 USD at 47.65 EUR', '14.00 USD at 12.35 EUR']
```

### select

`select(unspent: readonly Output[], target: Money, strategy: Strategy): Selection | undefined`

Takes outputs of `unspent` until they reach `target`, and returns `{ inputs, change }`: the outputs taken, in the order taken, and what they hold above the target, zero or more. `undefined` if all of them don't reach it. `strategy` is `'inOrder'`, in the order given, or `'largestFirst'`, the largest first and ties in the order given. `journal().unspent()` lists in the [order stored](ledger.md#unspent), which isn't age: an output of a transaction recorded late with an earlier `effective`, or one that a reversal restores, stands last, and `'inOrder'` takes it last. So `'inOrder'` over `unspent()` is not FIFO: what stays of an old output spent in part stands last too. For the order of acquisition give it [`oldestFirst`](#oldestfirst-and-newestfirst) of the list; for another, sort it.

`target` is **positive** and so is `change`, whatever the sign of the outputs. `change` has the largest number of decimals of the target and the inputs. Neither strategy drops an input that turns out not to be needed, or promises the fewest.

**`change` is zero when the inputs are the target exactly**, and `debit` and `credit` refuse a zero amount (`RangeError`): make the change leg only when there is change, as [above](#ducatjsmoneyledgerutxo).

The whole list is checked, not only what is taken. A target of zero or less, outputs of both signs, one id twice or an unknown strategy is a `RangeError`; a target that isn't Money or a strategy that is no string is a `TypeError`; an output in another currency than the target is a `CurrencyMismatchError`. ducat reads no clock: if your vouchers expire, say so in their metadata and filter the list before you select.

### selectExact

`selectExact(unspent: readonly Output[], target: Money, limit = 100_000): ExactSelection`

Looks for outputs whose sum is `target` exactly, and returns `{ inputs?, finished }`:

| result                         | meaning                             |
| ------------------------------ | ----------------------------------- |
| `inputs`, `finished: true`     | these sum to it, in the order given |
| no `inputs`, `finished: true`  | no outputs sum to it                |
| no `inputs`, `finished: false` | the limit was reached: not known    |

```ts
import { money } from '@ducatjs/money';
import { selectExact } from '@ducatjs/money/ledger/utxo';

const coin = (id: string, amount: string) => ({
  id,
  account: 'assets:wallet',
  amount: money(amount, 'EUR'),
  effective: '2026-03-01',
});
const coins = [coin('a:0', '8'), coin('a:1', '5'), coin('a:2', '5')];
selectExact(coins, money('10', 'EUR')).inputs?.map((o) => o.id); // → ['a:1', 'a:2']
selectExact(coins, money('12', 'EUR')); // → { finished: true }
selectExact(coins, money('10', 'EUR'), 1); // → { finished: false }
```

The search is fixed, so that another language can give the same answer. The outputs are looked at largest first, ties in the order given, and one is taken if it fits in what is left, else skipped together with every output after it of the same value, since none of those fits either. A branch stops when what is taken and all outputs not yet looked at can't reach the target; then the last output taken is dropped, and all outputs after it of the same value are skipped. Each output looked at is a step (one skipped with others of its value is not looked at), and it stops before a step past `limit`.

**`finished: false` is normal**: amounts of many different values can use up any limit (there are about a million million subsets of 40). Fall back on `select`. A limit that is no positive safe integer is a `RangeError`, and one that is no number a `TypeError`. The list and the target are checked as `select` checks them.

### provenance

`provenance(books: { byId(id: string): Transaction | undefined }, id: string): readonly Provenance[]`

Where an output came from. `books` is a journal, or anything with its `byId`. The first entry is the output `id`; then come those it came from, breadth first, each once. An entry is `{ output, transaction, inputs }`: the output, the transaction that made it, and the ids of the outputs that transaction spent **in the same currency**, in the order of its legs.

Outputs don't say which input paid which output, so ducat doesn't either: the change of an order came from all the vouchers the order spent. The walk goes through reversed spends like any other. An id that names no stored output, the output of a hold, or an input that `books` doesn't have is a `RangeError`; `books` with no `byId`, or an `id` that is no string, a `TypeError`.

## Lots

A **lot** is an output with a [`book`](ledger.md#book-values): `amount` is the quantity and `book` what it cost. There is no second field. [How to track shares](../how-to/track-shares-crypto-and-points.md#lots-what-each-purchase-cost) shows them in use. ducat makes no claim that a sale built here satisfies any tax or accounting rule.

### buy

`buy(fields: BuyFields): Transaction`

| field         |                                                          |
| ------------- | -------------------------------------------------------- |
| `to`          | gets the lot: an account of outputs                      |
| `from`        | pays for it                                              |
| `trading`     | the [trading account](ledger.md#exchange-1)              |
| `amount`      | the quantity, positive                                   |
| `cost`        | what it cost in the books' currency, zero or more        |
| `lotMetadata` | the lot's metadata; `acquired` is its day of acquisition |

Every other field is one of [`transaction()`](ledger.md#transaction), `metadata` among them, which is the **transaction's**.

The legs, in order: on `to`, `+amount` as an output with book `cost`; on `trading`, `-amount` with book `-cost`; on `trading`, `+cost`; on `from`, `-cost`. With a `cost` of zero there are only the first two. `lotMetadata.acquired` is set to `effective` unless you give it, as a real date `'YYYY-MM-DD'`, before `effective` or after. The lot bought by a `pending` purchase has the day of the hold, unless given.

A `RangeError`: an `amount` of zero or less; a `cost` below zero or in the currency of `amount`; `from` or `trading` equal to `to`; an `acquired` that is no date. A `TypeError`: a wrong type or an unknown field.

### sell

`sell(fields: SellFields): { transaction: Transaction; cost: Money; gain: Money }`

| field      |                                              |
| ---------- | -------------------------------------------- |
| `lots`     | the lots to take from, in the order to take  |
| `amount`   | the quantity sold, positive                  |
| `to`       | gets the proceeds                            |
| `trading`  | the trading account                          |
| `proceeds` | what it sold for in the books' currency, ≥ 0 |
| `gain`     | the one account of the gain and of the loss  |

Every other field is one of `transaction()`.

Lots are taken in the order given until `amount` is reached; the others are left alone. Each taken is spent whole. What the last one has above `amount` goes back to the lots' account as an output, with the lot's metadata and its share of the cost. The cost of the part sold is [`averageCost`](ledger.md#averagecost)`(lot, sold, 'trunc')`, cut toward zero at the decimals of that lot's book (at least its currency's), and the rest keeps what is left of the book, as [`allocate`](money.md) with `remainder: 'last'` would split it. A lot without `acquired` gives its rest `acquired`, its own `effective`. A malformed `acquired` is copied as it is: a spend must repeat the lot's metadata, and `oldestFirst` is what refuses it.

`cost` is the sum of the books sold and `gain` is `proceeds - cost`, negative for a loss. The legs, in order: a spend of each lot taken; the rest, if any; on `trading`, `+amount` with book `+cost`; on `trading`, `-cost`; on `gain`, `-gain`; on `to`, `+proceeds`. A leg of zero is left out. The rest has the most decimals of `amount` and the lots taken, `cost` of their books.

A `RangeError`: no lots; an `amount` of zero or less or more than the lots hold; one id twice; lots of different accounts; a lot without a book, books of different currencies, or an amount below zero (**a position owed can't be sold this way yet**); `proceeds` below zero; `to`, `trading` or `gain` equal to the lots' account. A `CurrencyMismatchError`: a lot or an `amount` in another currency than the first lot's, or `proceeds` in another than the books'. All lots are checked, also those after the last one needed, and every account, also one whose leg is left out. A `TypeError`: `lots` that is no array, a lot that has a field `Output` lacks, a value of a wrong type, or an unknown field.

`sell` and the two ordering functions check every lot they are given, so they take time in proportion to the lots **given**, not taken (some microseconds each).

`sell` doesn't know which lots are spent, and compares no dates: the journal does. Of two sales built from one lot, the second is refused (`output`). A `pending` sale is a [hold](ledger.md#holds): it locks the lots, and its capture has exactly its legs, so the gain is the one reckoned when it was built. A [reversal](ledger.md#reversal) restores the lots with the metadata they had, so a lot made by hand without `acquired` comes back dated by the reversal: give `acquired` when you make a lot yourself.

### oldestFirst and newestFirst

`oldestFirst(outputs: readonly Output[]): readonly Output[]`
`newestFirst(outputs: readonly Output[]): readonly Output[]`

A new array of the outputs by the metadata `acquired`, or `effective` where there is none, the earliest or the latest first. **Both keep ties in the order given**, so `newestFirst` is not `oldestFirst` backwards. They take any outputs, with or without books. An `acquired` that is no real date `'YYYY-MM-DD'` is a `RangeError`; a list that is no array, or an output of a wrong type or with a field `Output` lacks, a `TypeError`.

## Types

`Output`, `Strategy` (`'inOrder' | 'largestFirst'`), `Selection`, `ExactSelection`, `Provenance`, `BuyFields`, `SellFields` and `Sale`; a leg's `output` and `spends` are fields of [`Leg`](ledger.md#types).

## Related

- [How to keep books](../how-to/keep-books.md#vouchers-and-wallets)
- [Outputs in a ledger](ledger.md#outputs)
- [The design](../explanation/ledger-design.md#utxo-beads-4-and-9)
