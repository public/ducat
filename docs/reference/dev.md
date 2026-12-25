# `@ducatjs/money/dev`

For development: a call to a method whose module isn't imported says which import is missing. TypeScript already reports that at compile time; plain JavaScript only says `m.addTax is not a function`. **Installs:** no method, registers no currency, and exports nothing.

Related: [About modules](../explanation/modules.md)

```ts
// once, at the start of the program or in the test setup
import '@ducatjs/money/dev';
import { money } from '@ducatjs/money';

money('10', 'EUR').with((price) => price.add(price)); // → 20.00 EUR
```

With it, this plain JavaScript

```js
import '@ducatjs/money/dev';
import { money } from '@ducatjs/money';

money('10', 'EUR').addTax(20); // without import '@ducatjs/money/tax'
```

throws `TypeError: addTax comes from @ducatjs/money/tax: import '@ducatjs/money/tax'`.

- **Order doesn't matter.** A module imported before or after `/dev` installs its real methods, and `extendMoney` still refuses a name another owner has taken.
- **Covers Money's methods only**, the core ones included: in a program that imports only [`@ducatjs/money/fn`](fn.md), `m.add` says to import `@ducatjs/money`, or to use `add()`. `Fixed#toMoney` (from `/fixed/money`) still fails with the plain error. Methods that your own plugins add have no message either.
- **Adds no types**, so TypeScript reports a missing import as before.

## What it changes

The messages come from stubs on an object between `Money.prototype` and `Object.prototype`, one per method. So, with `/dev` loaded and a module not imported:

- **Feature detection sees the method:** `'addTax' in m` is `true` and `typeof m.addTax` is `'function'`. Code, or a plugin, that tests for a method before using or adding it behaves differently from production.
- `Object.keys`, `for...in`, `JSON.stringify`, `console.log`, `instanceof`, equality in tests and `Object.hasOwn(Money.prototype, 'addTax')` are unchanged.

## What it costs

**Don't load it in production, or while benchmarking.** It changes the prototype chain of every Money, which makes JavaScript engines slower at creating and using them, whether or not a stub is ever called. Measured on Node 26 (one machine; compare the pairs, not the figures):

| operation               | without | with `/dev` |
| ----------------------- | ------: | ----------: |
| `fromMinor(i, 'EUR')`   |    8 ns |       32 ns |
| `a.add(a)`              |   10 ns |       35 ns |
| `money('12.34', 'EUR')` |   46 ns |    65–80 ns |

The entry itself is 0.58 kB gzipped over the core. No other entry changes.
