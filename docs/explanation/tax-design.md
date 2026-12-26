# Taxes and duties: design of `@ducatjs/money/levies`

Status: a design (ducat-eg3.1), built in steps. **Built (ducat-eg3.2 to .5):** `levyRule` and `assess` with every rate kind, `base`, both price kinds, rounding per line, rate and document, a levy's own rounding, cash rounding of the total, conditions, bounds, consignments and amounts in other currencies: [the reference page](../reference/levies.md). **What else is here is not built yet**: the [later beads](#build-order-and-changes-to-the-beads), of which eg3.6 is deferred. The blocks that run are checked by CI; the others are declarations or sketches, marked so that the doctests skip them.

ducat does the arithmetic of taxes and duties exactly, with rules the caller supplies. It ships no tax or duty rates, tariff schedules, thresholds or product classifications: they change often, differ by goods and place, and a stale copy gives a wrong amount without an error ([what ducat does ship](decisions.md)). Finding which rate applies to which goods is the caller's job. Every rate in this document is an illustration.

## The entry and its name

`@ducatjs/money/levies`: free functions, no `Money` methods, no global state. "Levy" covers a tax, a duty and a fee set by law, and no other file in ducat's `src/` or `docs/`, nor its `package.json`, uses the word.

Refused: `charges` (the name in the request). To a payment processor, which ducat has entries for, a charge is a card payment; in EN 16931 a charge is a surcharge, the opposite of an allowance (`cbc:ChargeIndicator`), and not a tax. Also refused: growing `/tax`, whose 0.3 kB of `addTax` and `extractTax` users would then pay for the engine.

<!-- doctest: skip (not built) -->

```ts
levyRule(json: unknown): LevyRule; // validates once; throws RangeError or TypeError
assess(rule: LevyRule, document: LevyDocument): Assessment;
```

## The rule

A rule is plain JSON data.

<!-- doctest: skip (not built) -->

```ts
interface LevyRuleJSON {
  id?: string; // copied into the result, for audit
  currency: string;
  prices: 'exclusive' | 'inclusive';
  amounts?: string[]; // the amounts a line carries; default ['price']
  levies: {
    id: string; // one id per rate and tax category
    rate: LevyRate;
    base?: string[]; // amount names and earlier levy ids; default: all amounts
    when?: Condition[]; // all must hold
    min?: Bound;
    max?: Bound;
    rounding?: Rounding; // replaces the rule's, for this levy
  }[];
  rounding: Rounding;
  payable?: { scale?: number; increment?: number; mode?: Mode }; // cash rounding
}
type LevyRate =
  | { percent: string } // a decimal ('7.7') or a ratio ('1/3'); may be negative
  | { perUnit: { amount: string; unit: string; currency?: string } }
  | { sum: LevyRate[] } // compound: ad valorem plus specific
  | { greatest: LevyRate[] } // "10%, but at least 2 per kg"
  | { least: LevyRate[] };
interface Rounding {
  level: 'line' | 'rate' | 'document';
  scale?: number; // default: the currency's exponent
  increment?: number; // default 1
  mode?: Mode; // default 'halfExpand'
}
type Mode = 'halfEven' | 'halfExpand' | 'halfTrunc' | 'expand' | 'trunc' | 'unnecessary';
interface Condition {
  on: 'line' | 'consignment' | 'document';
  of: string[]; // amount names and earlier levy ids, summed
  is: 'atLeast' | 'over' | 'upTo' | 'below';
  amount: { amount: string; currency: string };
}
interface Bound {
  amount: string;
  currency?: string;
  per: 'line' | 'consignment' | 'document';
}
```

`levyRule` refuses unknown fields; duplicate ids (amounts and levies share one namespace); a `base` or `of` that names anything but an amount or an earlier levy; an empty `amounts`, `base`, `of`, `sum`, `greatest` or `least`; a `min` and `max` that differ in `per`, or cross in one currency; and the combinations refused below. `levies: []` is a valid rule, and `when: []` is the same as no `when`. It also refuses a name given twice in one `base` or `of` (counted twice it would double the levy, or the sum compared, without an error), and an empty id of the rule or of a levy, or an empty amount name.

The `amount` of a condition or a bound is a decimal string as `percent`'s are (no ratio), zero or more, at any number of decimals; a negative one is a `RangeError`. A condition's `currency` must be given and a bound's may be left out, which means the rule's currency; a given one must be one ducat knows. A bound in the rule's currency must be a multiple of the levy's step (`RangeError`). A `min` above its `max` is a `RangeError`: from `levyRule` if both are in one currency, else from `assess`, once both are converted. `levyRule` needs no exchange rate and says nothing about amounts in other currencies.

