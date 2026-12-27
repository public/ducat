# `@ducatjs/money/levies`

Taxes, duties and fees set by law, by rules you supply. **ducat ships no rates, and doesn't decide which levy applies to which goods**: each line of a document names its own. Every rate, threshold and fee on this page is an illustration.

**Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `Rounding` (which `/fn` already has, for something else) would say too little.

For one percent on one amount, use [`/tax`](tax.md): `addTax` and `extractTax` give the same figures and cost a fraction of the size. This entry is for several levies, levies on levies, more than one amount per line, rates per unit of quantity, the greatest or least of several rates, levies that apply above or below a threshold, minimum and maximum charges, amounts in other currencies, rounding per rate or document, cash rounding, or a result that records what rounding left out.

Related: [How to round tax on an invoice](../how-to/round-tax-on-an-invoice.md) · [the design](../explanation/tax-design.md), which also describes what isn't built yet.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price', 'freight'],
  levies: [
    { id: 'duty', rate: { percent: '4' } },
    { id: 'vat', rate: { percent: '20' }, base: ['price', 'freight', 'duty'] },
  ],
  rounding: { level: 'line' },
});
const result = assess(rule, {
  lines: [
    {
      id: '1',
      amounts: { price: money('99.99', 'EUR'), freight: money('10', 'EUR') },
      levies: ['duty', 'vat'],
    },
  ],
});
result.totals.map((total) => `${total.id} ${total.amount} on ${total.base}`);
// → ['duty 4.40 EUR on 109.99 EUR', 'vat 22.88 EUR on 114.39 EUR']
result.net; // → 109.99 EUR
result.gross; // → 137.27 EUR
result.totals[0]!.residual; // → -1/2500 EUR (exact 4.3996, billed 4.40)
```

## levyRule

`levyRule(json: unknown): LevyRule`

Checks a rule given as plain JSON data (the parsed value, not a string of it) and returns a copy of what was written, frozen at every depth. `JSON.stringify` of the copy reads back as an equal rule.

| field      | holds                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------- |
| `id`       | optional; copied into the result                                                                                 |
| `currency` | a code ducat knows                                                                                               |
| `prices`   | `'exclusive'`: levies are added to the amounts. `'inclusive'`: the one amount of a line already holds them       |
| `amounts`  | the amounts each line gives, such as `['price', 'discount']`; default `['price']`; one only for inclusive prices |
| `levies`   | in the order they are calculated, each `{ id, rate, base?, when?, min?, max?, rounding? }`; may be empty         |
| `rounding` | `{ level, scale?, increment?, mode? }`: see [rounding](#rounding)                                                |
| `payable`  | optional `{ scale?, increment?, mode? }`: see [cash rounding](#cash-rounding)                                    |

- `rate` is a [`LevyRate`](#rates).
- `base` names what the levy is computed on: amounts and **earlier** levies. Default: all the amounts. A discount is an amount, given as a negative one: with it in `base` the levy is on the discounted price, without it on the full price. With inclusive prices every `base` includes the amount, which there stands for the net.
- `when` lists the [conditions](#conditions) under which the levy applies; `min` and `max` are its [bounds](#minimum-and-maximum).
- Amounts and levies share one namespace: no name twice, in the rule, in one `base` or in one `of`.

A `TypeError` is an unknown field, `null` or a value of the wrong type, or a missing field. A `RangeError` is a bad value, and also a levy without a `rate`, or a rate with none of its five fields. An unknown field is any enumerable one the format doesn't have, inherited too (except from `Object.prototype`); `undefined` counts as absent.

## Rates

A `LevyRate` is an object with **exactly one** of these fields (two are a `TypeError`):

| rate                                       | the exact value on a line                                               |
| ------------------------------------------ | ----------------------------------------------------------------------- |
| `{ percent }`                              | that percent of the levy's `base`                                       |
| `{ perUnit: { amount, unit, currency? } }` | `amount` × the line's [quantity](#quantities) in `unit`                 |
| `{ sum: [rate, …] }`                       | the rates added                                                         |
| `{ greatest: [rate, …] }`                  | the one of the greatest magnitude, such as "10%, but at least 2 per kg" |
| `{ least: [rate, …] }`                     | the one of the least magnitude                                          |

- `percent` is a string, either a decimal (`'7.7'`, `'-15'`, `'1.9e1'`) or two around one `/` (`'1/3'`). A decimal is `[+-]digits[.digits][e[+-]digits]`, with at most 1000 decimal places and an exponent of at most 1000.
- In `perUnit`, `amount` is a decimal string of either sign with any number of decimals (no ratio), `unit` a non-empty string, compared exactly (nothing is trimmed, and no unit is converted), and `currency` a code ducat knows, by default the rule's.
- Every `percent` in a rate is of the levy's one `base`.
- A list holds at least one rate. Rates nest at most **10 deep**, the levy's `rate` being the first (`RangeError`).
- `greatest` and `least` compare the candidates exact, before any bound or rounding; a tie takes the first. All candidates are worked out, and two of opposite signs are a `RangeError` naming the line and the levy, also in a branch that isn't picked. Zero goes with either sign, so a `least` with a candidate of zero is zero.
- The rate is worked out where the levy's [conditions](#conditions) hold. [`min` and `max`](#minimum-and-maximum) apply to what it gives, and every [level](#rounding) rounds it, whatever its kind.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

// duty: 10%, but at least 2 per kg; on goods alone ("FOB") here
const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['goods', 'freight'],
  levies: [
    {
      id: 'duty',
      rate: { greatest: [{ percent: '10' }, { perUnit: { amount: '2', unit: 'kg' } }] },
      base: ['goods'],
    },
    // on the value and the duty as rounded
    { id: 'vat', rate: { percent: '20' }, base: ['goods', 'freight', 'duty'] },
  ],
  rounding: { level: 'line' },
});
const result = assess(rule, {
  lines: [
    {
      id: '1',
      amounts: { goods: money('920', 'EUR'), freight: money('110.40', 'EUR') },
      quantity: { kg: '60' },
      levies: ['duty', 'vat'],
    },
  ],
});
const [duty, vat] = result.lines[0]!.levies;
duty!.amount; // → 120.00 EUR
duty!.quantities; // → { kg: '60' }
duty!.decided.picks; // → [1]
vat!.base; // → 1150.40 EUR
vat!.amount; // → 230.08 EUR
```

