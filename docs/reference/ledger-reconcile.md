# `@ducatjs/money/ledger/reconcile`

Reconciliation of a processor's payout: where your records and the processor's differ, and the [ledger](ledger.md) transaction that books each item it settled. You parse the rows; ducat reads no file and calls no processor. The how-to is [Reconcile a payout](../how-to/reconcile-a-payout.md). Every name, rate and figure is an illustration.

```ts
import { money } from '@ducatjs/money';
import { reconcile, settlement } from '@ducatjs/money/ledger/reconcile';

const eur = (n: string) => money(n, 'EUR');

const ours = [{ id: 'order-1', amount: eur('100') }];
const theirs = [{ id: 'order-1', amount: eur('100'), fee: eur('2.90') }];
const result = reconcile(ours, theirs);
result.matched.length; // → 1
result.totals.net.get('EUR'); // → 97.10 EUR

const entry = settlement({
  theirs: theirs[0]!,
  from: 'assets:receivable',
  to: 'assets:processor',
  fees: 'expenses:fees',
  id: 'row-1',
  key: 'row-1',
  effective: '2026-03-05',
})!;
entry.legs.map((leg) => `${leg.account} ${leg.amount}`); // → ['assets:receivable -100.00 EUR', 'expenses:fees 2.90 EUR', 'assets:processor 97.10 EUR']
```

## Entry

<!-- doctest: skip (declarations) -->

```ts
interface Entry<Data = unknown> {
  id: string;
  amount: Money;
  settled?: Money;
  fee?: Money;
  net?: Money;
  rate?: Rate;
  date?: string;
  data?: Data;
}
```

One item as one side records it. All amounts are signed: a refund is negative. A field that is `undefined` is left out.

| field     | what it is                                                                                    |
| --------- | --------------------------------------------------------------------------------------------- |
| `id`      | what both sides are matched by; not empty                                                     |
| `amount`  | what was charged, in the charge's currency                                                    |
| `settled` | the gross in the currency of the processor's balance; `amount` if left out                    |
| `fee`     | what the processor kept, in the currency of `settled`: positive a cost, negative given back   |
| `net`     | `settled - fee`, in the currency of `settled`                                                 |
| `rate`    | a [`Rate`](convert.md) from the currency of `amount` to that of `settled`                     |
| `date`    | a string, kept as given and not compared                                                      |
| `data`    | yours, such as the row: handed back as the same value, neither copied, frozen nor looked into |

The currency of `settled` is that of whichever of `settled`, `fee` and `net` you give, which must all be in one, and that of `amount` if you give none. Of the three, any may be left out:

| given                        | the others                                           |
| ---------------------------- | ---------------------------------------------------- |
| all three                    | must agree: `settled - fee = net`                    |
| `fee` and `net`              | `settled = fee + net`                                |
| `settled` and `net`          | `fee = settled - net`                                |
| `settled`, and `fee` or none | `net = settled - fee`; `fee` is zero if left out     |
| `fee` alone                  | `settled` is `amount`, `net = amount - fee`          |
| `net` alone                  | `settled` is `amount`, `fee = amount - net`          |
| none                         | `settled` is `amount`, `fee` zero, `net` is `amount` |

