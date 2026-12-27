# How to track shares, crypto and points

A share, a coin or a loyalty point can be a currency of its own: a code with a number of decimals. An amount of it is then a `Money`, and [`@ducatjs/money/ledger`](../reference/ledger.md) keeps it beside your euros, in the same journal. This guide buys and sells some, and says what they are worth on a day. The names, the accounts and every price are made up.

## Define what you hold

`defineCurrency(code, decimals)` registers a share or a point. Give it the decimals of the smallest part you hold. [`/crypto`](../reference/currencies.md) has a table of coins and tokens.

```ts
import { defineCurrency, money } from '@ducatjs/money';
import { defineCryptoCurrencies } from '@ducatjs/money/crypto';

defineCurrency('ACME', 4); // a share, to a ten-thousandth
defineCurrency('PTS', 0); // loyalty points
defineCryptoCurrencies(['BTC']);
money('12.5', 'ACME'); // → 12.5000 ACME
```

**Define your codes before anything is read.** Stored books name codes and don't define them, so a program that loads books defines its codes first. Until then, reading throws:

```ts
import { transactionFromJSON } from '@ducatjs/money/ledger';

const stored = JSON.stringify({
  version: 1,
  id: 'gift-1',
  effective: '2026-03-02',
  legs: [
    { account: 'assets:broker', amount: { amount: '1.0000', currency: 'NOT-YET-DEFINED' } },
    { account: 'income:gifts', amount: { amount: '-1.0000', currency: 'NOT-YET-DEFINED' } },
  ],
});
transactionFromJSON(stored); // throws RangeError
```

### Choose codes that can't clash

There is one list of codes for the whole program, shared by currencies and everything you define:

```ts
import { defineCurrency, money } from '@ducatjs/money';

// ALL is the Albanian lek, so a share with the ticker ALL needs another code
defineCurrency('ALL', 4); // throws TypeError

defineCurrency('ACME', 4);
defineCurrency('ACME', 2); // throws TypeError

// but the same code with the same decimals is taken as one currency, with no error
defineCurrency('ACME', 4);
money('10', 'ACME').add(money('5', 'ACME')); // → 15.0000 ACME
```

So two different shares under one code, with the same decimals, are added together. Use codes of your own, such as a prefix for the exchange a share is listed on (`XEXA.ACME`, where `XEXA` is made up). This page writes `ACME` for short.

## Buy and sell