Which amounts a duty is on is its `base`: `['goods']` above, `['goods', 'freight']` for a value that includes carriage ("CIF"). Which of the two a duty of yours is on, and whether a tax on it takes the duty as rounded, as it does here, is yours to check.

A later levy's `base` always takes an earlier levy **as rounded**; there is no way to ask for its exact amount.

## Quantities

A line's `quantity` gives its quantity per unit: a plain object whose values are decimal strings as `percent`'s are (no ratio) or [`Fixed`](fixed.md)s, of which `value` and `scale` are read. A number, a `Money` or a `Fixed` that is malformed (a `value` that is no safe integer or bigint, a `scale` that is no integer from 0 to 1000) is a `TypeError`; a string that is no decimal, a ratio among them, is a `RangeError`. An empty unit is a `RangeError`; `undefined` is absent. Units no levy uses are allowed, but their quantities are checked the same way.

- A line must give **every unit** that the rate of a levy it names asks for, in any branch, whether or not the levy's conditions hold (`RangeError` naming the line, the levy and the unit).
- On a credit note the quantities are negative, like the amounts. For every line that names such a levy, **each quantity its rate asks for and the sum of all the line's amounts** (converted) must not have opposite signs (`RangeError`): a quantity left positive on a credit would charge the duty again. Zero on either side passes, so free goods still bear a duty per unit.
- A `perUnit` in another currency needs the document's rate to the rule's currency if any line names the levy, even if the levy's conditions hold on none of them.

## Conditions

`when` is a list of `Condition`s, `{ on, of, is, amount }`, and **all** must hold; `[]` is the same as no `when`.

| field    | holds                                                                                                         |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| `of`     | amounts and earlier levies, summed                                                                            |
| `on`     | what they are summed over: the `'line'`; every line of its `'consignment'`; or every line of the `'document'` |
| `is`     | `'atLeast'` (≥), `'over'` (>), `'upTo'` (≤) or `'below'` (<)                                                  |
| `amount` | the threshold, `{ amount, currency }`: a decimal string, zero or more, at any number of decimals              |

