// `exchange()` and the rates a transaction keeps (@ducatjs/money/ledger). The shared vectors
// (spec/vectors/ledger) check the rules against a model in Python; these cases are those only
// JavaScript can make, the real Rate class on both sides, and properties.
import { readFileSync } from 'node:fs';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { cashPolicy } from '../src/cash.js';
import { convertDetailed, exchangeRate, impliedRate, rateFromJSON } from '../src/convert.js';
import {
  checkCommit,
  credit,
  debit,
  exchange,
  journal,
  LedgerConflictError,
  reversal,
  settle,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  type ExchangeFields,
  type Transaction,
} from '../src/entries/ledger.js';
import { roundingPolicy } from '../src/entries/policy.js';
import { exact, ExactMoney } from '../src/exact.js';
import { money } from '../src/plugins/all.js';
import type { Rate, RateJSON } from '../src/rate.js';
import type { RoundingMode } from '../src/rounding.js';

const at = '2026-03-01T09:00:00.000Z';
const about = (id: string) => ({ id, effective: '2026-03-01', recorded: at });
const eur = (amount: string) => money(amount, 'EUR');
const EUR_USD = exchangeRate('EUR', 'USD', '1.083712'); // an illustration
const WALLET = {
  from: 'assets:wallet',
  to: 'assets:wallet',
  trading: 'equity:trading',
  account: 'income:rounding',
};
const buy = (id: string, more: Partial<ExchangeFields> = {}) =>
  exchange({ ...WALLET, amount: eur('100'), rate: EUR_USD, ...about(id), ...more });
const legs = (t: Transaction) => t.legs.map((leg) => `${leg.account} ${leg.amount}`);
const negated = (t: Transaction) => t.legs.map((leg) => `${leg.account} ${leg.amount.negate()}`);
const notes = (t: Transaction) => (t.residuals ?? []).map((note) => String(note.amount));
const thrown = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return (error as Error).constructor;
  }
  return undefined;
};
const rated = (rates: unknown, id = 'a') =>
  transaction([debit('assets', eur('1')), credit('income', eur('1'))], {
    ...about(id),
    rates: rates as RateJSON[],
  });