A **rate** is an object with exactly one of the five fields (two are a `TypeError`, none, as in `{}`, is a missing rate: a `RangeError`). `sum` adds its rates; `greatest` and `least` take one of them, [by magnitude](#conditions-bounds-and-rates-per-unit). A list holds at least one rate (empty: `RangeError`), and one is enough. Rates nest at most **10 deep**, the levy's `rate` being the first (`RangeError`), so that no rule can exhaust the stack. Every `percent` in a rate is of the levy's one `base`. In `perUnit`, `amount` is a decimal string of either sign with any number of decimals (no ratio), `unit` a string that isn't empty, compared exactly (nothing is trimmed, and no unit is converted), and `currency`, which may be left out for the rule's, one ducat knows. `amount` and `unit` are required.

In `rounding` and in a levy's own, `level` is required; `payable` has no `level`, and `{}` is a valid one.

**Reading** follows [the ledger's rules](ledger-design.md). `levyRule` takes the parsed JSON value, not a string of it. An unknown field is any enumerable name, own or inherited, that the format doesn't have, except one only inherited from `Object.prototype`; `undefined` counts as absent; each value is read once. The result is a copy of what was written (defaults are not filled in), frozen at every depth, and `JSON.stringify` of it reads back as an equal rule. `assess` validates the rule it is given in the same way, so a hand-built one is checked or refused.

**Errors.** When a rule or a document breaks several rules, which error comes is not promised. A `TypeError` is an unknown field, `null` or a value of the wrong type, or a required field that isn't there; a `RangeError` is a bad value. Four missing things are bad values: a levy's `rate`, a line's `levies` list, a line's `amounts`, and one amount in it. A field or rate kind of a later bead is refused as an unknown one (`TypeError`); a `level` that is a string but none of the three is a bad value (`RangeError`).

`currency` must be one ducat knows when `levyRule` runs. `scale` and `increment` have [`roundingPolicy`](../reference/policy.md)'s limits. `percent` is a string only, since a number would bring its binary error: a decimal as ducat reads one (`[+-]digits[.digits][e[+-]digits]`, ASCII, at most 1000 fraction digits and an exponent of at most 1000), or two of them around one `/`, the second not zero. Refused: several slashes, which `ratio()` would read as nested ratios.

- **`base` is the only mechanism** for what a levy is computed on: the net, earlier levies (compounding), CIF or FOB, VAT on duty. Refused: flags such as `compound: true`, which can't say _which_ earlier levies, and callbacks, which can't be stored, compared or checked.
- **A discount is an amount of the line, not a levy.** `amounts` names it (`['price', 'discount']`), the line gives it as a negative amount, and each levy's `base` states the order: with `discount`, discount before tax; without, after. `net` is the price less the discount either way. Refused: a discount as a levy with a negative percent, since `net` would be the sum before it (100, not 90) and the ledger would post it as a tax. A negative percent stays for a levy that reduces the total, such as a withholding. With inclusive prices there is one amount: take the discount off it, or use a negative line with the same levies.
- **Six rounding modes.** Five that round, and `unnecessary`, which throws `RoundingError` for either sign when an amount at a rounding point is not a step multiple, so a rule can assert that none is rounded there (a spread's cells still use `halfExpand`). `ceil`, `floor`, `halfCeil` and `halfFloor` are refused, because a credit note would not mirror its invoice: `ceil` takes 0.005 to 0.01 and -0.005 to 0.00. The error names the mirrored mode to use: `expand` for `ceil`, `trunc` for `floor`, `halfExpand` for `halfCeil`, `halfTrunc` for `halfFloor`.

## The document and which levies apply

<!-- doctest: skip (not built) -->

```ts
interface LevyDocument {
  lines: {
    id: string;
    amounts: Record<string, Money>; // every name in the rule's `amounts`, no other
    quantity?: Record<string, string | Fixed>; // unit → quantity: { kg: '12.5' }
    levies: string[]; // the ids of the levies that apply to this line
    consignment?: string; // the lines with one value are one consignment
  }[];
  rates?: Rate[]; // ducat exchange rates, when a currency differs
}
```

**Each line names its levies.** A document with lines at two rates lists two levies in one rule, and each line names one. `levies` is required: `[]` means no cells, and the line's amounts still count in the net. A missing list, an unknown id, or a levy or line id given twice is a `RangeError`. The rule's order, not the line's, is the order of calculation and of cells. A document with no lines is valid: `net` and `gross` are zero and `totals` is empty. An empty line id is a `RangeError`, and so is an empty `consignment`. A line without a `consignment` belongs to none.

**`quantity`** gives the line's quantity per unit, for the levies that have a `perUnit` rate. A value is a decimal string as `percent`'s are (no ratio) or a `Fixed`, of which only `value` (a safe integer or a bigint) and `scale` (an integer, 0 to 1000) are read, so that the class isn't loaded; any other value, a number or a `Money` among them, is a `TypeError`. `quantity` is a plain object as `amounts` is, its units are its own enumerable string keys, each value is read once and checked whether or not a levy uses the unit, and `undefined` is absent. Units that no levy uses are allowed; an empty unit is a `RangeError`. A line that names a levy must give **every unit its rate names**, in whatever branch (`RangeError` naming the line, the levy and the unit), whether or not the levy's conditions hold.

**`rates`** lists exchange rates: each is a `Rate`, of which only `from` and `to` (strings) and `ratio.num` and `ratio.den` (positive bigints) are checked (`TypeError` otherwise; the `Rate`s of `/convert` are the ones meant), and a rate from a currency to itself, or two for the same pair, equal or unused ones too, are a `RangeError`. A rate nobody needs is allowed (pass the day's table) and isn't listed in the result. Its `from`, `to` and `ratio` are read once, before the calculation, and nothing else of it: which rate applies on which day is the caller's to say.

**Each line gives every amount** in the rule's `amounts`, writing a zero as zero: a missing or unknown name is a `RangeError`, since a forgotten freight counted as zero is a wrong duty without an error. Only an earlier levy the line doesn't name counts as zero in `base` and `of`, so one VAT levy serves dutiable and duty-free lines.

Refused: every levy applying to every line, which cannot express two rates; and matching lines by product code, which is classification.

## The result

<!-- doctest: skip (not built) -->

```ts
interface Assessment {
  rule?: string;
  lines: {
    id: string;
    net: Money;
    netResidual: ExactMoney; // zero for exclusive prices
    levies: LevyCell[];
    gross: Money;
  }[];
  totals: {
    id: string;
    rate: LevyRate;
    base: Money; // the cells' bases, leaving out failed conditions
    exact: ExactMoney;
    amount: Money;
    residual: ExactMoney;
  }[]; // one per levy that a line names, in rule order
  conversions: Conversion[]; // every exchange rate used
  net: Money;
  gross: Money; // net + every total
  adjustment: Money; // cash rounding
  payable: Money; // gross + adjustment
}
type Conversion =
  | {
      what: 'amount';
      line: string;
      name: string;
      from: Money;
      rate: Rate;
      amount: Money;
      residual: ExactMoney;
    }
  | {
      what: 'bound';
      levy: string;
      bound: 'min' | 'max';
      from: Money;
      rate: Rate;
      amount: Money;
      residual: ExactMoney;
    }
  | { what: 'threshold' | 'perUnit'; levy: string; rate: Rate }; // converted exactly, not rounded
// `rate` is the object the caller gave
interface LevyCell {
  id: string;
  base: Money;
  rate: LevyRate;
  exact: ExactMoney;
  amount: Money;
  residual: ExactMoney;
  quantities?: Record<string, string>; // unit → the line's quantity, for the units the rate names
  decided: {
    when?: { met: boolean; compared: ExactMoney }[];
    picks?: number[];
    bound?: 'min' | 'max';
  };
}
```

- **`base`** is the sum of the breakdown's figures that the levy's `base` names: the line's amounts after step 1 below (for inclusive prices the line's `net`, its gross less its cells) and the rounded earlier levies. It is what the rate's `percent`s are of; a `perUnit` takes the line's quantity instead. For inclusive prices `exact` comes from the exact net, so it can't be recomputed from `base`. A cell whose condition failed shows its base and a zero amount; `totals.base` leaves it out, so a taxable amount holds only what was taxed.
- **`quantities`** is on a cell whose rate has a `perUnit` and whose conditions hold, never on a total (adding up the lines' quantities is the caller's): each unit the rate names once, in the order it first appears in the rate, branches that weren't picked included, as the shortest decimal (`'12.5'` for `'12.50'`, `'0'` for `'-0'`). JavaScript puts keys that are array indices (`'20'`) before the others.
- **`conversions`** is always there, empty if nothing was converted: first the amounts of step 1 (by line, then `amounts` order; a zero too), then, levy by levy in rule order, its `threshold` rates, `perUnit` rates and bounds (`min` first). Each is listed once per levy, and the rates of one kind sorted by the two currency codes, `from` first. A levy no line names has none. A `perUnit` rate in another currency is listed for each pair, whether or not the levy's conditions hold anywhere. A bound is listed if a cell that wasn't zero before it was compared with it. In an `amount` or `bound` entry, `from` is the amount before conversion (a bound's at the decimals written, or its currency's exponent if that is more), `amount` the converted and rounded one, and `residual` the exact converted value less it. `rate` is the `Rate` object the caller gave, so that its audit chain stays with it: the one thing in a result that is not a frozen copy.
- **`decided`** is on every cell, `{}` if nothing was decided, and never on a total. `when` is there if the levy has conditions: `met` and `compared`, the signed sum a condition compared, in the threshold's currency, one per condition in the order of `when`. Every condition is evaluated even after one has failed, so a missing rate is always an error. `bound` is there only if a bound changed the value: a value already equal to it isn't recorded. `picks` is there if the rate has a `greatest` or a `least` and the conditions hold: the chosen index of **each** of them, those in a branch that wasn't picked too, in the order they are written (an outer one before those inside it); a tie takes the first.
- **Every `Money` of a result but `adjustment`, `payable` and a conversion's `from` has the scale of the rule's rounding** (`scale`, else the currency's exponent), a zero too, so a levy rounded to whole euros reads 12.00. A cell and a total carry the rate as the rule wrote it.
- **The result is frozen at every depth**, its `Money` and `ExactMoney` too, and shares nothing with the document, except for each `rate` in `conversions`: the caller's own object, neither copied nor frozen; the caller's `Money` stays unfrozen.
- **`totals`** has no entry for a levy that no line names, and has one for every levy a line names, even if all its cells are zero.
- **The residual is `exact − rounded`** everywhere, as in `roundWithResidual`, and a levy's cell residuals add up to its total's.
- **Cash rounding is not in the gross.** `net + Σ levies = gross`, and `gross + adjustment = payable`, and `gross` never changes; a rule without `payable` leaves `adjustment` zero and `payable` equal to `gross` ([cash rounding](#cash-rounding)). Refused: rounding the gross to cash, which would no longer be the taxed total.
- **A JSON form of results and `formatAssessment` are deferred** (ducat-eg3.6): there is none, and no format is promised. `ExactMoney.toJSON` throws on purpose.

## Calculation and rounding points

The **step** is `increment × 10^-scale`. Line amounts in the rule's currency must be multiples of the rule's step (`RangeError`), at whatever scale they are written (one in another currency may have any value): the caller rounds a unit price times a quantity to a line amount first. Refused: rounding it silently, an extra rounding point the breakdown would not show.

For exclusive prices:

1. Convert each foreign amount into the rule's currency with the document's rate, round it once to the rule's step with the rule's mode (`unnecessary` applies to it), and record it in `conversions`.
2. Take the levies in the rule's order, those at level `document` last. **Each is wholly rounded before the next starts**: compute its exact value per line (conditions, then, where they hold, the rate, then bounds), then round at its level. The levies at level `document` are rounded together, after all others and whatever their place in the rule; their `base` may name earlier levies of the other levels. Cells and totals stay in the rule's order.
3. A later `base` uses the **rounded** earlier amounts, so anyone can reproduce it from the breakdown. Refused: the exact amounts (import VAT on 103.776 of duty that is billed as 103.78). There is no way to ask for them: no authority's text could be opened to say whether one requires them, so the caller has to check that; the format could gain `base: [{ id, exact: true }]`.
4. Net, totals and gross are sums of rounded figures: a line's `net` is the sum of all its amounts, its `gross` that plus its cells. The cash rounding comes last.

The three levels:

- **`line`**: each line's amount of the levy is rounded. The total is their sum.
- **`rate`**: the levy's exact amounts are summed over the lines that name it (and whose conditions hold), the sum is rounded, and the result is spread back over those lines. The group is the levy **id**, not its percent: EN 16931 groups by tax category and rate, so two levies at one percent stay two groups.
- **`document`**: one rounding of the exact sum over **all** levies at this level, spread over every (line, levy) cell. With one such levy it equals `rate`; with two, `rate` rounds twice and `document` once. These levies need identical rounding (the same step and mode once defaults are filled in: in EUR `{ level, scale: 2 }` equals `{ level }`), and none may be named in a later `base` or `of`, since it has no rounded amount until all of them are computed. `levyRule` refuses both (`RangeError`), for either kind of price.

A levy's own `rounding` replaces the rule's **as a whole**, so duty can be rounded per line to whole units while VAT is rounded per rate. A field it leaves out takes the documented default (the currency's exponent, 1, `halfExpand`), not the rule's value. Its step must be a multiple of the rule's step (`RangeError` from `levyRule`): otherwise `net`, `gross` and a later `base` would hold amounts the rule's scale can't show. So the finest step goes in the rule and the coarser ones on the levies. Refused: one rounding per rule, which cannot say that.

### The spread

Round each exact amount of a group to the step with `halfExpand`. Let `T` be the exact sum rounded once with the levy's mode (for inclusive prices `T` is instead [gross less net](#tax-inclusive-prices)), and `D = T − Σ rounded`. Add one step, with the sign of `D`, to the `|D|/step` cells with the largest `(exact − rounded)` in that sign; ties go in line order, then the rule's order of the levies (so reordering tied lines moves a step). A cell whose exact amount is a step multiple, zero included, has no error and never receives a step. `unnecessary` checks the sum only, at every level: at `rate` and `document` it doesn't throw for cells that merely share an exact sum.

- The cells sum to `T`, and each is less than one step from its exact value.
- Negating every amount and quantity of a document negates every amount of the result, so a full credit note cancels its invoice line by line.
- There are always enough candidates: each cell's error is at most half a step and `T` is less than a step from the exact sum (with either kind of price), so `D` never exceeds the number of cells with an error in its direction.

A script over 200,000 random cases (scales 0, 2 and 4, increments 1, 5 and 25, the five modes that round) had no failure. Refused: `allocate()`, which splits one total by non-negative weights and cannot take a mix of positive and negative exact amounts; and "floor, then hand units to the largest remainders", which does not mirror on ties.

### Tax-inclusive prices

The line amount is the gross, and the rule has one amount name. An amount in another currency is converted and rounded first, as in step 1 above, and that is the gross. Every levy is linear in the net, compounded ones included: in rule order each is `a × net + b`, with `a` (from the `percent`s of its rate) and `b` (from its `perUnit`s and the line's quantities) taken through its `base`. So the exact net is `(gross − Σ b) / (1 + Σ a)` (a `RangeError` if the divisor is zero or less). Every levy's `base` must include the amount; here it stands for the net. A `base` without it, like a second amount name, is a `RangeError` from `levyRule`; the divisor depends on the levies a line names, so `assess` throws that one, naming the line, for every line before anything is rounded. All cells come from the exact net, and a later levy's `exact` from the exact earlier ones (the rounded ones are only in its `base`). Lines with the same set of levies, in whatever order they name them, form a group (of one line at level `line`; at `rate` and `document`, all such lines, so the two levels give the same result). The set is that of the levies' places in the rule, not of joined ids, which an id holding the separator could confuse. For each group, the group's net is the exact nets' sum rounded once with the rule's mode (`unnecessary` applies to it), its tax is gross minus net, and the spread divides that tax over the group's cells, `T` being that tax: not the exact tax rounded with the mode, which differs under `expand`, `trunc` and a tie. A line that names no levy has its amount as net and gross, with nothing to round. `netResidual` is the line's exact net less its net.

With a `perUnit` rate the net needn't have the sign of the price: free goods that bear a duty have a price of 0.00 and a net below zero, which is what the seller bears. No sign of `gross − Σ b` is refused.

Each line's net is its gross less its cells and each levy's total is the sum of its cells, so lines and totals both reconcile. In a group with several levies only the net and the tax as a whole are rounded once; one levy's total may be more than a step from exact. With one `percent` levy on one line this is exactly `extractTax`. With several levies a line's net can be more than a step from exact; the levies can't.

Refused with inclusive prices: `when`, `min`, `max`, `greatest`, `least` and a levy's own `rounding`. They make the net a case distinction or ambiguous. Refused too: solving for the net iteratively.

### Cash rounding

`payable` is the gross rounded once more, to `payable`'s step with its mode, and `adjustment` is `payable − gross`. Its `scale` defaults to the currency's exponent, **not** the rule's scale: `cashRule`'s `increment` counts minor units, and under a rule of scale 4 an increment of 5 would otherwise mean 0.0005. `increment` defaults to 1 and `mode` to `halfExpand`; all six modes are allowed, and `unnecessary` throws `RoundingError` when the gross isn't a multiple of the step. `payable` and `adjustment` have the larger of the two scales, the rule's and `payable`'s; without `payable` in the rule, the rule's. The step need not be a multiple of the rule's.

### Conditions, bounds and rates per unit

- A **condition** sums what its `of` names over its scope, and compares the sum with the threshold. The scope of `line` is the line; of `consignment`, every line with the same `consignment`, those that don't name the levy included; of `document`, every line. Each amount is taken **as given** and converted exactly, straight from its own currency into the threshold's, and not at all if it is already in it; each earlier levy is taken as **rounded**, the figure billed, and converted the same way. So USD 163.04 at 0.92 is 149.9968 and not `atLeast` EUR 150, although step 1 bills it as 150.00. The magnitude of the sum is compared, so a credit note passes the same tests: `atLeast` is `≥`, `over` `>`, `upTo` `≤` and `below` `<`. All conditions must hold. When one fails, the cell has its `base`, a zero exact value and amount, and `decided.when` only: a `min` is not applied to it, `totals.base` leaves it out and it takes no part in a group's rounding or spread. Refused: comparing the converted, rounded amounts, which would take USD 150 against a USD 150 threshold to EUR and back.
- A line that names a levy with a condition or bound per consignment must have a `consignment` (`RangeError`). Taking it alone, or with the other untagged lines, would settle a de minimis question silently.
- **`min` and `max`** apply to the exact amount, before rounding: a non-zero `x` becomes `sign(x) × clamp(|x|)`; zero stays zero. `exact` is the value after the bound. A bound is a multiple of the levy's step, so no rounding can then cross it: one in another currency is converted and rounded once to the levy's step with the levy's mode, for each levy a line names, whether or not a cell comes to be compared with it (so `unnecessary` can throw, and a `min` above its `max` is found). For a consignment or document bound, the group is the levy's cells in that consignment or in the document whose conditions hold: their exact sum is clamped, shared pro rata of the exact amounts, and the group is rounded once and spread. The levy needs level `rate`, which here means once per consignment or document; any other level is a `RangeError` from `levyRule`. Cells of opposite signs in a group are a `RangeError` naming the levy; zero cells stay zero. `decided.bound` is then on every cell of the group that wasn't zero. Refused: rounding such a levy per line, which takes a minimum of 10.00 over three equal lines to 3 × 3.33 = 9.99.
- A levy rounded per **document** may have conditions and a bound per line. Its conditions, like its `base`, may name earlier levies of the other levels only.
- **`perUnit`** is its amount times the line's quantity in the same unit, exact; a missing unit is a `RangeError` (no unit conversion). An amount in another currency is converted exactly with the document's rate and not rounded. A credit note's quantities are negative (`{ kg: '-12.5' }`), like its amounts. On every line that names such a levy, whatever its conditions say, **each quantity its rate names and the sum of all the line's amounts** (after step 1) must not have opposite signs (`RangeError`): a quantity left positive on a credit would charge the duty again. Zero on either side passes, so free goods still bear a specific duty.
- **`greatest` and `least`** compare magnitudes, and a tie takes the first. Candidates of opposite signs are a `RangeError` naming the line and the levy, in a branch that isn't picked too; zero goes with either sign, so `least` with a zero candidate is zero. Candidates are compared exact, before any bound or rounding.
- The rate is worked out before `min` and `max`, which apply to what it gives, whatever its kind; so do `when`, every level and a levy's own rounding.
- **Another currency**, of a line amount, threshold, bound or specific rate, needs the document's rate for that direction. A missing pair is a `RangeError` that names it, also when the amount to convert is zero; ducat does not invert or chain rates. A threshold, bound or specific rate needs its rate only if some line names the levy (and `assess` doesn't find a `min` above its `max` for a levy that none names). A condition whose `of` names a levy needs the rate from the rule's currency to the threshold's, if they differ, whether or not a line in its scope names that levy.

A discount on the whole document is the caller's: spread it over the line amounts with `allocate`, or give it a negative line of its own with its own levies, as EN 16931 gives a document allowance its own category.

## What it uses and what those parts lack

| Part                            | Used for                                                            | What it lacks                                         |
| ------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------- |
| `ExactMoney` (`/exact`)         | every exact amount; `roundWithResidual`                             | a JSON form, deliberately                             |
| `roundingPolicy` (`/policy`)    | not called; its limits on `scale` and `increment` apply             | a policy rounds `Money`, and the engine rounds ratios |
| `Rate` (`/convert`)             | its `from`, `to` and `ratio`; the class isn't loaded                | nothing                                               |
| `Fixed` (`/fixed`)              | accepted for quantities                                             | nothing                                               |
| `cashRule` (`/cash`)            | not called; the caller fills `payable` from it                      | it can't know whether a sale is paid in cash          |
| `addTax`, `extractTax` (`/tax`) | not called; one `percent` levy at level `line` must agree with them | one rate, one amount, no residual                     |
| `allocate` (`/allocate`)        | the caller's document discounts                                     | mixed signs, see above                                |

`payable` takes `cashRule`'s step, `{ increment: rule.increment, mode: rule.rounding ?? 'halfExpand' }`, as `cashPolicy` does; the engine accepts both tie rules in the table (`halfExpand`, and `halfTrunc` for RSD). It doesn't look the rule up: only the caller knows that the sale is paid in cash, in which country, and whether an unverified rule will do.

## Turning a result into a ledger transaction

The ledger is designed in [its own document](ledger-design.md) (ducat-523.1), of which transactions and the journal are built; this design fixes only what the result holds: `payable − net − Σ totals − adjustment = 0`, all exact `Money`. For a sale that is one entry each for the customer (`payable`), revenue (`−net`), tax payable per levy (`−amount`) and the rounding account (`−adjustment`), summing to zero, leaving out zero amounts. An import maps the same figures differently, for example only the levies are owed to customs. `residual` values are not money and are never legs; a ledger may note them beside the legs ([the ledger design](ledger-design.md#rounding-residuals-bead-6)), and a billed tax is owed as billed.

A CHF 9.95 sale at 8.1%, paid in cash:

```ts
import { money } from '@ducatjs/money';
import { cashRule } from '@ducatjs/money/cash';
import { exact } from '@ducatjs/money/exact';
import { roundingPolicy } from '@ducatjs/money/policy';

const net = money('9.95', 'CHF');
const tax = exact(net).percentage('8.1').roundWithResidual();
tax.value; // → 0.81 CHF
tax.residual; // → -81/20000 CHF (exact − rounded)
const gross = net.add(tax.value); // → 10.76 CHF
const cash = cashRule('CHF')!;
cash.increment; // → 5
const step = roundingPolicy({ increment: cash.increment, rounding: cash.rounding ?? 'halfExpand' });
const payable = exact(gross).round(step); // → 10.75 CHF
const adjustment = payable.subtract(gross); // → -0.01 CHF
payable.subtract(net).subtract(tax.value).subtract(adjustment); // → 0.00 CHF
```

## The beads: sketches, examples and coverage

The figures come from today's ducat, assembling by hand what the engine would do.

### ducat-eg3.2: components, inclusive and exclusive (#149)

A 5% levy, then 10% on the price and the first:

```ts
import { money } from '@ducatjs/money';
import { addTax } from '@ducatjs/money/tax';

const first = addTax(money('19.99', 'EUR'), '5');
first.tax; // → 1.00 EUR
const second = addTax(first.gross, '10');
second.tax; // → 2.10 EUR
second.gross; // → 23.09 EUR
addTax(money('-19.99', 'EUR'), '5').tax; // → -1.00 EUR (mirrors)

// 100 less a discount of 10, with 20% tax before or after it: net is 90 both ways.
const price = money('100', 'EUR');
const net = price.add(money('-10', 'EUR')); // → 90.00 EUR
addTax(net, '20').tax; // → 18.00 EUR (discount before tax: gross 108.00)
net.add(addTax(price, '20').tax); // → 110.00 EUR (after: tax 20.00 on the full price)
```

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const levies = [
  { id: 'a', rate: { percent: '5' } },
  { id: 'b', rate: { percent: '10' }, base: ['price', 'a'] },
];
const rounding = { level: 'line' };
const rule = levyRule({ currency: 'EUR', prices: 'exclusive', levies, rounding });
const line = { id: '1', amounts: { price: money('19.99', 'EUR') }, levies: ['a', 'b'] };
const sale = assess(rule, { lines: [line] });
sale.totals.map((total) => `${total.id} ${total.amount}`); // → ['a 1.00 EUR', 'b 2.10 EUR']
sale.gross; // → 23.09 EUR

const inclusive = levyRule({ currency: 'EUR', prices: 'inclusive', levies, rounding });
const back = assess(inclusive, { lines: [{ ...line, amounts: { price: sale.gross } }] });
back.net; // → 19.99 EUR
back.totals.map((total) => `${total.id} ${total.amount}`); // → ['a 1.00 EUR', 'b 2.10 EUR']
```

With a discount, the `base` states the order:

```ts
import { levyRule } from '@ducatjs/money/levies';

levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['price', 'discount'],
  levies: [{ id: 'vat', rate: { percent: '20' }, base: ['price', 'discount'] }], // ['price']: after
  rounding: { level: 'line' },
});
```

| Item                                               | Covered                                                                                                                                                                                                          |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| name, rate (decimal or ratio), basis               | `id`, `rate`, `base`                                                                                                                                                                                             |
| exclusive; inclusive with exact reverse            | yes. Exact values reverse exactly. Rounded: for one positive rate, a half mode and level `line`, adding then extracting returns the net; with several levies, or extracting first, the figures may not come back |
| several components, on net or compounded           | `base`                                                                                                                                                                                                           |
| discounts before or after tax, stated in the rule  | a `discount` amount, in `base` or not                                                                                                                                                                            |
| negative amounts mirror                            | the modes that would not are refused; the spread mirrors                                                                                                                                                         |
| property test: net + every tax = gross, every mode | all six; refusing the other four is a change to the bead                                                                                                                                                         |

### ducat-eg3.3: rounding points and reconciled totals (#150)

Three lines of 1.07 at 19%:

```ts
import { money } from '@ducatjs/money';
import { exact, sumExact } from '@ducatjs/money/exact';

const tax = exact(money('1.07', 'EUR')).percentage('19'); // → 2033/10000 EUR
tax.round(); // → 0.20 EUR (per line: 0.60 in all)
sumExact([tax, tax, tax]).round(); // → 0.61 EUR (per rate or document)
```

```ts
import { money } from '@ducatjs/money';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  levies: [{ id: 'vat', rate: { percent: '19' } }],
  rounding: { level: 'rate' },
});
const price = money('1.07', 'EUR');
const result = assess(rule, {
  lines: ['1', '2', '3'].map((id) => ({ id, amounts: { price }, levies: ['vat'] })),
});
result.lines.map((line) => line.levies[0]!.amount); // → [0.21 EUR, 0.20 EUR, 0.20 EUR]
result.lines.map((line) => line.levies[0]!.residual); // → [-67/10000 EUR, 33/10000 EUR, 33/10000 EUR]
result.totals[0]!.amount; // → 0.61 EUR
result.totals[0]!.residual; // → -1/10000 EUR
```

| Item                                        | Covered                                                      |
| ------------------------------------------- | ------------------------------------------------------------ |
| per line, per rate group, per document      | `rounding.level`, per levy if needed                         |
| scale, increment, mode                      | `rounding`                                                   |
| spread the difference by largest remainder  | the spread above                                             |
| residual of every rounding step             | cells, totals, `netResidual`, `conversions`, `adjustment`    |
| tests from tax authorities' worked examples | fixtures; **to check before building**: none has been opened |

### ducat-eg3.4: customs duties (#151)

USD goods 1,000, freight 120, insurance 8, at an illustrative customs rate of 0.92; 60 kg; duty "10%, but at least EUR 2 per kg"; then 20% import VAT on value and duty:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exact, sumExact } from '@ducatjs/money/exact';

const rate = exchangeRate('USD', 'EUR', '0.92', { asOf: '2026-12-01' });
const [goods, freight, insurance] = ['1000', '120', '8'].map((a) =>
  exact(money(a, 'USD')).convert(rate).round(),
);
const cif = sumExact([goods!, freight!, insurance!].map(exact)).round(); // → 1037.76 EUR
exact(cif).percentage('10'); // → 12972/125 EUR (103.776)
const duty = exact(money('2', 'EUR')).multiply('60').max(exact(cif).percentage('10')).round(); // → 120.00 EUR
const vat = exact(cif.add(duty)).percentage('20').round(); // → 231.55 EUR
cif.add(duty).add(vat); // → 1389.31 EUR
```

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { assess, levyRule } from '@ducatjs/money/levies';

const rule = levyRule({
  currency: 'EUR',
  prices: 'exclusive',
  amounts: ['goods', 'freight', 'insurance'],
  levies: [
    {
      id: 'duty',
      rate: { greatest: [{ percent: '10' }, { perUnit: { amount: '2', unit: 'kg' } }] },
      base: ['goods', 'freight', 'insurance'], // CIF; ['goods'] is FOB
    },
    { id: 'vat', rate: { percent: '20' }, base: ['goods', 'freight', 'insurance', 'duty'] },
  ],
  rounding: { level: 'line' },
});
const result = assess(rule, {
  lines: [
    {
      id: '1',
      amounts: {
        goods: money('1000', 'USD'),
        freight: money('120', 'USD'),
        insurance: money('8', 'USD'),
      },
      quantity: { kg: '60' },
      levies: ['duty', 'vat'],
    },
  ],
  rates: [exchangeRate('USD', 'EUR', '0.92', { asOf: '2026-12-01' })],
});
const [duty, vat] = result.lines[0]!.levies;
duty!.amount; // → 120.00 EUR
duty!.decided.picks; // → [1]
duty!.quantities; // → { kg: '60' }
vat!.amount; // → 231.55 EUR
result.gross; // → 1389.31 EUR
result.conversions.length; // → 3
```

| Item                                | Covered                                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| ad valorem                          | `percent`                                                                                    |
| specific, quantity as exact `Fixed` | `perUnit`, `quantity`                                                                        |
| compound and alternative            | `sum`, `greatest`, `least`                                                                   |
| FOB or CIF, parts from the caller   | `amounts` and `base`                                                                         |
| dated customs rate, kept            | `document.rates`, `conversions`; choosing the rate for a date is the caller's (a rate table) |
| import VAT on duty-inclusive value  | `base` naming `duty`                                                                         |

### ducat-eg3.5: thresholds, caps and conditions (#152)

A 4.7% duty only on consignments worth over EUR 150; and a 0.5% fee of at least EUR 5 and at most EUR 50 per document, on lines of 300 and 100:

```ts
import { money } from '@ducatjs/money';
import { exchangeRate } from '@ducatjs/money/convert';
import { exact, sumExact } from '@ducatjs/money/exact';

const usd = exchangeRate('USD', 'EUR', '0.92', { asOf: '2026-12-01' });
const value = exact(money('163.04', 'USD')).convert(usd);
value.lessThan(money('150', 'EUR')); // → true (149.9968)
value.round(); // → 150.00 EUR

const parcel = [money('80', 'EUR'), money('75', 'EUR')];
sumExact(parcel.map(exact)); // → 155 EUR (over 150, so the duty applies)
parcel.map((a) => exact(a).percentage('4.7').round()); // → [3.76 EUR, 3.53 EUR]

const fees = ['300', '100'].map((a) => exact(money(a, 'EUR')).percentage('0.5'));
const sum = sumExact(fees); // → 2 EUR
const bounded = sum.clamp(money('5', 'EUR'), money('50', 'EUR')); // → 5 EUR
fees.map((f) => bounded.multiply(f.ratioOf(sum))); // → [15/4 EUR, 5/4 EUR]
```

<!-- doctest: skip (not built) -->

```ts
const duty = {
  id: 'duty',
  rate: { percent: '4.7' },
  when: [
    { on: 'consignment', of: ['price'], is: 'over', amount: { amount: '150', currency: 'EUR' } },
  ],
};
const fee = {
  id: 'fee',
  rate: { percent: '0.5' },
  min: { amount: '5', per: 'document' },
  max: { amount: '50', per: 'document' },
  rounding: { level: 'rate' },
};
```

| Item                                                    | Covered                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------ |
| at or above, or below                                   | `atLeast`, `over`, `upTo`, `below`; a band is two conditions |
| caps and floors                                         | `min`, `max`                                                 |
| line, consignment or document; currency and stated rate | `on`, `amount.currency`, `document.rates`                    |
| the condition that decided                              | `decided`                                                    |

A partial refund must negate lines of the original result. Re-assessing the returned goods alone could fall under a threshold the sale was over.

### ducat-eg3.6: breakdown and posting (#153)

**Deferred**: saving a result as JSON and `formatAssessment`. What the rest of the bead asked for is already in the result:

| Item                                                          | Covered                                                                                     |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| per line and component: basis, rate, exact, rounded, residual | `LevyCell`; the basis of a `perUnit` rate is `quantities`                                   |
| totals per component and per rate                             | `totals`: one id is one rate, each total carries it; merging equal percents is the caller's |
| balanced ledger transaction on #79 and #88                    | **left out** until ducat-523.11; the result holds what it needs                             |

### ducat-eg3.7: EN 16931 (#159)

An entry of its own, `@ducatjs/money/levies/en16931`, so others don't pay for it:

<!-- doctest: skip (not built) -->

```ts
const rule = en16931Rule({ currency: 'EUR', categories: [{ category: 'S', percent: '19' }] });
// levy 'S-19', level 'rate', 2 decimals
validateEn16931({ lines, allowances, charges, vatBreakdown, totals });
// → [{ rule: 'BR-CO-15', at: 'totals', stated: '178.60', expected: '178.50' }]
```

```ts
import { money } from '@ducatjs/money';
import { addTax } from '@ducatjs/money/tax';

const invoice = addTax(money('150', 'EUR'), '19');
invoice.tax; // → 28.50 EUR
invoice.gross; // → 178.50 EUR (an invoice stating 178.60 fails BR-CO-15)
```

The design rests on CEN's validation artefact 1.3.17 (UBL, preprocessed), read from the npm package `@beleglint/rules@0.1.0`:

- BR-CO-10 to -14: totals are sums of the stated amounts at 2 decimals. BR-CO-15: gross is net plus VAT. BR-CO-16: payable is gross minus prepaid plus the payable rounding amount.
- BR-CO-17 and BR-S-09: a category's VAT is strictly within 1 currency unit of taxable × rate. BR-S-08 allows the same for the taxable amount.
- BR-DEC-*: 2 decimals.
- Document allowances and charges: BR-31 to -33 and BR-36 to -38 (amount, category, reason), BR-CO-21 and -22 (reason or code), BR-CO-11 and -12 (their totals), BR-S-06 and -07 (a standard rate above zero). The validator reports these. Left out: BR-CO-05 to -08, which the artefact tests as `true()`; BR-S-03 and -04, which need the seller's VAT identifiers; and the rules for line-level allowances and charges. Other categories' rules are to list in ducat-eg3.7.

Level `rate` with one levy per category and rate meets the amount rules for category S. The validator takes a stated invoice, not an `Assessment`, so prepaid amounts need nothing in the rule format. As on the invoice, `allowances` and `charges` are positive amounts beside `lines`, which alone make up BR-CO-10's total; for `assess` the caller gives each as a line of its own, an allowance negative.

Each failure is `{ rule, at, stated?, expected? }`: `at` is the input's part (`totals`, `allowances[1]`); the two amounts are absent for a rule about presence, and `expected` is the computed figure where a rule allows a tolerance. Every identifier that fails is listed, so a missing reason reports BR-33 and BR-CO-21.

| Item                                                          | Covered                                                                                                                                                |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| preset: line net 2 decimals, totals as sums, VAT per category | `en16931Rule`; the caller rounds line nets                                                                                                             |
| validator naming each failed rule                             | `validateEn16931`                                                                                                                                      |
| document allowances and charges                               | lines with a category; the validator's rules for them are above                                                                                        |
| tests from CEN/TC 434 Schematron test files                   | **to check before building**: the package holds the rules, not the test files; their home, `ConnectingEurope/eInvoicing-EN16931`, is out of reach here |
| VAT rates stay inputs                                         | yes                                                                                                                                                    |

If it did not fit (categories other than standard-rated have not been read), the likely change is one optional `group` on a levy, so several ids share a `rate` rounding.

### ducat-eg3.8: Japan and China (#169)

**Decided: documented, tested example rules, and no preset code** (Alex, 2026-12-26). `level` and `mode` say all of it, so a preset would add only ducat's claim about each country's law. The bead states the following; none of it has been checked against a publication. Japan: rounded once per rate per invoice, the direction left to the business. China: 2 decimals per line, with a tolerance between the line taxes and the computed total.

```ts
import { money } from '@ducatjs/money';
import { exact, sumExact } from '@ducatjs/money/exact';

const tax = exact(money('105', 'JPY')).percentage('10'); // → 21/2 JPY
tax.round('trunc'); // → 10 JPY (per line: 30 for three lines)
sumExact([tax, tax, tax]).round('trunc'); // → 31 JPY (once per invoice)

const line = exact(money('10.04', 'CNY')).percentage('13').round(); // → 1.31 CNY
line.multiply(3); // → 3.93 CNY
exact(money('30.12', 'CNY')).percentage('13').round(); // → 3.92 CNY (0.01 apart)
```

<!-- doctest: skip (not built) -->

```ts
const japan = levyRule({
  currency: 'JPY',
  prices: 'exclusive',
  levies: [
    { id: 'standard', rate: { percent: '10' } },
    { id: 'reduced', rate: { percent: '8' } },
  ],
  rounding: { level: 'rate', mode: 'trunc' }, // the business's choice
});
// China: rounding { level: 'line' }; the caller compares a total's residual with their tolerance
```

| Item                                                          | Covered                                                         |
| ------------------------------------------------------------- | --------------------------------------------------------------- |
| Japan: once per rate per invoice, direction chosen            | level `rate`, `mode`                                            |
| China: 2 decimals per line                                    | level `line`                                                    |
| China: tolerance                                              | the total's `exact` and `amount`; the tolerance is the caller's |
| worked examples from NTA and STA; checked against regulations | **to check before building**                                    |

## Prior art

Read from the npm packages named; nothing else is claimed about these products.

- **Stripe Tax** (`stripe@23.4.0`): a service holds the rates and applies those in effect at `tax_date`. Prices are `inclusive` or `exclusive`; the breakdown has amounts in minor units and percentage or flat rates, with no exact value or residual.
- **Avalara** (`avatax@26.12.1`): a client of a service; company settings include a rounding level, `Line` or `Document`, and forms a rounding type, `Nearest`, `Up` or `Down`.
- **TaxJar** (`taxjar@5.0.0`): a client of a service; the breakdown splits tax and rates by jurisdiction level, as JavaScript numbers.
- **`sales-tax@2.24.0`**: ships a table of rates as floating-point numbers. This design refuses that.

**To check before building**, none opened: EU member states' rounding practice (ducat-eg3.3), WCO valuation rules (ducat-eg3.4), Odoo's and ERPNext's tax engines (ducat-eg3.2; only API clients are on npm), Japan's and China's publications (ducat-eg3.8), the EN 16931 test files (ducat-eg3.7). The design relies on none of them.

## Proofs, tests, size and Rust

- **Lean**, on integers over a common denominator: the spread sums to `T`, stays within one step, has enough candidates and mirrors; for each level, `net + Σ = gross`.
- **Property tests**: the identities for any valid rule and mode; mirroring of a whole `assess`; residuals adding up; bounds holding after rounding; agreement of one `percent` levy with `addTax` and `extractTax`; step multiples.
- **Fixtures**: the examples above, then authorities' worked examples and the CEN files once checked. CEN's artefacts are under the EUPL 1.2 (see the last section).
- **Size**, gzipped over the core today: tax 0.31 kB, fixed 1.28, allocate 1.54, exact 1.63, pricing 2.89, excel 7.11, finance 7.93. Budget: `/levies` at most 11 kB for the whole entry (a ceiling, not a target), `/levies/en16931` 2.5 kB more. The 6 kB first written here was an estimate made before anything was built, and ducat-eg3.2 alone took 4.35; the 8 kB that followed was set before conditions, bounds and foreign amounts were built, and with every rate kind the entry is 9.73 kB: correctness and clear errors aren't traded for bytes, only programs that import `/levies` pay them and the core doesn't grow. Each bead gives a breakdown of what it adds.
- **Rust**: after ducat-eg3.2 to .5, once the format and figures have settled, with shared vectors in `spec/vectors`. The rule is JSON so both ports read the same files. EN 16931 follows on demand.

## Build order and changes to the beads

eg3.2, eg3.3, eg3.5, eg3.4, eg3.7, eg3.8; eg3.6 is deferred. Duties need conditions and bounds, so .5 comes before .4.

- **eg3.2**: "every rounding mode" becomes the six mirrored modes. Lines name their levies. A discount is a line amount, and each levy's `base` states the order of discount and tax.
- **eg3.6** (deferred): totals are per levy id (merging equal percents is the caller's), and the ledger posting is ducat-523.11.
- **eg3.7**: a separate entry.
- **eg3.8**: example rules instead of presets; the China tolerance stays with the caller.

## Decided

- **The name is `@ducatjs/money/levies`** (Alex, 2026-12-26): it covers taxes, duties and fees set by law, and `charges` already means something else twice.
- **Japan's and China's rounding are documented, tested examples, with no presets** (Alex, 2026-12-26). `level` and `mode` say all of it, and a preset would promise to follow a law we have not read.
- **An EN 16931 preset and validator, in an entry of their own, without tax rates** (Alex, 2026-12-26): it is a standard whose calculation rules CI can check against CEN's artefact.
- **CI will fetch CEN's test files at a pinned version, and the package will hold no copy** (Alex, 2026-12-26): they are under the EUPL 1.2.
- **`ceil`, `floor`, `halfCeil` and `halfFloor` stay refused in this entry** (Alex, 2026-12-26). A credit note would not mirror its invoice; allowing them later is compatible, while the reverse would break callers.