A purchase or sale is an [`exchange`](../reference/ledger.md#exchange): it passes both sides through a trading account, so that euros and shares each sum to zero. A price is quoted per share, so the rate is from `ACME` to `EUR`, and `amount` is in shares. `from` gives it and `to` receives the value, so **a purchase is a negative amount**: `from` the shares, `to` the bank.

```ts
import { defineCurrency, money } from '@ducatjs/money';
import { exchangeRate, impliedRate } from '@ducatjs/money/convert';
import { defineCryptoCurrencies } from '@ducatjs/money/crypto';
import { credit, debit, exchange, journal, transaction } from '@ducatjs/money/ledger';

defineCurrency('ACME', 4);
defineCryptoCurrencies(['BTC']);

const books = journal();
const on = (day: string) => ({ effective: day, recorded: `${day}T12:00:00.000Z` });
books.post(
  transaction(
    [debit('assets:bank', money('1000', 'EUR')), credit('equity:capital', money('1000', 'EUR'))],
    { id: 'deposit', ...on('2026-03-02') },
  ),
);

const acme = {
  from: 'assets:broker',
  to: 'assets:bank',
  trading: 'equity:trading:ACME-EUR',
  account: 'income:rounding',
};
const bought = exchange({
  ...acme,
  amount: money('-12.5', 'ACME'),
  rate: exchangeRate('ACME', 'EUR', '20.40'),
  id: 'buy-1',
  ...on('2026-03-02'),
});
books.post(bought);
books.balance('assets:broker').get('ACME'); // → 12.5000 ACME
books.balance('assets:bank').get('EUR'); // → 745.00 EUR

// known by its total, 290 EUR for 0.005 BTC: the rate is what was paid for what was received
const paid = money('290', 'EUR');
const coins = exchange({
  from: 'assets:bank',
  to: 'assets:wallet',
  trading: 'equity:trading:BTC-EUR',
  account: 'income:rounding',
  amount: paid,
  rate: impliedRate(paid, money('0.005', 'BTC')),
  id: 'buy-2',
  ...on('2026-03-03'),
});
books.post(coins);
books.balance('assets:wallet').get('BTC'); // → 0.00500000 BTC
coins.residuals; // → undefined

// a fee, here a transaction of its own
books.post(
  transaction(
    [debit('expenses:fees', money('1.50', 'EUR')), credit('assets:bank', money('1.50', 'EUR'))],
    { id: 'fee-1', ...on('2026-03-03') },
  ),
);

// a sale is a positive amount: 3.3333 x 21.35 is 71.165955, posted as 71.17
const sold = exchange({
  ...acme,
  amount: money('3.3333', 'ACME'),
  rate: exchangeRate('ACME', 'EUR', '21.35'),
  id: 'sell-1',
  ...on('2026-03-05'),
});
books.post(sold);
sold.residuals?.map((note) => String(note.amount)); // → ['809/200000 EUR']
books.balance('assets:broker').get('ACME'); // → 9.1667 ACME
books.balance('assets:bank').get('EUR'); // → 524.67 EUR
```

What rounding left out is noted, as for [any conversion](keep-books.md#change-currency). The transaction also keeps its price, in `rates`. To refuse a sale of more than an account has available, give it `floor: []` in the chart ([floors](../reference/ledger.md#floors)).

## Loyalty points

Points are earned and redeemed like any amount. Here they are booked by hand, with `equity:points` as the other side; use `exchange` where points are bought for money at a rate.

<!-- doctest: continue -->

```ts
defineCurrency('PTS', 0);
const points = (id: string, to: string, from: string, count: string, day: string) =>
  books.post(
    transaction([debit(to, money(count, 'PTS')), credit(from, money(count, 'PTS'))], {
      id,
      ...on(day),
    }),
  );
points('earn-1', 'equity:points', 'liabilities:points:ann', '500', '2026-03-05');
points('redeem-1', 'liabilities:points:ann', 'equity:points', '200', '2026-03-05');
books.balance('liabilities:points').get('PTS'); // → 300 PTS
```

What the points you owe are worth is your estimate: give it as a price, like a share's below. ducat has no view on it, or on how to book it.

## Keep a price history

Prices are quoted from the thing to money (`ACME` in `EUR`), but a table has one base and answers only from the base to the others. So make a [`quotedTable`](../reference/rate-sources.md#quotedtable) with base `EUR` and `inverted: true` for each day, put them in a [`rateHistory`](../reference/rate-sources.md#ratehistory), and ask it through [`reversed`](../reference/convert.md#reversed):

<!-- doctest: continue -->

```ts
import { reversed, via } from '@ducatjs/money/convert';
import { quotedTable, rateHistory } from '@ducatjs/money/convert/history';

type Rates = Record<string, string | { rate: string; inverted: boolean }>;
const day = (asOf: string, rates: Rates) =>
  quotedTable({ base: 'EUR', inverted: true, asOf, rates });
const history = rateHistory([
  day('2026-03-05', { ACME: '21.35', BTC: '60000' }), // Thursday
  day('2026-03-06', { ACME: '21.10', BTC: '59000' }), // Friday
]);
const prices = reversed(history);

history.rate('ACME', 'EUR'); // → undefined
prices.rate('ACME', 'EUR', { asOf: '2026-03-06' })?.toString(); // → '21.10'
```

A price for your points goes in a table like any other. To value in another currency too, ask through [`via('EUR', history)`](../reference/convert.md#via) instead, and give that currency's rate in the tables. An exchange rate quoted per euro is not inverted:

<!-- doctest: continue -->

```ts
const fuller = rateHistory([
  day('2026-03-05', { ACME: '21.35', PTS: '0.01', USD: { rate: '1.10', inverted: false } }),
]);
const then = { effective: '2026-03-05' };
const onThatDay = { asOf: '2026-03-05' };

// 300 points at 0.01 EUR
books.balance('liabilities', then).total('EUR', reversed(fuller), 'halfExpand', onThatDay); // → 3.00 EUR
// 9.1667 shares in USD
books.balance('assets:broker', then).total('USD', via('EUR', fuller), 'halfExpand', onThatDay); // → 215.28 USD
```

## Value on a day

A balance holds each code apart. [`total`](../reference/convert.md#moneybag) converts each of them exactly and rounds once; `exactTotal` gives the figure before rounding. **Give both dates**: `effective`, which says what you held, and `asOf`, which says which prices to take. With one and not the other, you mix two days, and nothing warns you.

<!-- doctest: continue -->

```ts
const value = (date: string) =>
  books.balance('assets', { effective: date }).total('EUR', prices, 'halfExpand', { asOf: date });

// 524.67 + 9.1667 x 21.35 + 0.005 x 60000
value('2026-03-05'); // → 1020.38 EUR
value('2026-03-06'); // → 1013.09 EUR

// Sunday: Friday's prices, and the rate says so
value('2026-03-08'); // → 1013.09 EUR
prices.rate('ACME', 'EUR', { asOf: '2026-03-08' })?.asOf; // → '2026-03-06'

// ten days after the last price: an error, not an old price
value('2026-03-16'); // throws RateUnavailableError
// before the first price
value('2026-03-04'); // throws RateUnavailableError
// no price for PTS at all
books.balance('liabilities').total('EUR', prices, 'halfExpand'); // throws RateUnavailableError
```

A holding without a price is an error, never left out or counted as zero. **That holds for a balance of zero too**: something you sold out of still needs a price, unless you leave the zero amounts out before you total:

<!-- doctest: continue -->

```ts
import { bag } from '@ducatjs/money/convert';

// the rest of the points are redeemed: 0 PTS stays in the balance
points('redeem-2', 'liabilities:points:ann', 'equity:points', '300', '2026-03-08');
const owed = books.balance('liabilities');
owed.total('EUR', prices, 'halfExpand'); // throws RateUnavailableError
const nonZero = bag(...owed.values().filter((amount) => !amount.isZero()));
nonZero.total('EUR', prices, 'halfExpand'); // → 0.00 EUR
```

A history looks back 4 days for a price unless you say otherwise. For things priced seldom, give a longer [`lookback`](../reference/rate-sources.md#ratehistory): how old a price may be is your choice.

## What isn't there yet

A leg can carry what it cost in your reporting currency, which `journal().carrying` sums and [`averageCost`](keep-books.md#what-a-foreign-balance-cost) shares out over a part sold. ducat picks no lots, works out no gain by itself and posts no unrealised gain. [The design](../explanation/ledger-design.md) describes what is planned.

## Related

- [How to keep books](keep-books.md)
- [How to use custom, historic and crypto currencies](use-other-currencies.md)
- Reference: [ledger](../reference/ledger.md), [rate sources](../reference/rate-sources.md)