- A consignment or document counts every line in it, also lines that don't name the levy.
- The **magnitude** of the sum is compared, so a credit note passes the same tests as its invoice.
- Amounts are taken **as given** and converted exactly; earlier levies as **rounded**, the figure billed.
- When a condition fails, the line still has a cell, with its `base` and a zero amount; the total's `base` leaves it out.
- A band is two conditions, `over` one figure and `upTo` another.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [
    {
      id: 'duty',
      rate: { percent: '4.7' },
      when: [
        {
          on: 'consignment',
          of: ['price'],
          is: 'over',
          amount: { amount: '150', currency: 'EUR' },
        },
      ],
    },
  ],
  rounding: { level: 'line' },
});
const line = (id: string, price: string) => ({
  id,
  amounts: { price: money(price, 'EUR') },
  levies: ['duty'],
  consignment: 'parcel-1',
});

const both = assess(rule, { lines: [line('1', '80'), line('2', '75')] });
both.totals[0]!.amount; // → 7.29 EUR
both.lines[0]!.levies[0]!.decided.when![0]!.met; // → true
both.lines[0]!.levies[0]!.decided.when![0]!.compared; // → 155 EUR

const one = assess(rule, { lines: [line('1', '80')] });
one.totals[0]!.amount; // → 0.00 EUR
one.totals[0]!.base; // → 0.00 EUR
```

### Credit notes and partial refunds

A full credit note, every amount and every quantity negated, gives every figure negated. **A partial refund must negate lines of the original result**, not assess the returned goods alone: on their own they may fall under a threshold the sale was over.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [
    {
      id: 'duty',
      rate: { percent: '4.7' },
      when: [
        { on: 'document', of: ['price'], is: 'over', amount: { amount: '150', currency: 'EUR' } },
      ],
    },
  ],
  rounding: { level: 'line' },
});
const line = (id: string, price: string) => ({
  id,
  amounts: { price: money(price, 'EUR') },
  levies: ['duty'],
});

const sale = assess(rule, { lines: [line('1', '80'), line('2', '75')] });
// refund line 2: negate what the sale says of it
const refund = sale.lines[1]!.levies.map((cell) => cell.amount.negate());
refund; // → [-3.53 EUR]
assess(rule, { lines: [line('2', '-75')] }).totals[0]!.amount; // → 0.00 EUR
```

## Minimum and maximum

`min` and `max` are `Bound`s, `{ amount, currency?, per }`, on the exact amount of a levy, before rounding. The sign is kept, and a levy that comes to zero stays zero: a `min` doesn't apply to it, and a condition that failed charges nothing. A line of zero is another matter: free goods can still bear a duty per unit, and then its `min` too. `currency` defaults to the rule's, where the amount must be a multiple of the levy's step. A levy with both needs one `per`, and a `min` above its `max` is a `RangeError`: from `levyRule` if both are in one currency, else from `assess`, once both are converted and rounded.

`per` is `'line'`, `'consignment'` or `'document'`. For the last two the levy's exact amounts in that group are summed, the sum is bounded and shared back in proportion, and the group is rounded once and [spread](#the-spread): such a levy needs rounding level `'rate'`. A group with amounts of both signs is a `RangeError`.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [
    {
      id: 'fee',
      rate: { percent: '0.5' },
      min: { amount: '5', per: 'document' },
      max: { amount: '50', per: 'document' },
      rounding: { level: 'rate' },
    },
  ],
  rounding: { level: 'line' },
});
const result = assess(rule, {
  lines: ['300', '100'].map((price, at) => ({
    id: String(at),
    amounts: { price: money(price, 'EUR') },
    levies: ['fee'],
  })),
});
result.lines.map((line) => line.levies[0]!.amount); // → [3.75 EUR, 1.25 EUR]
result.lines[0]!.levies[0]!.decided.bound; // → 'min'
```

## Other currencies

A line amount, a threshold, a bound or a `perUnit` rate may be in another currency than the rule's. The document then gives the rate for **that direction** in `rates`, as ducat [`Rate`](convert.md)s; ducat doesn't invert or chain them, and doesn't look at their dates: which rate applies is yours to say.

- A line amount is converted and rounded once to the rule's step with the rule's mode, before any levy.
- A bound is converted and rounded once to the levy's step with the levy's mode.
- A `perUnit` amount is converted exactly and not rounded: only the levy is.
- A threshold is never rounded: what is compared is converted exactly, straight from its own currency. A condition whose `of` names a levy needs the rate from the rule's currency to the threshold's, if they differ, whether or not a line in its scope names that levy.

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [
    {
      id: 'duty',
      rate: { percent: '4.7' },
      when: [
        { on: 'line', of: ['price'], is: 'atLeast', amount: { amount: '150', currency: 'EUR' } },
      ],
    },
  ],
  rounding: { level: 'line' },
});
const result = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('163.04', 'USD') }, levies: ['duty'] }],
  rates: [exchangeRate('USD', 'EUR', '0.92')],
});
result.net; // → 150.00 EUR
result.totals[0]!.amount; // → 0.00 EUR
result.lines[0]!.levies[0]!.decided.when![0]!.compared; // → 93748/625 EUR (149.9968, under 150)
result.conversions.map((entry) => entry.what); // → ['amount', 'threshold']
```