describe('exchange', () => {
  it('passes the amount through the trading account', () => {
    const t = buy('a');
    expect(legs(t)).toEqual([
      'assets:wallet -100.00 EUR',
      'equity:trading 100.00 EUR',
      'equity:trading -108.37 USD',
      'assets:wallet 108.37 USD',
    ]);
    expect(notes(t)).toEqual(['-3/2500 USD']);
    expect(t.residuals![0]).toMatchObject({ on: 'equity:trading', account: 'income:rounding' });
    expect(t.rates).toEqual([EUR_USD.toJSON()]);
  });

  const symmetric: [RoundingMode, RoundingMode][] = [
    ['halfEven', 'halfEven'],
    ['halfExpand', 'halfExpand'],
    ['halfTrunc', 'halfTrunc'],
    ['expand', 'expand'],
    ['trunc', 'trunc'],
    ['floor', 'ceil'],
    ['ceil', 'floor'],
    ['halfFloor', 'halfCeil'],
    ['halfCeil', 'halfFloor'],
  ];
  // 1.005 makes a tie of every odd number of euros
  it.each(symmetric)('of -a in %s is that of a in %s, negated', (mode, mirrored) => {
    const rate = exchangeRate('EUR', 'USD', '1.005');
    let differ = 0;
    for (let units = 1; units <= 400; units++) {
      const amount = money(units, 'EUR');
      const there = buy('a', { amount: amount.negate(), rate, rounding: mode });
      const here = buy('a', { amount, rate, rounding: mirrored });
      expect(legs(there)).toEqual(negated(here));
      expect(notes(there)).toEqual(here.residuals?.map((n) => String(n.amount.negate())) ?? []);
      // and in the same mode only when it treats both signs alike
      const same = buy('a', { amount, rate, rounding: mode });
      differ += legs(there).join() === negated(same).join() ? 0 : 1;
    }
    expect(differ > 0).toBe(mode !== mirrored);
  });

  it('rounds as convertDetailed does, with a policy too', () => {
    let noted = 0;
    let exactly = 0;
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 9n), max: 10n ** 9n }).filter((n) => n !== 0n),
        fc.integer({ min: 1, max: 10_000_000 }),
        fc.constantFrom('EUR', 'JPY', 'KWD'),
        fc.constantFrom('USD', 'JPY', 'KWD', 'CHF'),
        fc.constantFrom(
          'halfEven' as const,
          'floor' as const,
          roundingPolicy({ scale: 4, rounding: 'ceil' }),
          cashPolicy('CHF'),
        ),
        (units, micros, from, to, given) => {
          // a cash policy rounds its own currency alone
          const rounding = to === 'CHF' ? given : typeof given === 'function' ? 'trunc' : given;
          if (from === to) {
            return;
          }
          const amount = money(units, from);
          const rate = exchangeRate(from, to, `${micros}/1000000`);
          const made = buy('a', { amount, rate, rounding });
          const { value, residual } = convertDetailed(amount, rate, rounding);
          const target = made.legs.find((leg, i) => i === 3);
          expect(target?.amount.toString()).toBe(value.isZero() ? undefined : value.toString());
          expect(notes(made)).toEqual(residual.isZero() ? [] : [String(residual.negate())]);
          if (residual.isZero()) {
            exactly++;
          } else {
            noted++;
          }
        },
      ),
      { numRuns: 400 },
    );
    expect(noted > 100).toBe(true);
    expect(exactly + noted).toBeGreaterThan(250);
  });

  it('keeps posted + carried = exact through conversions, settlements and reversals', () => {
    const codes = ['EUR', 'JPY', 'KWD'] as const;
    const counted = { exchange: 0, settle: 0, reverse: 0 };
    const step = fc.record({
      pick: fc.nat(1_000_000),
      units: fc.integer({ min: -100_000, max: 100_000 }).filter((n) => n !== 0),
      micros: fc.integer({ min: 1, max: 5_000_000 }),
      pair: fc.constantFrom([0, 1], [1, 2], [2, 0], [0, 2], [1, 0]),
      mode: fc.constantFrom<RoundingMode>(...symmetric.map(([mode]) => mode)),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 16, maxLength: 40 }), (steps) => {
        const books = journal();
        // trading's exact position in each currency
        const truth = new Map<string, ExactMoney>(
          codes.map((code) => [code, exact(money('0', code))]),
        );
        const effects: Map<string, ExactMoney>[] = [];
        const reversed = new Set<number>();
        steps.forEach((one, index) => {
          const id = `t${index}`;
          const open = books
            .transactions()
            .map((t, i) => [t, i] as const)
            .filter(([t, i]) => t.follows === undefined && !reversed.has(i));
          const due = codes.filter(
            (code) => !books.carried(WALLET.trading, WALLET.account, code).round('trunc').isZero(),
          );
          const effect = new Map<string, ExactMoney>();
          if (due.length > 0 && one.pick % 2 === 0) {
            const made = settle({
              on: WALLET.trading,
              account: WALLET.account,
              carried: books.carried(WALLET.trading, WALLET.account, due[one.pick % due.length]!),
              ...about(id),
            })!;
            books.post(made.transaction, made.expect);
            counted.settle++;
          } else if (open.length > 0 && one.pick % 3 === 1) {
            const [target, i] = open[one.pick % open.length]!;
            books.post(reversal(target, about(id)));
            reversed.add(i);
            for (const [code, value] of effects[i]!) {
              effect.set(code, value.negate());
            }
            counted.reverse++;
          } else {
            const [from, to] = [codes[one.pair[0]!]!, codes[one.pair[1]!]!];
            const amount = money(BigInt(one.units), from);
            const rate = exchangeRate(from, to, `${one.micros}/1000000`);
            const made = exchange({
              ...WALLET,
              amount,
              rate,
              rounding: one.mode,
              ...about(id),
            });
            books.post(made);
            effect.set(from, exact(amount));
            effect.set(to, exact(amount).convert(rate).negate());
            counted.exchange++;
          }
          effects.push(effect);
          for (const [code, value] of effect) {
            truth.set(code, truth.get(code)!.add(value));
          }
        });
        for (const code of codes) {
          let posted: ExactMoney = exact(money('0', code));
          for (const t of books.transactions()) {
            for (const leg of t.legs) {
              if (leg.account === WALLET.trading && leg.amount.currency === code) {
                posted = posted.add(exact(leg.amount));
              }
            }
          }
          const carried = books.carried(WALLET.trading, WALLET.account, code);
          expect(String(posted.add(carried))).toBe(String(truth.get(code)));
        }
        for (const { debit: dr, credit: cr } of books.trialBalance().totals) {
          expect(dr.equals(cr)).toBe(true);
        }
        // replayed, from memory and from JSON
        const again = journal({
          history: books
            .transactions()
            .map((t) => transactionFromJSON(JSON.stringify(transactionToJSON(t)))),
        });
        expect(again.transactions()).toEqual(books.transactions());
        for (const t of books.transactions()) {
          expect(books.post(t).duplicate).toBe(true);
        }
      }),
      { numRuns: 100 },
    );
    for (const [what, count] of Object.entries(counted)) {
      expect({ what, enough: count > 50 }).toEqual({ what, enough: true });
    }
  });

  it('gives the legs of a stated amount with impliedRate', () => {
    for (const sign of ['', '-']) {
      const given = eur(`${sign}100`);
      const received = money(`${sign}107.99`, 'USD');
      const t = buy('a', { amount: given, rate: impliedRate(given, received) });
      expect(legs(t)[3]).toBe(`assets:wallet ${received}`);
      expect(t.residuals).toBeUndefined();
    }
  });

  it('takes a rate by its toJSON(), once', () => {
    let reads = 0;
    let calls = 0;
    const rate = {
      get toJSON() {
        reads++;
        return () => {
          calls++;
          return { from: 'EUR', to: 'USD', rate: String(calls + 1) };
        };
      },
    } as unknown as Rate;
    const t = buy('a', { rate });
    expect([reads, calls]).toEqual([1, 1]);
    expect(legs(t)[3]).toBe('assets:wallet 200.00 USD');
    expect(t.rates![0]!.rate).toBe('2');
  });

  it('reads each field once', () => {
    const reads: Record<string, number> = {};
    const source = { ...WALLET, amount: eur('1'), rate: EUR_USD, rounding: 'floor', ...about('a') };
    const counting = Object.fromEntries(Object.keys(source).map((name) => [name, 0]));
    const fields = {};
    for (const name of Object.keys(source)) {
      Object.defineProperty(fields, name, {
        enumerable: true,
        get: () => {
          reads[name] = (reads[name] ?? 0) + 1;
          return source[name as keyof typeof source];
        },
      });
    }
    exchange(fields as ExchangeFields);
    // fields() looks at a field only when it doesn't know it
    expect(reads).toEqual(Object.fromEntries(Object.keys(counting).map((name) => [name, 1])));
  });

  it.each<[string, unknown]>([
    ['a RateJSON', EUR_USD.toJSON()],
    ['a string', '1.1'],
    ['nothing', undefined],
    ['null', null],
    ['an object whose toJSON() gives a Money', { toJSON: () => eur('1').toJSON() }],
    ['a Money', eur('1')],
    ['a toJSON that is no function', { toJSON: EUR_USD.toJSON() }],
  ])('refuses %s as its rate (TypeError)', (_, rate) => {
    expect(thrown(() => buy('a', { rate: rate as Rate }))).toBe(TypeError);
  });

  it('says what is wrong with a rate that is none, and with a zero amount', () => {
    expect(() => buy('a', { rate: EUR_USD.toJSON() as never })).toThrow('rate must be a Rate');
    expect(() => buy('a', { amount: eur('0') })).toThrow('The amount is zero');
  });

  // a policy with a scale of its own never looks the currency up
  it('refuses an unknown target currency under a policy too', () => {
    const rate = exchangeRate('EUR', 'ZZZ', '2');
    const rounding = roundingPolicy({ scale: 2 });
    expect(() => buy('a', { rate, rounding })).toThrow(/Unknown currency/);
  });

  it.each(['scale', 'strictValidity', 'follows', 'residuals', 'rates', 'to2'])(
    'refuses the field %s (TypeError)',
    (name) => {
      expect(thrown(() => buy('a', { [name]: 1 } as never))).toBe(TypeError);
    },
  );

  it.each([null, 1, {}])('refuses the rounding %j (TypeError)', (rounding) => {
    expect(thrown(() => buy('a', { rounding: rounding as never }))).toBe(TypeError);
  });

  it('refuses a policy that roundingPolicy did not make, and an inexact unnecessary', () => {
    expect(thrown(() => buy('a', { rounding: (() => 1) as never }))).toBe(TypeError);
    expect(() => buy('a', { rounding: 'unnecessary' })).toThrow(RangeError);
  });

  it('returns a transaction frozen at every depth', () => {
    const rate = exchangeRate('EUR', 'USD', '108.3712', {
      quote: { rate: '10837.12', per: 100 },
    } as never);
    const composite = rate.andThen(exchangeRate('USD', 'JPY', '150'));
    const walk = (value: unknown): void => {
      if (typeof value === 'object' && value !== null) {
        expect(Object.isFrozen(value)).toBe(true);
        Object.values(value).forEach(walk);
      }
    };
    const t = buy('a', { rate: composite });
    walk(t.rates);
    walk(t.legs);
    walk(t.residuals);
    expect(t.rates![0]!.derivedFrom![0]!.quote).toEqual({ rate: '10837.12', per: 100 });
  });
});

