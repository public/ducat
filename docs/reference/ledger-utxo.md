# `@ducatjs/money/ledger/utxo`

Outputs: legs of a [ledger](ledger.md) that can be spent once, as a whole, as a voucher or a coin is. This page is the reference of the functions that make and read them; the rules that a journal and a store apply to them are in [Outputs](ledger.md#outputs). Every name and figure here is an illustration.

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

Marks a leg made by [`debit` or `credit`](ledger.md#debit-and-credit) as one that makes an output, so no sign is chosen by hand. `metadata` follows the rules of a transaction's; none and `{}` are the same. The leg's [`book`](ledger.md#book-values) is kept. A leg that already is an output or a spend is a `RangeError`. The journal refuses an output against the normal side of its account.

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

Takes outputs of `unspent` until they reach `target`, and returns `{ inputs, change }`: the outputs taken, in the order taken, and what they hold above the target, zero or more. `undefined` if all of them don't reach it. `strategy` is `'inOrder'`, in the order given, or `'largestFirst'`, the largest first and ties in the order given. `journal().unspent()` lists in the [order stored](ledger.md#unspent), which isn't age: an output of a transaction recorded late with an earlier `effective`, or one that a reversal restores, stands last, and `'inOrder'` takes it last. For another order, sort the list: `[...books.unspent(account)].sort(…)`.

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

## Types

`Output`, `Strategy` (`'inOrder' | 'largestFirst'`), `Selection`, `ExactSelection` and `Provenance`; a leg's `output` and `spends` are fields of [`Leg`](ledger.md#types).

## Related

- [How to keep books](../how-to/keep-books.md#vouchers-and-wallets)
- [Outputs in a ledger](ledger.md#outputs)
- [The design](../explanation/ledger-design.md#utxo-beads-4-and-9)
