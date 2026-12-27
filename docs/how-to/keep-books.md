# Keep books

Record a sale and its payment, survive a retry, undo a mistake and store the result, with [`@ducatjs/money/ledger`](../reference/ledger.md). Each transaction's amounts sum to zero in every currency: a positive amount is a debit, a negative one a credit.

## A sale and its payment

Give each transaction an `id` of your own and the two dates: `effective`, the day it counts in the books, and `recorded`, when the books learned of it. ducat reads no clock. A `key` names the event, so that sending it again writes nothing.

```ts
import { money } from '@ducatjs/money';
import {
  credit,
  debit,
  journal,
  reversal,
  transaction,
  transactionFromJSON,
  transactionToJSON,
} from '@ducatjs/money/ledger';

const books = journal();
const price = money('121.00', 'EUR');

const sale = transaction(
  [
    debit('assets:receivable', price),
    credit('income:sales', money('100.00', 'EUR')),
    credit('liabilities:vat', money('21.00', 'EUR')),
  ],
  { id: 'inv-7', key: 'order-7', effective: '2026-03-01', recorded: '2026-03-01T09:30:00.000Z' },
);
books.post(sale);

const payment = transaction([debit('assets:bank', price), credit('assets:receivable', price)], {
  id: 'pay-1',
  effective: '2026-03-04',
  recorded: '2026-03-04T11:00:00.000Z',
});
books.post(payment);

books.balance('assets:bank').get('EUR'); // → 121.00 EUR
books.balance('assets:receivable').get('EUR'); // → 0.00 EUR
books.balance('liabilities:vat').get('EUR'); // → 21.00 EUR

// A retry. The order is sent again, under a new invoice number and at a later time.
const again = books.post(
  transaction(sale.legs, {
    id: 'inv-8',
    key: 'order-7',
    effective: '2026-03-01',
    recorded: '2026-03-04T12:00:00.000Z',
  }),
);
again.duplicate; // → true
again.transaction.id; // → 'inv-7' (use the stored one)
books.transactions().length; // → 2

// A reversal. The payment bounced: nothing is edited, a second transaction undoes the first.
books.post(
  reversal(payment, {
    id: 'bounce-1',
    effective: '2026-03-06',
    recorded: '2026-03-06T08:00:00.000Z',
  }),
);
books.balance('assets:bank').get('EUR'); // → 0.00 EUR
books.balance('assets:receivable').get('EUR'); // → 121.00 EUR
books.balance('assets:bank', { effective: '2026-03-05' }).get('EUR'); // → 121.00 EUR

// Store transactions as JSON, in the order the journal holds them, and load them again.
const file = JSON.stringify(books.transactions().map((entry) => transactionToJSON(entry)));
const loaded = journal({ history: (JSON.parse(file) as unknown[]).map(transactionFromJSON) });
loaded.balance('assets:receivable').get('EUR'); // → 121.00 EUR
loaded.get('order-7')?.id; // → 'inv-7'
```

## What rounding left out

A posted leg is whole money. Note what rounding left out beside it, and settle it when it has come to a whole cent or more. Here two days of interest, at a rate that is an illustration:

```ts
import { money } from '@ducatjs/money';
import { exact } from '@ducatjs/money/exact';
import { credit, debit, journal, settle, transaction } from '@ducatjs/money/ledger';

const books = journal();
const on = 'assets:receivable';
const account = 'income:interest';
const recorded = '2026-04-01T09:00:00.000Z';
// 5% a year on 1,000 EUR, over 365 days
const day = exact(money('1000', 'EUR')).percentage('5').divide(365).roundWithResidual();
for (const effective of ['2026-03-01', '2026-03-02']) {
  books.post(
    transaction([debit(on, day.value), credit(account, day.value)], {
      id: `interest ${effective}`,
      effective,
      recorded,
      // a debit's note is the residual, a credit's is residual.negate()
      residuals: [{ on, account, amount: day.residual }],
    }),
  );
}
const carried = books.carried(on, account, 'EUR');
carried; // → -11/1825 EUR

// less than a cent: nothing to post yet
settle({ carried, on, account, id: 'settle-1', effective: '2026-03-31', recorded }); // → undefined
```

