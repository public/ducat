# `@ducatjs/money/levies`

Taxes, duties and fees set by law, by rules you supply. **ducat ships no rates, and doesn't decide which levy applies to which goods**: each line of a document names its own. Every rate on this page is an illustration.

**Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `Rounding` (which `/fn` already has, for something else) would say too little.

For one rate on one amount, use [`/tax`](tax.md): `addTax` and `extractTax` give the same figures and cost a fraction of the size. This entry is for several levies, levies on levies, more than one amount per line, rounding per rate or document, cash rounding, or a result that records what rounding left out.

Related: [the design](../explanation/tax-design.md), which also describes what isn't built yet: rates per unit, thresholds, minimums and maximums, other currencies and a JSON form of results. Until then a rule or document that asks for one is refused.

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
| `levies`   | in the order they are calculated, each `{ id, rate, base?, rounding? }`; may be empty                            |
| `rounding` | `{ level, scale?, increment?, mode? }`: see [rounding](#rounding)                                                |
| `payable`  | optional `{ scale?, increment?, mode? }`: see [cash rounding](#cash-rounding)                                    |

- `rate` is a `LevyRate`, `{ percent }`: a string, either a decimal (`'7.7'`, `'-15'`, `'1.9e1'`) or two around one `/` (`'1/3'`). A decimal is `[+-]digits[.digits][e[+-]digits]`, with at most 1000 decimal places and an exponent of at most 1000.
- `base` names what the levy is computed on: amounts and **earlier** levies. Default: all the amounts. A discount is an amount, given as a negative one: with it in `base` the levy is on the discounted price, without it on the full price. With inclusive prices every `base` includes the amount, which there stands for the net.
- Amounts and levies share one namespace: no name twice, in the rule or in one `base`.

A `TypeError` is an unknown field, `null` or a value of the wrong type, or a missing field. A `RangeError` is a bad value, and also a levy without a `rate`. An unknown field is any enumerable one the format doesn't have, inherited too (except from `Object.prototype`); `undefined` counts as absent.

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

The rule is checked as `levyRule` checks it, so one built by hand is refused or used as its copy would be. A `LevyDocument` is `{ lines }`, each line `{ id, amounts, levies }`:

- `amounts` is a plain object with a `Money` for **every** name in the rule's `amounts`, and no other, in the rule's currency and a multiple of its step (`10.00` and `10` are both multiples of 0.01). Write a zero as a zero.
- `levies` lists the ids that apply to this line, `[]` for none. The rule's order, not the line's, is the order of calculation.

A missing amount or `levies` list, an unknown name or id, a repeated one, an empty or repeated line id, an amount in another currency and an amount off the step are a `RangeError`; what isn't Money is a `TypeError`. With `'unnecessary'`, a figure that would have to be rounded throws [`RoundingError`](money.md): a line's amount of a levy at level `line` with exclusive prices (with inclusive prices that amount is a cell of a spread), the sum at `rate` or `document`, a group's net with inclusive prices, the payable. The cells of a [spread](#the-spread) are not such figures, and are rounded without an error. With inclusive prices, a line whose levies add up to -100% or less is a `RangeError`: no net has its price.

When a rule or a document breaks several rules, which error is thrown isn't promised.

### The result

An `Assessment` is frozen at every depth.

- `lines`: each `{ id, net, netResidual, levies, gross }`. `net` is the sum of the line's amounts (for inclusive prices, the gross less the levies), and `netResidual`, an [`ExactMoney`](exact.md), is the exact net less `net`: zero for exclusive prices. `levies` holds a `LevyCell` for each levy the line names.
- `totals`: a `LevyCell` for each levy that some line names, in the rule's order.
- `net`, `gross`: over all lines. **`net` + the totals = `gross`**, per line and in all.
- `adjustment`, `payable`: **`gross + adjustment = payable`** ([cash rounding](#cash-rounding)).
- `rule`: the rule's `id`, if it has one.

A `LevyCell` is `{ id, base, rate, exact, amount, residual }`: `base` is the sum of what the levy's `base` names, the amounts and the **rounded** earlier levies (an earlier levy the line doesn't name counts as zero). For exclusive prices it is what `rate` was applied to. For inclusive prices it isn't: `exact` comes from the exact net and the exact earlier levies, and `base` is in rounded figures, with `net` standing for the amount. `amount` is the rounded levy, and `exact` and `residual` (`exact − amount`) are [`ExactMoney`](exact.md). Every `Money` in a result but `adjustment` and `payable` has the scale of the rule's `rounding`. A credit note, with every amount negated, gives every figure negated.

### The spread

At levels `rate` and `document` a sum is rounded with the levy's mode, and the cells must sum to it. Each exact value is rounded half away from zero; then one step is added to, or taken off, the cells with the largest error in the direction of the difference, ties by line and then the rule's order of levies. A cell that was exact, a zero too, never gets a step. Each cell is less than a step from its exact value, and negating every input negates every output.

### Tax-inclusive prices

The exact net is solved from the rates as written, never by iteration. Lines that name the same **set** of levies, in whatever order, form a group: at level `line` each line is its own, and `rate` and `document` are the same. A group's exact nets are summed and rounded once with the rule's mode; its tax, the prices less that net, is spread over its lines and levies as above, and each line's `net` is its price less its cells. A line that names no levy has its amount as net. A levy has no `rounding` of its own here.

With one levy on one line this is `extractTax`. With several levies only the net and the tax as a whole are rounded once: a line's `net` can be more than a step from exact, and so can one levy's **total** over a group, though no cell is.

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

Time grows with lines × the levies each names, plus the length of the `base` lists for each line, and one sort for each sum that is spread. Measured once, in Node on one core of the development machine, warm:

| input                                                                                                                                                         | time           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| 1,000 lines of 3 levies, any level, either kind of price                                                                                                      | under 0.1 s    |
| 10,000 lines of 3 levies                                                                                                                                      | 0.2 s to 0.4 s |
| 100,000 lines of 3 levies                                                                                                                                     | 1.5 s to 7 s   |
| inclusive, 10,000 lines each naming a random half of 16 levies, each on the price alone, at `0`, `5`, `7.7`, `10`, `25`, `50`, `19` and `8.875` %, each twice | 0.8 s to 1.2 s |
| the same, each levy but the first on `['price', the levy before it]`                                                                                          | about 6 s      |
| that chain at 16 different percents of four decimals (`'0.0137'` to `'33.3337'`), 1,000 lines                                                                 | 7 s to 9 s     |
| 1 line, 1,000 levies each on all the earlier ones, at 10%                                                                                                     | about 0.2 s    |
| 100 lines of 300 levies at level `document`, every percent with its own denominator                                                                           | about 0.4 s    |

Exact values are reduced fractions, and two things make their denominators long. With inclusive prices a levy on levies multiplies them, so a long chain with large, unrelated ratio percents is slow in proportion to far more than its size: 100 levies each on all the earlier ones, each with a 100-digit denominator, take about 15 s for one line. And the total of a levy over inclusive lines naming many **different** sets of levies has all their divisors in its denominator, so time grows faster than the lines. No real rule looks like the first; if rules or documents come from people you don't trust, limit their size.
