# `@ducatjs/money/levies`

Taxes, duties and fees set by law, by rules you supply. **ducat ships no rates, and doesn't decide which levy applies to which goods**: each line of a document names its own. Every rate on this page is an illustration.

**Installs:** nothing: free functions and plain data. Not part of `/fn` or `/all`, where names such as `Rounding` (which `/fn` already has, for something else) would say too little.

For one rate on one amount, use [`/tax`](tax.md): `addTax` and `extractTax` give the same figures and cost a fraction of the size. This entry is for several levies, levies on levies, more than one amount per line, or a result that records what rounding left out.

Related: [the design](../explanation/tax-design.md), which also describes what isn't built yet: rounding per rate or document, rates per unit, thresholds, minimums and maximums, other currencies, cash rounding and a JSON form of results. Until then a rule or document that asks for one is refused.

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

| field      | holds                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `id`       | optional; copied into the result                                                                                                 |
| `currency` | a code ducat knows                                                                                                               |
| `prices`   | `'exclusive'`: levies are added to the amounts. `'inclusive'`: the one amount of a line already holds them                       |
| `amounts`  | the amounts each line gives, such as `['price', 'discount']`; default `['price']`; one only for inclusive prices                 |
| `levies`   | in the order they are calculated, each `{ id, rate, base? }`; may be empty                                                       |
| `rounding` | `{ level: 'line', scale?, increment?, mode? }`: the step is `increment × 10^-scale`, by default one unit of the currency's scale |

- `rate` is a `LevyRate`, `{ percent }`: a string, either a decimal (`'7.7'`, `'-15'`, `'1.9e1'`) or two around one `/` (`'1/3'`). A decimal is `[+-]digits[.digits][e[+-]digits]`, with at most 1000 decimal places and an exponent of at most 1000.
- `base` names what the levy is computed on: amounts and **earlier** levies. Default: all the amounts. A discount is an amount, given as a negative one: with it in `base` the levy is on the discounted price, without it on the full price. With inclusive prices every `base` includes the amount, which there stands for the net.
- Amounts and levies share one namespace: no name twice, in the rule or in one `base`.
- `mode`, a `Mode`, is one of `'halfEven'`, `'halfExpand'` (default), `'halfTrunc'`, `'expand'`, `'trunc'` and `'unnecessary'`. `ceil`, `floor`, `halfCeil` and `halfFloor` are refused, naming the mode to use: a credit note would not mirror its invoice.
- `rounding` is a `Rounding`. `scale` and `increment` have [`roundingPolicy`](policy.md)'s limits.

A `TypeError` is an unknown field, `null` or a value of the wrong type, or a missing field. A `RangeError` is a bad value, and also a levy without a `rate`. An unknown field is any enumerable one the format doesn't have, inherited too (except from `Object.prototype`); `undefined` counts as absent.

## assess

`assess(rule: LevyRule, document: LevyDocument): Assessment`

The rule is checked as `levyRule` checks it, so one built by hand is refused or used as its copy would be. A `LevyDocument` is `{ lines }`, each line `{ id, amounts, levies }`:

- `amounts` is a plain object with a `Money` for **every** name in the rule's `amounts`, and no other, in the rule's currency and a multiple of its step (`10.00` and `10` are both multiples of 0.01). Write a zero as a zero.
- `levies` lists the ids that apply to this line, `[]` for none. The rule's order, not the line's, is the order of calculation.

A missing amount or `levies` list, an unknown name or id, a repeated one, an empty or repeated line id, an amount in another currency and an amount off the step are a `RangeError`; what isn't Money is a `TypeError`. With `'unnecessary'`, a figure that would have to be rounded throws [`RoundingError`](money.md). With inclusive prices, a line whose levies add up to -100% or less is a `RangeError`: no net has its price.

### The result

An `Assessment` is frozen at every depth.

- `lines`: each `{ id, net, netResidual, levies, gross }`. `net` is the sum of the line's amounts (for inclusive prices, the gross less the levies); `levies` holds a `LevyCell` for each levy the line names.
- `totals`: a `LevyCell` for each levy that some line names, in the rule's order.
- `net`, `gross`: over all lines. **`net` + the totals = `gross`**, per line and in all.
- `rule`: the rule's `id`, if it has one.

A `LevyCell` is `{ id, base, rate, exact, amount, residual }`: `base` is what `rate` was applied to (the named amounts and the **rounded** earlier levies; an earlier levy the line doesn't name counts as zero), `amount` is the rounded levy, and `exact` and `residual` (`exact − amount`) are [`ExactMoney`](exact.md). Every `Money` in a result has the scale of the rule's `rounding`. A credit note, with every amount negated, gives every figure negated.

### Tax-inclusive prices

The exact net is solved from the rates as written, never by iteration, and rounded once per line with the rule's mode; the tax, the price less that net, is then spread over the line's levies: each exact value rounded half away from zero, and a step added to those with the largest error until they sum to the tax (ties go to the earlier levy). With one levy this is `extractTax`. With several, only the net and the tax as a whole are rounded once, and `base` of a cell is in rounded figures, so `exact` can't be recomputed from it.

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

Time grows with lines × the levies each names, plus the length of the `base` lists for each line. Measured once, in Node on one core of the development machine, warm:

| input                                                     | time         |
| --------------------------------------------------------- | ------------ |
| 10,000 lines of 3 levies                                  | about 0.5 s  |
| 100,000 lines of 3 levies                                 | 1.5 s to 6 s |
| 1 line, 1,000 levies each on all the earlier ones, at 10% | about 1 s    |
| 1 line with an amount of 100,000 digits                   | under 0.1 s  |

`assess` checks the rule on every call, which for those 1,000 chained levies (500,000 names in `base`) is about 0.5 s of the second.

Exact values are reduced fractions, and with inclusive prices a levy on levies multiplies their denominators. So a long chain of levies with large, unrelated ratio percents is slow in proportion to far more than its size: 100 levies each on all the earlier ones, each with a 100-digit denominator, take about 25 s for one line. No real rule looks like that; if rules come from people you don't trust, limit their size.