// rates as the library builds them
const published = fc
  .tuple(fc.integer({ min: 1, max: 10_000_000 }), fc.integer({ min: 0, max: 6 }))
  .map(([units, places]) => (units / 10 ** places).toFixed(places));
const info = fc.record(
  {
    source: fc.string(),
    asOf: fc.constantFrom('2026-03-01', '2026-03-01T10:00+02:00'),
    availableAt: fc.constantFrom('2026-03-01', new Date(0)),
    validUntil: fc.constantFrom('2026-03-02', '2026-03-02T00:00Z'),
    type: fc.constantFrom('mid', 'bid', 'ask', 'other'),
  },
  { requiredKeys: [] },
);
const leaf = (from: string, to: string): fc.Arbitrary<Rate> =>
  fc
    .tuple(published, info, fc.constantFrom(1, 100, undefined), fc.boolean())
    .map(([text, more, per, plain]) => {
      if (plain || per === undefined) {
        return exchangeRate(from, to, text, more as never);
      }
      const quoted = exchangeRate(from, to, text);
      return exchangeRate(from, to, `${quoted.ratio.num}/${quoted.ratio.den * BigInt(per)}`, {
        ...(more as object),
        quote: per === 1 ? { rate: text } : { rate: text, per },
      });
    });
const built: fc.Arbitrary<Rate> = fc
  .tuple(
    leaf('EUR', 'USD'),
    leaf('JPY', 'USD'),
    fc.constantFrom('none', 'inverse', 'twice', 'margin', 'round', 'margins'),
  )
  .map(([first, second, what]) => {
    const composite = first.andThen(second.inverse());
    switch (what) {
      case 'inverse':
        return first.inverse();
      case 'twice':
        return composite.andThen(composite.inverse());
      case 'margin':
        return composite.withMargin('-0.0125');
      case 'round':
        return composite.withMargin('0.01').inverse().round(30);
      case 'margins':
        return Array.from({ length: 40 }).reduce<Rate>((rate) => rate.withMargin('0.0125'), first);
      default:
        return composite;
    }
  });