When `settle` returns a transaction, post it with its `expect`, so that it is stored only while what is carried is still what it was computed from. [Who notes what](../reference/ledger.md#who-notes-what) shows a conversion, a tax and a month of interest.

## Change currency

[`exchange`](../reference/ledger.md#exchange) passes an amount through a trading account, so that each currency still sums to zero, and notes what rounding left out. You give it the rate; `/ledger` looks none up. The rate here is an illustration.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exchange } from '@ducatjs/money/ledger';

const change = exchange({
  from: 'assets:bank:eur',
  to: 'assets:bank:usd',
  trading: 'equity:trading:EUR-USD',
  account: 'income:rounding',
  amount: money('250', 'EUR'),
  rate: exchangeRate('EUR', 'USD', '1.083712'),
  id: 'fx-1',
  effective: '2026-03-02',
});
change.legs[3]!.amount; // → 270.93 USD
change.residuals?.map((note) => String(note.amount)); // → ['1/500 USD']
change.rates?.[0]?.rate; // → '1.083712'
```

A customer's balance is a liability: convert it with a negative `amount` ([the sign](../reference/ledger.md#the-sign-of-the-amount)). The transaction keeps the rate, so a database store lists `'residuals'` and `'rates'` in `supports` once it keeps both.

Shares, crypto and points change hands the same way: [how to track them](track-shares-crypto-and-points.md).

## What a foreign balance cost

If you report in euros, give each leg in another currency its `book`: what it is carried at in euros. `journal({ book: 'EUR' })` sums it, so you know what your dollars cost and what a sale of them gained. `book` is your figure: ducat checks its sign and that the books sum to zero, not that it is right, and makes no claim that such books satisfy an accounting standard. The figures here are illustrations.

```ts
import { money } from '@ducatjs/money';
import { averageCost, credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const at = { effective: '2026-03-02', recorded: '2026-03-02T09:00:00.000Z' };
const bank = 'assets:bank:usd';
const trading = 'equity:trading:EUR-USD';
const books = journal({ book: 'EUR' });

// buy 100 USD for 92 EUR: debit and credit take the book positive, as the amount
books.post(
  transaction(
    [
      debit(bank, usd('100'), eur('92')),
      credit(trading, usd('100'), eur('92')),
      debit(trading, eur('92')),
      credit('assets:bank:eur', eur('92')),
    ],
    { id: 'buy', ...at },
  ),
);

// sell them for 95 EUR: they leave at what they cost
const cost = averageCost(books.carrying(bank, 'USD')!, usd('100'));
cost; // → 92.00 EUR
books.post(
  transaction(
    [
      credit(bank, usd('100'), cost),
      debit(trading, usd('100'), cost),
      debit('assets:bank:eur', eur('95')),
      credit(trading, eur('95')),
    ],
    { id: 'sell', ...at },
  ),
);

// the trading account holds no dollars and 3.00 EUR: the gain, posted to income
books.balance(trading).get('USD'); // → 0.00 USD
books.balance(trading).get('EUR'); // → 3.00 EUR
books.post(
  transaction([debit(trading, eur('3')), credit('income:exchange', eur('3'))], {
    id: 'gain',
    ...at,
  }),
);
const rest = books.carrying(bank, 'USD')!;
`${rest.quantity} at ${rest.book}`; // → '0.00 USD at 0.00 EUR'
```

For a part of a balance, `averageCost` shares the book out and rounds once: of 68 USD carried at 60.00 EUR, 14 cost 12.35.

```ts
import { money } from '@ducatjs/money';
import { averageCost } from '@ducatjs/money/ledger';

const held = { quantity: money('68', 'USD'), book: money('60', 'EUR') };
averageCost(held, money('14', 'USD')); // → 12.35 EUR
```

The legs that `exchange` and `settle` build have no book: [add it before you post](../reference/ledger.md#legs-that-settle-and-exchange-build), or `carrying` of those accounts is `undefined`. Nothing guards an average cost against a purchase stored in between: [averageCost](../reference/ledger.md#averagecost) says what that does.

## Revalue foreign balances at the end of a month

A balance in dollars is carried at what it cost. [`revalue`](../reference/ledger-revalue.md) builds the transaction that takes it to its value at the rate you give: a leg in euros on the account, which `revalues` its USD and moves none, and the other side on an account for the gain or loss. You name the accounts: the assets and liabilities you count as money. ducat computes this and makes no claim that it satisfies an accounting standard. The figures are illustrations.

100 USD are bought for 92 EUR, revalued at 0.95 on 31 March and sold in April for 95 EUR. Below once with the revaluation reversed on 1 April, and once with it left in place:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { averageCost, credit, debit, journal, reversal, transaction } from '@ducatjs/money/ledger';
import { revalue } from '@ducatjs/money/ledger/revalue';

const eur = (n: string) => money(n, 'EUR');
const usd = (n: string) => money(n, 'USD');
const on = (effective: string) => ({ effective, recorded: `${effective}T18:00:00.000Z` });
const bank = 'assets:bank:usd';
const trading = 'equity:trading:EUR-USD';

function month(reverse: boolean) {
  const books = journal({ book: 'EUR' });
  books.post(
    transaction(
      [
        debit(bank, usd('100'), eur('92')),
        credit(trading, usd('100'), eur('92')),
        debit(trading, eur('92')),
        credit('assets:bank:eur', eur('92')),
      ],
      { id: 'buy', ...on('2026-03-02') },
    ),
  );

  // the end of March: the accounts to revalue, each with what it is carried at that day
  const day = '2026-03-31';
  const accounts = [bank];
  const entry = revalue({
    balances: accounts.map((account) => ({
      account,
      ...books.carrying(account, 'USD', { effective: day })!,
    })),
    rates: [exchangeRate('USD', 'EUR', '0.95')],
    gain: 'income:fx',
    key: 'fx:2026-03:1',
    id: 'fx-march',
    ...on(day),
  })!;
  books.post(entry);
  if (reverse) {
    books.post(reversal(entry, { id: 'fx-march-back', ...on('2026-04-01') }));
  }

  // April: the dollars are sold, and leave at what they are carried at
  const cost = averageCost(books.carrying(bank, 'USD')!, usd('100'));
  const proceeds = eur('95');
  books.post(
    transaction(
      [
        credit(bank, usd('100'), cost),
        debit(trading, usd('100'), cost),
        debit('assets:bank:eur', proceeds),
        credit(trading, proceeds),
      ],
      { id: 'sell', ...on('2026-04-10') },
    ),
  );
  // what the sale realised, from the trading account to income
  const realised = proceeds.subtract(cost);
  if (!realised.isZero()) {
    books.post(
      transaction([debit(trading, realised), credit('income:fx', realised)], {
        id: 'gain',
        ...on('2026-04-10'),
      }),
    );
  }
  return {
    revaluation: String(entry.legs[0]!.amount),
    cost: String(cost),
    realised: String(realised),
    total: String(books.balance('income:fx').get('EUR')),
    trading: String(books.balance(trading).get('EUR')),
    bank: String(books.balance(bank).get('EUR')),
  };
}

month(true); // → { revaluation: '3.00 EUR', cost: '92.00 EUR', realised: '3.00 EUR', total: '3.00 EUR', trading: '0.00 EUR', bank: '0.00 EUR' }
month(false); // → { revaluation: '3.00 EUR', cost: '95.00 EUR', realised: '0.00 EUR', total: '3.00 EUR', trading: '3.00 EUR', bank: '3.00 EUR' }
```

Both ways end with a gain of 3.00 EUR. Reversed, it is unrealised in March, taken back on 1 April and realised by the sale. Left in place, it stays where March put it and the sale realises nothing; the next revaluation posts only the change since.

- **Book what a sale realised as its proceeds less its cost**, as above. Left in place, the trading account still holds a credit of 3.00 EUR (equity is credit-normal, so `balance` says 3.00), and the bank account a debit of 3.00 EUR with no dollars: they cancel. Closing the trading account by its balance in euros, the short way of the [section above](#what-a-foreign-balance-cost), would count the gain a second time. That way holds only while no revaluation stands unreversed at the time of the sale.
- **Don't value a revalued account from its balance**: it holds the dollars and the difference in euros. [What it is worth](../reference/ledger-revalue.md#what-a-revalued-account-holds).
- **Post a reversal right after its revaluation**, dated the next period's first day. Until it is stored, `carrying` without a date includes the unrealised part, and `averageCost` gives some of it to a sale.
- **Close a period before you cost the next one's sales.** A revaluation that is left in place, and computed after later sales were costed, can leave a balance with a book of the other sign: of 100 USD bought for 92 EUR, 99 are sold in April at the average cost, 91.08, and March is then closed at 0.89. 1 USD is left carried at −2.08 EUR, and `averageCost` throws until the account is revalued again. The totals stay right.
- **Run it once a period.** A second `revalue` of the same day gives `undefined`; after a late posting, only what is left, to post under `fx:2026-03:2` and to reverse as well. Two processes that compute at once meet on the key.

## Authorise now, capture later

A hold reserves money that hasn't moved: a card authorisation, a deposit for a booking, an order not yet shipped. It is a transaction marked `pending`, which is stored and not posted: it lowers what is [`available`](../reference/ledger.md#holds) and leaves every balance as it was. Later you capture it, all or part (a hold of [outputs](#vouchers-and-wallets) only whole), or void it. The names and figures here are illustrations.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal();
const date = { effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' };
const move = (to: string, from: string, amount: string) => [
  debit(to, money(amount, 'EUR')),
  credit(from, money(amount, 'EUR')),
];
books.post(transaction(move('assets:bank', 'income:sales', '100'), { id: 'sale', ...date }));

// the hotel may take up to 60 EUR
books.post(
  transaction(move('expenses:hotel', 'assets:bank', '60'), { id: 'auth', ...date, pending: {} }),
);
books.balance('assets:bank').get('EUR'); // → 100.00 EUR
books.available('assets:bank').get('EUR'); // → 40.00 EUR

// it takes 45: a partial capture, which releases the other 15
books.post(
  transaction(move('expenses:hotel', 'assets:bank', '45'), {
    id: 'capture',
    ...date,
    follows: { kind: 'captures', id: 'auth' },
  }),
);
books.balance('assets:bank').get('EUR'); // → 55.00 EUR
books.available('assets:bank').get('EUR'); // → 55.00 EUR
books.holds(); // → []
```

To give a hold up instead, post a void, which has no legs: `transaction([], { ...date, id: 'void', follows: { kind: 'voids', id: 'auth' } })`. A hold may carry `pending: { expires }`, but **ducat reads no clock**: it keeps reserving until you post its expiry or void. Find what to expire with `books.holds()`.

## Allow an overdraft, up to a limit

A [floor](../reference/ledger.md#floors) in the chart is the least that may be available in an account; a negative one is an overdraft limit. A payment or a hold that would lower the account to below it is refused. The limit here is an illustration.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';

const books = journal({ chart: { 'assets:bank': { floor: [money('-100', 'EUR')] } } });
const pay = (id: string, amount: string) =>
  transaction(
    [debit('expenses:rent', money(amount, 'EUR')), credit('assets:bank', money(amount, 'EUR'))],
    { id, effective: '2026-03-01', recorded: '2026-03-01T09:00:00.000Z' },
  );
books.post(pay('a', '80'));
books.balance('assets:bank').get('EUR'); // → -80.00 EUR

const refused = (id: string, amount: string) => {
  try {
    books.post(pay(id, amount));
    return 'stored';
  } catch (error) {
    return (error as { reason: string }).reason;
  }
};
refused('b', '20.01'); // → 'floor'
refused('c', '20'); // → 'stored'
```

A floor holds for the account a leg names, not for what is under it, and captures and reversals are not asked: see [the rules](../reference/ledger.md#floors).

## Vouchers and wallets

A voucher, a gift card or a wallet's coin is spent once, as a whole, and what is left over is a new one. Say so in the chart with `outputs: true`: the accounts there take only [outputs and spends](../reference/ledger.md#outputs), and [`@ducatjs/money/ledger/utxo`](../reference/ledger-utxo.md) builds them. The names and figures are made up, and nothing here says what a voucher is in your law or your accounts.

```ts
import { money } from '@ducatjs/money';
import { credit, debit, journal, transaction } from '@ducatjs/money/ledger';
import { output, select, spend } from '@ducatjs/money/ledger/utxo';

const books = journal({ chart: { 'liabilities:vouchers': { outputs: true } } });
const eur = (n: string) => money(n, 'EUR');
const at = (day: string) => ({ effective: day, recorded: `${day}T12:00:00.000Z` });
const ann = 'liabilities:vouchers:ann';

// Ann buys two vouchers; what the shop owes is a credit output
books.post(
  transaction(
    [
      debit('assets:bank', eur('70')),
      output(credit(ann, eur('50')), { expires: '2027-12-31' }),
      output(credit(ann, eur('20')), { expires: '2026-02-28' }),
    ],
    { id: 'sale-1', ...at('2026-03-01') },
  ),
);

// ducat reads no clock and refuses nothing for an expiry: filter before you choose
const usable = (day: string) =>
  books.unspent(ann).filter((o) => (o.metadata?.['expires'] ?? day) >= day);
usable('2026-03-02').map((o) => `${o.id} ${o.amount}`); // → ['sale-1:1 -50.00 EUR']

// 30 EUR of goods: the 50 is spent, 20 comes back as a new voucher
const chosen = select(usable('2026-03-02'), eur('30'), 'inOrder')!;
chosen.change; // → 20.00 EUR
// an exact payment has a change of zero, and a leg can't be zero: then there is none
const back = chosen.change.isZero()
  ? []
  : [output(credit(ann, chosen.change), { expires: '2027-12-31' })];
const order = spend(chosen.inputs, [...back, credit('income:sales', eur('30'))], {
  id: 'order-1',
  ...at('2026-03-02'),
});
books.post(order);
books.balance(ann).get('EUR'); // → 40.00 EUR
```

A voucher can't be spent twice, and a [hold](#authorise-now-capture-later) keeps one from being spent while an order is open:

<!-- doctest: continue -->

```ts
const again = spend(chosen.inputs, [credit('income:sales', eur('50'))], {
  id: 'again',
  ...at('2026-03-03'),
});
books.post(again); // throws LedgerConflictError

const reserved = spend(usable('2026-03-03'), [credit('income:sales', eur('20'))], {
  id: 'auth-1',
  ...at('2026-03-03'),
  pending: {},
});
books.post(reserved);
books.unspent(ann).map((o) => o.id); // → ['sale-1:2']
books.post(
  transaction([], { id: 'void-1', ...at('2026-03-03'), follows: { kind: 'voids', id: 'auth-1' } }),
);
books.unspent(ann).map((o) => o.id); // → ['sale-1:2', 'order-1:1']
```

**Consolidating** is spending many outputs to one, the expired one too if you still honour it. A fee would be one more leg.

<!-- doctest: continue -->

```ts
books.post(
  spend(books.unspent(ann), [output(credit(ann, eur('40')))], { id: 'merge', ...at('2026-03-04') }),
);
books.unspent(ann).map((o) => `${o.id} ${o.amount}`); // → ['merge:2 -40.00 EUR']
```

For a set of outputs that needs no change, ask [`selectExact`](../reference/ledger-utxo.md#selectexact); to show where one came from, [`provenance`](../reference/ledger-utxo.md#provenance). A [reversal](../reference/ledger.md#outputs) restores a spent voucher under a new id.

## Before you rely on it

- `journal()` is memory only: what it holds is gone when the program ends. A database implements [`LedgerStore`](../reference/ledger.md#writing-a-store) and must check and write in one atomic step.
- A journal refuses a `recorded` earlier than the last one it stored. Writers whose clocks differ stamp the later of their own time and the last stored one.
- The append-only rule is the journal's, not a control over who may change your stored records, and ducat doesn't claim the books meet any accounting standard or law.