## Rounding

A `Rounding` is `{ level, scale?, increment?, mode? }`. The **step** is `increment × 10^-scale`, by default one unit of the currency's scale; `scale` and `increment` have [`roundingPolicy`](policy.md)'s limits. `mode`, a `Mode`, is one of `'halfEven'`, `'halfExpand'` (default), `'halfTrunc'`, `'expand'`, `'trunc'` and `'unnecessary'`. `ceil`, `floor`, `halfCeil` and `halfFloor` are refused, naming the mode to use: a credit note would not mirror its invoice.

`level` says what is rounded:

- `'line'`: each line's amount of a levy. The total is their sum.
- `'rate'`: the exact sum of a levy over the lines that name it, once; it is then [spread](#the-spread) over those lines. The group is the levy's `id`, so two levies at one percent stay two groups.
- `'document'`: one rounding of the exact sum of **all** levies at this level, spread over every line and levy. With one such levy it is `'rate'`. Levies at this level are computed after all others, whatever their place in the rule; they need the same step and mode, and no `base` may name one, since it has no rounded amount until all are computed.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule, type Rounding } from '@ducatjs/money/levies';

const price = money('1.07', 'EUR');
const document = {
  lines: ['1', '2', '3'].map((id) => ({ id, amounts: { price }, levies: ['vat'] })),
};
const at = (level: Rounding['level']) =>
  assess(
    levyRule({
      currency: 'EUR',
      prices: 'exclusive',
      levies: [{ id: 'vat', rate: { percent: '19' } }],
      rounding: { level },
    }),
    document,
  );

at('line').totals[0]!.amount; // → 0.60 EUR
at('rate').totals[0]!.amount; // → 0.61 EUR
at('rate').lines.map((line) => line.levies[0]!.amount); // → [0.21 EUR, 0.20 EUR, 0.20 EUR]
at('rate').lines[0]!.levies[0]!.residual; // → -67/10000 EUR
```

### A levy's own rounding

With exclusive prices a levy may have its own `rounding`, which replaces the rule's **as a whole**: a field it leaves out takes the default, not the rule's value. Its step must be a multiple of the rule's, so the finest step goes in the rule; every figure keeps the rule's scale.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [
    { id: 'duty', rate: { percent: '12' }, rounding: { level: 'line', scale: 0, mode: 'trunc' } },
    // no mode here, so halfExpand, though the rule says trunc
    { id: 'fee', rate: { percent: '1.5' }, rounding: { level: 'line' } },
    { id: 'vat', rate: { percent: '20' }, base: ['price', 'duty'] },
  ],
  rounding: { level: 'rate', mode: 'trunc' },
});
const result = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('99.99', 'EUR') }, levies: ['duty', 'fee', 'vat'] }],
});
result.totals.map((total) => total.amount); // → [11.00 EUR, 1.50 EUR, 22.19 EUR]
```

## Cash rounding

With `payable` in the rule, the gross is rounded once more: `payable` is the sum to pay and `adjustment` is `payable − gross`; `gross` and the levies stay as they are. `scale` defaults to the currency's exponent (not the rule's `scale`), `increment` to 1 and `mode` to `'halfExpand'`. Both results have the larger of the two scales. Without `payable`, `adjustment` is zero and `payable` is the gross.

ducat doesn't look the step up: only you know that a sale is paid in cash, and where. [`cashRule`](cash.md) gives it:

```ts
import { money } from '@ducatjs/money';
import { cashRule } from '@ducatjs/money/cash';
import { assess, levyRule } from '@ducatjs/money/levies';

const cash = cashRule('CHF')!;
const rule = levyRule({
  currency: 'CHF',
  prices: 'exclusive',
  levies: [{ id: 'vat', rate: { percent: '8.1' } }],
  rounding: { level: 'line' },
  payable: { increment: cash.increment, mode: cash.rounding ?? 'halfExpand' },
});
const result = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('9.95', 'CHF') }, levies: ['vat'] }],
});
result.gross; // → 10.76 CHF
result.adjustment; // → -0.01 CHF
result.payable; // → 10.75 CHF
```

`cashRule`'s `rounding` has a wider type than `payable.mode`, so it can't be put into an object typed `LevyRule`; passed straight to `levyRule`, as here, it is checked when it runs.

## assess

`assess(rule: LevyRule, document: LevyDocument): Assessment`

The rule is checked as `levyRule` checks it, so one built by hand is refused or used as its copy would be. A `LevyDocument` is `{ lines, rates? }`, each line `{ id, amounts, levies, consignment?, quantity? }`:

- `amounts` is a plain object with a `Money` for **every** name in the rule's `amounts`, and no other, in any currency; one in the rule's currency must be a multiple of the rule's step (`10.00` and `10` are both multiples of 0.01). Write a zero as a zero.
- `levies` lists the ids that apply to this line, `[]` for none. The rule's order, not the line's, is the order of calculation.
- `consignment` is any non-empty string; the lines with one value are one consignment. A line that names a levy with a condition or bound per consignment needs one.
- `quantity` gives the [quantities](#quantities) for `perUnit` rates.
- `rates` lists [rates](#other-currencies). Each is a `Rate`. What is checked is what is read: strings `from` and `to`, and a `ratio` of positive bigints `num` and `den` (`TypeError` otherwise). Nothing else of it is looked at, the `Rate`s of [`/convert`](convert.md) are the ones meant, and `conversions` holds the object you gave; a rate from a currency to itself, or two for one pair, is a `RangeError`. One nobody needs is allowed. A threshold, bound or `perUnit` in another currency needs its rate only if some line names the levy, and `assess` doesn't find a `min` above its `max` for a levy that no line names.

A missing amount, `levies` list, consignment, quantity or rate, an unknown name or id, a repeated one, an empty or repeated line id and an amount off the step are a `RangeError`; what isn't Money is a `TypeError`. With `'unnecessary'`, a figure that would have to be rounded throws [`RoundingError`](money.md): a line's amount of a levy at level `line` with exclusive prices (with inclusive prices that amount is a cell of a spread), the sum at `rate` or `document`, a group's net with inclusive prices, the payable. The cells of a [spread](#the-spread) are not such figures, and are rounded without an error. With inclusive prices, a line whose levies add up to -100% or less is a `RangeError`: no net has its price.

When a rule or a document breaks several rules, which error is thrown isn't promised.

### The result

An `Assessment` is frozen at every depth, except the `Rate`s in `conversions`, which are yours, [as you gave them](#conversions).

- `lines`: each `{ id, net, netResidual, levies, gross }`. `net` is the sum of the line's amounts (for inclusive prices, the gross less the levies), and `netResidual`, an [`ExactMoney`](exact.md), is the exact net less `net`: zero for exclusive prices. `levies` holds a `LevyCell` for each levy the line names.
- `totals`: a `LevyTotal` for each levy that some line names, in the rule's order.
- `net`, `gross`: over all lines. **`net` + the totals = `gross`**, per line and in all.
- `adjustment`, `payable`: **`gross + adjustment = payable`** ([cash rounding](#cash-rounding)).
- `conversions`: every exchange rate used, [below](#conversions).
- `rule`: the rule's `id`, if it has one.

A `LevyTotal` is `{ id, base, rate, exact, amount, residual }`, and a `LevyCell` is the same with `decided`: `base` is the sum of what the levy's `base` names, the amounts and the **rounded** earlier levies (an earlier levy the line doesn't name counts as zero). A total's `base` leaves out the cells whose conditions failed. For exclusive prices it is what the `percent`s of `rate` were applied to; a `perUnit` takes the line's quantity, not the base. For inclusive prices it isn't: `exact` comes from the exact net and the exact earlier levies, and `base` is in rounded figures, with `net` standing for the amount. `amount` is the rounded levy, and `exact` and `residual` (`exact − amount`) are [`ExactMoney`](exact.md). Every `Money` in a result has the scale of the rule's `rounding`, except `adjustment`, `payable` and a [conversion](#conversions)'s `from`. A credit note, with every amount and every quantity negated, gives every figure negated.

A cell of a rate with a `perUnit` whose conditions hold also has `quantities`: each unit the rate asks for, once, in the order it first appears in the rate (JavaScript puts keys that are array indices, such as `'20'`, first), as the shortest decimal (`'12.5'` for `'12.50'`, `'0'` for `'-0'`). Totals have none.

`decided` is `{}` if nothing was decided. `picks`, for a rate with a `greatest` or `least` whose conditions hold, has the chosen index of **each** of them, those in a branch that wasn't picked too, in the order they are written, an outer one before those inside it. `when` has `{ met, compared }` for each condition, in the order of `when`: `compared` is the signed sum, in the threshold's currency. `bound` is `'min'` or `'max'` when a bound changed the value; a value already equal to it isn't recorded.

### Conversions

`conversions` is empty if nothing was converted. A `Conversion` is one of:

| `what`        | with                                                  | for                                                   |
| ------------- | ----------------------------------------------------- | ----------------------------------------------------- |
| `'amount'`    | `line`, `name`, `from`, `rate`, `amount`, `residual`  | each line amount, a zero too                          |
| `'threshold'` | `levy`, `rate`                                        | each rate a levy compared with                        |
| `'perUnit'`   | `levy`, `rate`                                        | each rate for a `perUnit` of a levy some line names   |
| `'bound'`     | `levy`, `bound`, `from`, `rate`, `amount`, `residual` | a bound that a cell that isn't zero was compared with |

Amounts come first, by line and then the order of `amounts`; then levy by levy, its thresholds (by currency codes), its `perUnit` rates (by currency codes) and its bounds (`min` first), each once. `rate` is **the `Rate` object you gave**, with its audit trail: the one thing in a result that is neither a copy nor frozen.

### The spread

At levels `rate` and `document` a sum is rounded with the levy's mode, and the cells must sum to it. Each exact value is rounded half away from zero; then one step is added to, or taken off, the cells with the largest error in the direction of the difference, ties by line and then the rule's order of levies. A cell that was exact, a zero too, never gets a step. Each cell is less than a step from its exact value, and negating every amount and quantity of the document negates every amount of the result.

### Tax-inclusive prices

The exact net is solved from the rates as written, never by iteration: `(price − b) / (1 + a)`, with `a` from the percents of the levies and `b` from their `perUnit`s and the line's quantities, each taken through the `base`s. Rates may be `percent`, `perUnit` and `sum`; `greatest` and `least` are a `RangeError` from `levyRule`. With a `perUnit` the net needn't have the sign of the price: free goods that bear a duty have a price of 0.00 and a net below zero, which is what the seller bears. Lines that name the same **set** of levies, in whatever order, form a group: at level `line` each line is its own, and `rate` and `document` are the same. A group's exact nets are summed and rounded once with the rule's mode; its tax, the prices less that net, is spread over its lines and levies as above, and each line's `net` is its price less its cells. So the mode rounds the net: where the levies are percentages above zero, `trunc` leaves a group's tax no smaller in size than the exact one and `expand` no larger, and to cut the tax down you take `expand` ([an example](../how-to/round-tax-on-an-invoice.md#with-tax-inclusive-prices-mode-rounds-the-net)). A line that names no levy has its amount as net. A levy has no `rounding` of its own here, and no [conditions](#conditions) or [bounds](#minimum-and-maximum): a `rounding`, a `min`, a `max` or a well-formed `when` that isn't `[]` is a `RangeError` from `levyRule` (a malformed one is a `TypeError`, as anywhere).

With one `percent` levy on one line this is `extractTax`. With several levies only the net and the tax as a whole are rounded once: a line's `net` can be more than a step from exact, and so can one levy's **total** over a group, though no cell is.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'inclusive',
  levies: [
    { id: 'a', rate: { percent: '10' } },
    { id: 'b', rate: { percent: '10' } },
  ],
  rounding: { level: 'line' },
});
const { lines } = assess(rule, {
  lines: [{ id: '1', amounts: { price: money('1', 'EUR') }, levies: ['a', 'b'] }],
});
lines[0]!.net; // → 0.83 EUR
lines[0]!.netResidual; // → 1/300 EUR
lines[0]!.levies.map((cell) => cell.amount); // → [0.09 EUR, 0.08 EUR]
```

## Cost

Time grows with lines × the levies each names × the size of their rates, plus the length of the `base` and `of` lists for each line (a sum over a consignment or the document is worked out once), and one sort for each sum that is spread. Measured once, in Node on one core of the development machine, warm:

| input                                                                                                                                                         | time            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| 1,000 lines of 3 levies, any level, either kind of price                                                                                                      | under 0.1 s     |
| 10,000 lines of 3 levies                                                                                                                                      | 0.2 s to 0.4 s  |
| 100,000 lines of 3 levies                                                                                                                                     | 1.5 s to 7 s    |
| inclusive, 10,000 lines each naming a random half of 16 levies, each on the price alone, at `0`, `5`, `7.7`, `10`, `25`, `50`, `19` and `8.875` %, each twice | 0.8 s to 1.2 s  |
| the same, each levy but the first on `['price', the levy before it]`                                                                                          | about 6 s       |
| that chain at 16 different percents of four decimals (`'0.0137'` to `'33.3337'`), 1,000 lines                                                                 | 7 s to 9 s      |
| 1 line, 1,000 levies each on all the earlier ones, at 10%                                                                                                     | about 0.2 s     |
| 100 lines of 300 levies at level `document`, every percent with its own denominator                                                                           | about 0.4 s     |
| 10,000 lines of 3 levies, one with a condition and one with a minimum and maximum, all one consignment or one document                                        | 0.1 s to 0.2 s  |
| the same in 10,000 consignments of one line                                                                                                                   | 0.1 s to 0.2 s  |
| the same, 100,000 lines in one consignment                                                                                                                    | about 1.5 s     |
| 1,000 lines of 100 levies, each with a condition on its line, consignment or the document                                                                     | 0.2 s to 0.35 s |
| 10,000 lines in 10 other currencies, converted, in one consignment or in 10,000                                                                               | 0.1 s to 0.2 s  |
| 10,000 lines of 10 amounts in 10 currencies, one condition summing them over the document                                                                     | about 0.2 s     |
| 1,000 lines of 100 levies, each with a threshold and a minimum in one of 10 currencies                                                                        | 0.3 s to 0.5 s  |
| 100,000 lines with no two amounts alike, a levy with a maximum per line among one or three, any level                                                         | 0.7 s to 1.3 s  |
| 10,000 lines of 3 levies, one the greatest of a sum of a percent and a rate per unit and a least of two, any level                                            | 0.15 s to 0.3 s |
| the same rate with a minimum or maximum per line, consignment or document, every amount and quantity different                                                | 0.1 s to 0.2 s  |
| 10,000 lines, tax-inclusive, with a percent and two rates per unit                                                                                            | 0.2 s to 0.25 s |
| 10,000 lines of a rate 10 deep                                                                                                                                | about 0.1 s     |
| 1,000 lines of a `sum` of 1,000 parts                                                                                                                         | about 0.05 s    |
| 1,000 lines of 100 units each, the rate a sum over all 100                                                                                                    | about 0.8 s     |

Exact values are reduced fractions, and some rules make their denominators long, so that time no longer grows in proportion to the size of the rule and the document. At level `document` the levies rounded together are added over the common denominator of their percents, so many unrelated ratio percents make every line slower. The parts of one levy's rate share a denominator too, at every level: percents whose denominators share no factor make every line that names the levy slower, and much faster than their number grows. A `sum` of the percents `'1/101'`, `'1/103'`, `'1/107'` and so on through the primes takes, for 1,000 lines, about 0.4 s with 100 parts, 1.2 s with 300 and 26 s with 1,000; the table's figure for 1,000 parts is for ordinary decimals. With inclusive prices a levy on levies also multiplies the percents' denominators together, so a long chain with large, unrelated ratio percents is slow in proportion to far more than its size: 100 levies each on all the earlier ones, each with a 100-digit denominator, take about 15 s for one line. And the total of a levy over inclusive lines naming many **different** sets of levies has all their divisors in its denominator, so time grows faster than the lines. No real rule has percents like these; if rules or documents come from people you don't trust, limit their size.