Amounts are compared by value, whatever their scale, and a derived one has the larger scale of the two it comes from. A rate from a currency to itself is taken if it is exactly 1, as [`adyenRate`](rate-sources.md#adyenrate) gives for a row that wasn't converted, and no transaction keeps it.

An entry is refused:

- `RangeError`: `settled`, `fee` and `net` in different currencies; the three not agreeing; `fee` or `net` alone in another currency than `amount`; a `settled` in the currency of `amount` that isn't `amount`, given or derived; a `settled` of the opposite sign to `amount` (zero passes on either side); a `rate` that isn't from the currency of `amount` to that of `settled`; a rate from a currency to itself that isn't 1. The message names the side, the entry's place and its id. Also an empty `id`, whose message names the side and the place, and a `rate` whose `toJSON()` gives [a value no rate has](../explanation/ledger-design.md#the-rates-a-transaction-keeps), whose message names neither.
- `TypeError`: an entry that is no object; an unknown field; no `id` or `amount`; an amount that isn't `Money`; a `rate` that isn't a `Rate`; a `date` that isn't a string.

## reconcile

`reconcile(ours: readonly Entry[], theirs: readonly Entry[]): Reconciliation`

<!-- doctest: skip (declarations) -->

```ts
interface Reconciliation {
  matched: { ours: Entry; theirs: Entry }[];
  differences: {
    ours: Entry;
    theirs: Entry;
    fields: {
      field: 'amount' | 'settled' | 'fee' | 'net';
      ours: Money;
      theirs: Money;
      difference?: Money;
    }[];
  }[];
  onlyOurs: Entry[];
  onlyTheirs: Entry[];
  totals: { settled: MoneyBag; fee: MoneyBag; net: MoneyBag };
}
```

- **Entries are matched by `id`**, compared as whole strings. Nothing is matched by amount or date alone, and there is no tolerance.
- **An id may occur more than once** on a side. Entries of one id are paired first where `amount` is equal, each entry of `theirs` in its order taking the first one left in `ours`, then the rest of both in the order given. What is left over is `onlyOurs` or `onlyTheirs`. Two entries equal in id and amount but not in fee pair in the order given, and so may show two differences that cancel.
- **A pair is `matched`** if it agrees in everything both sides state, and in `differences` otherwise. A side states `amount`; `settled` if it gave `settled`, or both `fee` and `net`; `fee` and `net` if it gave `fee` or `net`. A default is no statement: books that don't know the fee don't differ from a report that does. Rates aren't compared.
- **`fields`** of a `Pair` in `differences` lists each `Difference`, in the order above, with `difference`, theirs less ours, left out where the currencies differ.
- **The order** is that of `theirs`, and of `ours` for `onlyOurs`.
- **Entries in the result are as given**, without the fields left out and without the derived amounts, so `onlyOurs` can go into the next reconciliation unchanged. Their `Money` is a copy; `rate` and `data` are your objects. The result is frozen, those two aside and `totals`' bags: a [`MoneyBag`](convert.md#moneybag), and a sum in it, are immutable by their types and not always frozen: a sum of two or more entries of a currency isn't.
- **`totals`** add up `settled`, `fee` and `net` of every entry of `theirs`, matched or not, each a [`MoneyBag`](convert.md#moneybag); a currency that sums to zero stays in it.

Both arguments are arrays (`TypeError`), and each entry is [checked](#entry), those of `ours` first. Each value is read once. It takes time in proportion to the number of entries, also when all share one id.

## settlement

`settlement(fields: ItemFields): Transaction | undefined`

<!-- doctest: skip (declarations) -->

```ts
settlement(fields: {
  theirs: Entry;
  from: string;
  to: string;
  fees: string | readonly { account: string; amount: Money }[];
  trading?: string;
  ours?: Entry;
  difference?: string;
  id: string; effective: string; recorded?: string; key?: string;
  description?: string; metadata?: Record<string, string>;
}): Transaction | undefined
```

The transaction that books one item as the processor states it, or `undefined` if every leg would be zero. The last six fields are a [transaction's](ledger.md#transaction), checked also then.

- **`theirs`**: the processor's entry.
- **`from`**: the receivable. **`to`**: what the processor owes or pays.
- **`fees`**: the account of the fee, or a list of parts, each with its account, whose amounts are in the currency of the fee and sum to it. Each part gives a leg, in the order given; an empty list is for a fee of zero. Required also then.
- **`trading`**: for a receivable in the charge's currency, where the processor settled in another.
- **`ours`** and **`difference`**, together: for a receivable you booked in the settlement currency at a rate of your own, `ours.settled` being what you expected. `ours` has the `id` and the `amount` of `theirs`, and both settled in one currency other than the charge's. Its `fee` and `net` are read under the rules of an [entry](#entry) and, given both, give its `settled` if you leave that out; neither is posted.
- **`key`**: name the processor's **row**, not the `id` both sides are matched by, which a charge and its refunds may share: with that as the key, the second of two equal refunds counts as a [retry](ledger.md#post) and isn't booked.

The legs, in this order, those of zero left out:

| case                   | legs                                                                                     |
| ---------------------- | ---------------------------------------------------------------------------------------- |
| one currency           | `from` −settled; the fees; `to` +net                                                     |
| two, with `trading`    | `from` −amount, `trading` +amount, `trading` −settled; the fees; `to` +net               |
| two, with `difference` | `from` −ours.settled, `difference` +(ours.settled − theirs.settled); the fees; `to` +net |

- With one currency, a `trading` you give has no legs, so one call serves every row of a payout.
- With two currencies, `rates` holds `theirs.rate` if it has one, and a [store](ledger.md#a-database) then needs `'rates'`.
- No leg has a [book](ledger.md#book-values): in books that keep them, `carrying` of an account with a foreign leg is then `undefined`, unless you add them.
- No difference in `amount` is booked: with one currency, what was settled is what leaves `from`, so 99 settled for 100 leaves 1 on it.
- There is no [residual note](ledger.md#residuals): what the processor settled is what is owed.
- Negating every amount, those of `ours` and of the fee parts too, negates every leg.

It throws:

- `RangeError`: `from`, `to` or `trading` the same as any other account named (`difference` may be a fee account, and one may stand twice among the fees); parts that don't sum to the fee or are in another currency; two currencies with neither `trading` nor `difference`; with `difference`, an `ours` of another `id` or `amount`, nothing converted, or `ours` settled in another currency than `theirs`; what an [entry](#entry) is refused for; an account name or a field that `transaction()` refuses.
- `TypeError`: `ours` without `difference` or the reverse; either beside `trading`; no `fees` or `theirs`; `fees` that are no string or array, or a part that isn't `{ account, amount }`; what an entry is refused for; an unknown field, `follows`, `pending`, `residuals` and `rates` among them; a value of a wrong type.
