# How to round tax on an invoice

At which point is tax rounded, and how do you say it? With [`@ducatjs/money/levies`](../reference/levies.md) the `level` of a rule's `rounding` says at which point, and its `mode` says which way:

| you want the tax rounded          | `level`  |
| --------------------------------- | -------- |
| once on each line                 | `'line'` |
| once for each rate on the invoice | `'rate'` |

With tax-exclusive prices, `level: 'rate'` rounds once for each **levy**, over the lines that name it, so give each rate one levy (a levy with a [minimum or maximum per consignment](../reference/levies.md#minimum-and-maximum) is rounded once for each consignment). There is also [`'document'`](../reference/levies.md#rounding), one rounding of the levies together. A levy with [a `rounding` of its own](../reference/levies.md#a-levys-own-rounding) takes that instead of the rule's.

Tax-inclusive prices are [rounded differently](#with-tax-inclusive-prices-mode-rounds-the-net): `'document'` is then the same as `'rate'`, and a `rounding` on a levy is a `RangeError`.

`mode` is `'halfExpand'` unless you say otherwise. `'trunc'` rounds toward zero and `'expand'` away from zero; [the reference](../reference/levies.md#rounding) lists the others.

The two examples below, named for Japan and China, show how to express a rule; ducat hasn't checked them against the regulations of either country, so take rates, rounding and tolerance from your tax authority or an adviser.

## Example (Japan): yen, two rates, rounded once per rate

Three lines at 10% and two at 8%. Both percentages are inputs of this example, as is the choice of `'trunc'` or `'expand'`.

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule, type Mode, type Rounding } from '@ducatjs/money/levies';

const lines = [
  ['standard', '105'],
  ['standard', '105'],
  ['standard', '105'],
  ['reduced', '120'],
  ['reduced', '120'],
] as const;

const invoice = (level: Rounding['level'], mode: Mode, sign = 1) =>
  assess(
    levyRule({
      currency: 'JPY',
      prices: 'exclusive',
      levies: [
        { id: 'standard', rate: { percent: '10' } },
        { id: 'reduced', rate: { percent: '8' } },
      ],
      rounding: { level, mode },
    }),
    {
      lines: lines.map(([rate, price], at) => ({
        id: String(at + 1),
        amounts: { price: money(price, 'JPY').multiply(sign) },
        levies: [rate],
      })),
    },
  );

// base is the taxable amount of each rate, amount its tax
const summary = (result: ReturnType<typeof invoice>) =>
  result.totals.map((total) => `${total.id}: ${total.amount} on ${total.base}`);

const perRate = invoice('rate', 'trunc');
summary(perRate); // → ['standard: 31 JPY on 315 JPY', 'reduced: 19 JPY on 240 JPY']
perRate.gross; // → 605 JPY
```

The exact taxes are 31.5 and 19.2 JPY. The same invoice at level `'line'`, or with `'expand'`, has other totals:

<!-- doctest: continue -->

```ts
summary(invoice('line', 'trunc')); // → ['standard: 30 JPY on 315 JPY', 'reduced: 18 JPY on 240 JPY']
summary(invoice('rate', 'expand')); // → ['standard: 32 JPY on 315 JPY', 'reduced: 20 JPY on 240 JPY']
summary(invoice('line', 'expand')); // → ['standard: 33 JPY on 315 JPY', 'reduced: 20 JPY on 240 JPY']
```

At level `'rate'` a line's tax is its share of the rounded total, not the line's own tax rounded with `mode`. Here two lines of 105 JPY carry 10 JPY and the third 11 ([the spread](../reference/levies.md#the-spread)):

<!-- doctest: continue -->

```ts
perRate.lines.map((line) => line.levies[0]!.amount); // → [10 JPY, 10 JPY, 11 JPY, 9 JPY, 10 JPY]
```

Negating every line of this invoice negates every figure of the result:

<!-- doctest: continue -->

```ts
const creditNote = invoice('rate', 'trunc', -1);
summary(creditNote); // → ['standard: -31 JPY on -315 JPY', 'reduced: -19 JPY on -240 JPY']
creditNote.gross; // → -605 JPY
```

## With tax-inclusive prices, `mode` rounds the net

With `prices: 'inclusive'` the mode rounds the **net**, and the tax is what remains of the price. What is rounded once is a line at level `'line'`, and at level `'rate'` the lines that name the same levies. Where the levies are percentages above zero, `'trunc'` leaves its tax no smaller in size than the exact tax, and `'expand'` no larger. To cut the tax down, take `'expand'`.

Two lines of 555 JPY that include 10% hold 100.909… JPY of tax:

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule, type Mode, type Rounding } from '@ducatjs/money/levies';

const invoice = (level: Rounding['level'], mode: Mode) =>
  assess(
    levyRule({
      currency: 'JPY',
      prices: 'inclusive',
      levies: [{ id: 'standard', rate: { percent: '10' } }],
      rounding: { level, mode },
    }),
    {
      lines: ['1', '2'].map((id) => ({
        id,
        amounts: { price: money('555', 'JPY') },
        levies: ['standard'],
      })),
    },
  );

invoice('rate', 'trunc').totals[0]!.amount; // → 101 JPY
invoice('rate', 'trunc').net; // → 1009 JPY
invoice('rate', 'trunc').totals[0]!.base; // → 1009 JPY, the taxable amount is the rounded net
invoice('rate', 'expand').totals[0]!.amount; // → 100 JPY
invoice('rate', 'expand').net; // → 1010 JPY
invoice('rate', 'expand').totals[0]!.base; // → 1010 JPY
invoice('line', 'trunc').totals[0]!.amount; // → 102 JPY
invoice('line', 'expand').totals[0]!.amount; // → 100 JPY
```

## Example (China): yuan, rounded per line, checked against a tolerance

13% on each line, rounded to two decimals. The percentage and the tolerance are assumptions of this example; set your own. ducat applies no tolerance: your code compares.

At level `'line'` the total's `amount` is the sum of the lines' taxes, `exact` is the exact tax and `residual` is `exact - amount`, so the absolute value of `residual` is the distance between the two:

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

// an assumption of this example, not a figure from any authority
const TOLERANCE = money('0.02', 'CNY');

const rule = levyRule({
  currency: 'CNY',
  prices: 'exclusive',
  levies: [{ id: 'vat', rate: { percent: '13' } }],
  rounding: { level: 'line' },
});
const taxOf = (prices: string[]) =>
  assess(rule, {
    lines: prices.map((price, at) => ({
      id: String(at + 1),
      amounts: { price: money(price, 'CNY') },
      levies: ['vat'],
    })),
  }).totals[0]!;

const within = taxOf(['0.35', '0.35', '0.35', '9.99']);
within.amount; // → 1.45 CNY
within.exact; // → 897/625 CNY (1.4352)
within.residual; // → -37/2500 CNY (-0.0148)
within.residual.abs().lessThanOrEqual(TOLERANCE); // → true

// each line of 0.35 has 0.0455 of tax, billed as 0.05
const outside = taxOf(['0.35', '0.35', '0.35', '0.35', '0.35', '0.35']);
outside.amount; // → 0.30 CNY
outside.residual; // → -27/1000 CNY
outside.residual.abs().lessThanOrEqual(TOLERANCE); // → false
```

### Compare with a total computed by someone else

Someone who rounds the exact tax of the invoice once gets 1.44 CNY for the first invoice, not 1.45. Get that figure from `exact`, with the rounding they use:

<!-- doctest: continue -->

```ts
const roundedOnce = within.exact.round('halfExpand');
roundedOnce; // → 1.44 CNY
within.amount.subtract(roundedOnce); // → 0.01 CNY
```

Negating every line of this invoice negates every figure of the result:

<!-- doctest: continue -->

```ts
const credited = taxOf(['-0.35', '-0.35', '-0.35', '-9.99']);
credited.amount; // → -1.45 CNY
credited.residual; // → 37/2500 CNY
credited.residual.abs().lessThanOrEqual(TOLERANCE); // → true
```

## Related

- Guide: [How to add and extract tax](add-and-extract-tax.md), for one percentage on one amount
- Reference: [`@ducatjs/money/levies`](../reference/levies.md)
- Explanation: [the design of levies](../explanation/tax-design.md), [About rounding](../explanation/rounding.md)