describe('the rates a transaction keeps', () => {
  it('are all a Rate writes, read back alike', () => {
    let trails = 0;
    let quotes = 0;
    fc.assert(
      fc.property(built, (rate) => {
        // a margin chain can round to zero places
        const written = rate.toJSON();
        const t = rated([written]);
        expect(t.rates).toEqual([written]);
        const back = transactionFromJSON(JSON.stringify(transactionToJSON(t))).rates![0]!;
        expect(rateFromJSON(back).toJSON()).toEqual(written);
        trails += written.derivedFrom === undefined ? 0 : 1;
        quotes += JSON.stringify(written).includes('"quote"') ? 1 : 0;
      }),
      { numRuns: 300 },
    );
    expect(trails).toBeGreaterThan(50);
    expect(quotes).toBeGreaterThan(50);
  });

  // JSON near a rate's form, most of it wrong somewhere
  const often = <T>(good: fc.Arbitrary<T>, bad: fc.Arbitrary<T>) =>
    fc.oneof({ weight: 12, arbitrary: good }, { weight: 1, arbitrary: bad });
  const text = often(
    fc.constantFrom('2', '1.50', '01.5', '2/4', '1/3', '1e2', '1.5/0.5'),
    fc.constantFrom('1/2/2', '0', '-1', ' 2', '2.', 'x'),
  );
  const time = often(
    fc.constantFrom('2026-03-01', '2026-03-01T09:00:00.000Z', '0000-01-01'),
    fc.constantFrom('2026-02-30', '2026-03-01T09:00Z', '+010000-01-01'),
  );
  const quoted = fc.record(
    { rate: text, per: fc.constantFrom(1, 2, 100, 0), inverted: fc.boolean() },
    { requiredKeys: ['rate'] },
  );
  const near: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
    rate: fc
      .record(
        {
          from: often(fc.constantFrom('EUR', 'x'), fc.constant('')),
          to: fc.constantFrom('USD', 'EUR'),
          rate: text,
          source: fc.constantFrom('s', ''),
          asOf: time,
          validUntil: time,
          type: fc.constantFrom('mid'),
          quote: fc.oneof(
            { weight: 6, arbitrary: fc.constant(undefined) },
            { weight: 1, arbitrary: quoted },
          ),
          // a quote that says the rate itself
          plain: fc.boolean(),
          derivedFrom: fc.array(tie('rate'), { maxLength: 2, depthIdentifier: 'trail' }),
        },
        { requiredKeys: ['from', 'to', 'rate', 'quote', 'plain'] },
      )
      .map(({ plain, ...rate }) => (plain ? { ...rate, quote: { rate: rate.rate } } : rate)),
  })).rate;

  it('are read by rateFromJSON whenever they are accepted', () => {
    let accepted = 0;
    let refused = 0;
    const same = (kept: RateJSON, read: Rate): void => {
      expect(read.ratio).toEqual(exchangeRate('a', 'b', kept.rate).ratio);
      const written = read.toJSON();
      for (const name of ['from', 'to', 'source', 'asOf', 'validUntil', 'type'] as const) {
        expect(written[name]).toBe(kept[name]);
      }
      expect(written.derivedFrom?.length ?? 0).toBe(kept.derivedFrom?.length ?? 0);
      kept.derivedFrom?.forEach((input, i) => same(input, read.derivedFrom![i]!));
    };
    fc.assert(
      fc.property(near, (json) => {
        let t: Transaction;
        try {
          t = rated([json]);
        } catch (error) {
          expect(error).toBeInstanceOf(RangeError);
          refused++;
          return;
        }
        accepted++;
        same(t.rates![0]!, rateFromJSON(t.rates![0]!));
      }),
      { numRuns: 3000 },
    );
    expect(accepted).toBeGreaterThan(150);
    expect(refused).toBeGreaterThan(1000);
  });

  it('are copied: changing what was passed changes nothing', () => {
    const input = { from: 'EUR', to: 'USD', rate: '2', quote: { rate: '2' } };
    const list = [{ ...input, derivedFrom: [input] }];
    const t = rated(list);
    input.rate = '3';
    input.quote.rate = '3';
    list.push(list[0]!);
    expect(t.rates).toHaveLength(1);
    expect(t.rates![0]!.derivedFrom![0]).toEqual({
      from: 'EUR',
      to: 'USD',
      rate: '2',
      quote: { rate: '2' },
    });
    expect(Object.isFrozen(t.rates)).toBe(true);
    expect(Object.isFrozen(t.rates![0]!.derivedFrom![0]!.quote)).toBe(true);
    expect(Object.isFrozen(t.rates![0]!.derivedFrom)).toBe(true);
    // the JSON form is the reader's own
    const json = transactionToJSON(t);
    expect(Object.isFrozen(json.rates![0]!.derivedFrom![0])).toBe(false);
  });

  it('are read once at every depth', () => {
    let reads = 0;
    const once = <T>(value: T) => ({
      get rate() {
        reads++;
        return value;
      },
    });
    const quote = Object.assign(once('2'), { per: undefined });
    const inner = Object.defineProperties(
      { from: 'EUR', to: 'USD', quote },
      { rate: { enumerable: true, get: () => (reads++, '2') } },
    );
    rated([{ from: 'EUR', to: 'USD', rate: '2', derivedFrom: [inner] }]);
    expect(reads).toBe(2);
  });

  it('are all kept, in order, and each is part of the content', () => {
    const gbp = exchangeRate('GBP', 'USD', '1.3').toJSON();
    const both = [EUR_USD.toJSON(), gbp];
    const t = rated(both);
    expect(t.rates).toEqual(both);
    expect(transactionToJSON(t).rates).toEqual(both);
    expect(transactionFromJSON(JSON.stringify(transactionToJSON(t))).rates).toEqual(both);
    // another second rate, and another order, are other content under one id
    const books = journal();
    books.post(t);
    for (const rates of [[both[0], { ...gbp, rate: '1.4' }], [gbp, both[0]], [both[0]]]) {
      expect(thrown(() => books.post(rated(rates)))).toBe(LedgerConflictError);
    }
    expect(books.post(rated(both)).duplicate).toBe(true);
  });

  it('are refused as a Rate object, and beside a reversal', () => {
    expect(thrown(() => rated([EUR_USD]))).toBe(TypeError);
    const t = buy('a');
    expect(reversal(t, about('b')).rates).toBeUndefined();
    expect(thrown(() => reversal(t, { ...about('b'), rates: [] } as never))).toBe(TypeError);
    const fields = { carried: exact(eur('1')), on: 'equity:trading', account: 'income' };
    expect(thrown(() => settle({ ...fields, ...about('s'), rates: [] } as never))).toBe(TypeError);
  });

  it('stop at 100 levels, a list that holds itself among them', () => {
    const chain = (levels: number) =>
      Array.from({ length: levels }).reduce<Rate>((rate) => rate.withMargin('0'), EUR_USD);
    expect(rated([chain(100).toJSON()]).rates).toHaveLength(1);
    expect(() => rated([chain(101).toJSON()])).toThrow(RangeError);
    const self = { from: 'EUR', to: 'USD', rate: '2', derivedFrom: [] as unknown[] };
    self.derivedFrom.push(self, self);
    expect(() => rated([self])).toThrow(/More than 100 levels/);
  });

  // one of the exceptions to "what a Rate writes is accepted"
  it('are refused for years past 9999', () => {
    const late = exchangeRate('EUR', 'USD', '2', { asOf: new Date(Date.UTC(10_000, 0, 1)) });
    expect(() => buy('a', { rate: late })).toThrow(RangeError);
  });

  const usd = { from: 'EUR', to: 'USD', rate: '2', source: 'a' };
  it('are content as text, whatever the order of their fields', () => {
    const books = journal();
    books.post(rated([usd]));
    const turned = Object.fromEntries(Object.entries(usd).reverse());
    expect(books.post(rated([turned])).duplicate).toBe(true);
    for (const other of [
      { ...usd, rate: '2.0' },
      { ...usd, source: 'b' },
    ]) {
      expect(() => books.post(rated([other]))).toThrow(expect.objectContaining({ reason: 'key' }));
    }
  });

  // each place a store puts a transaction, the only one here with rates
  const plain = (id: string, more: object = {}) =>
    transaction([debit('assets', eur('1')), credit('income', eur('1'))], { ...about(id), ...more });
  const follows = { follows: { kind: 'reverses', id: 'a' } };
  const rates = { rates: [usd] };

  it.each<[string, Transaction, Parameters<typeof checkCommit>[1]]>([
    ['the transaction', plain('b', rates), {}],
    ['byKey', plain('b', { key: 'k' }), { byKey: plain('a', { key: 'k', ...rates }) }],
    ['byId', plain('b'), { byId: plain('b', { key: 'other', ...rates }) }],
    ['target', plain('b', follows), { target: plain('a', rates) }],
  ])('need the feature when %s has them', (_, entry, found) => {
    // a reversal has no rates, so no targetFollowedBy does
    const given = { ...found, lastRecorded: at, supports: ['residuals' as const] };
    expect(() => checkCommit(entry, given)).toThrow(/does not support 'rates'/);
  });

  it('need both features when something was left out', () => {
    const made = buy('a');
    expect(() => checkCommit(made, { supports: ['rates'] })).toThrow(/support 'residuals'/);
    expect(() => checkCommit(made, { supports: ['residuals'] })).toThrow(/support 'rates'/);
    expect(checkCommit(made, { supports: ['residuals', 'rates'] })).toBe('write');
  });

  it('are read back from the version 1 form', () => {
    const stored = readFileSync(new URL('ledger-v1-rates.json', import.meta.url), 'utf8');
    const t = transactionFromJSON(stored);
    expect(transactionToJSON(t)).toEqual(JSON.parse(stored));
    expect(t.rates![0]!.derivedFrom).toHaveLength(2);
    expect(rateFromJSON(t.rates![0]!).toJSON()).toEqual(t.rates![0]);
    // rateFromJSON and the ledger agree on the legs: exchanging again gives them
    const again = exchange({
      ...WALLET,
      from: 'assets:bank:eur',
      to: 'assets:bank:jpy',
      amount: eur('10.01'),
      rate: rateFromJSON(t.rates![0]!),
      ...about('fx-1'),
    });
    expect(transactionToJSON(again)).toEqual(JSON.parse(stored));
  });
});
