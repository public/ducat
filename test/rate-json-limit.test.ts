// A rate whose decimals end after more than 1,000 places, the most ratio() reads, is written as
// "num/den", so that what toJSON() writes is read back (ducat-92d).
import { describe, expect, it } from 'vitest';

import { exchangeRate, rateFromJSON } from '../src/convert.js';
import { ratio } from '../src/decimal.js';
import { credit, debit, exchange, transaction } from '../src/entries/ledger.js';
import { money } from '../src/plugins/all.js';
import type { Rate, RateJSON } from '../src/rate.js';

const rate = (text: string) => exchangeRate('EUR', 'USD', text);

/** The rate and every input, through JSON text and back. */
function readBack(written: Rate): Rate {
  const json = written.toJSON();
  const back = rateFromJSON(JSON.parse(JSON.stringify(json)) as RateJSON);
  expect(back.toJSON()).toEqual(json);
  expect(back.ratio).toEqual(written.ratio);
  return back;
}

describe('a rate at the 1,000-place limit', () => {
  // each denominator needs exactly `places` decimals
  const bases: [string, (places: number) => bigint][] = [
    ['2', (places) => 2n ** BigInt(places)],
    ['5', (places) => 5n ** BigInt(places)],
    ['10', (places) => 10n ** BigInt(places)],
  ];

  it.each(bases)(
    'is a decimal at 1,000 places and a fraction at 1,001 (powers of %s)',
    (_, den) => {
      const at = rate(`3/${den(1000)}`);
      expect(at.toString()).toMatch(/^0\.\d{1000}$/);
      readBack(at);

      const past = rate(`3/${den(1001)}`);
      expect(past.toString()).toBe(`3/${den(1001)}`);
      expect(past.toJSON().rate).toBe(past.toString());
      readBack(past);
    },
  );

  it('leaves a decimal of 1,000 places as it was written, to the byte', () => {
    for (const text of [`1.${'0'.repeat(999)}1`, `0.${'1'.repeat(999)}0`]) {
      expect(rate(text).toJSON().rate).toBe(text);
    }
  });

  it('writes a fraction for every entry of derivedFrom that needs one', () => {
    const long = rate(`1/${2n ** 1001n}`);
    const json = long.withMargin('0').withMargin('0').toJSON();
    const texts = [json, json.derivedFrom![0]!, json.derivedFrom![0]!.derivedFrom![0]!];
    expect(texts.map((entry) => entry.rate)).toEqual(Array(3).fill(long.toString()));
    readBack(long.withMargin('0').withMargin('0'));
  });

  it('is read back after a long chain of margins', () => {
    let marked: Rate = rate('1.083712');
    for (let i = 0; i < 260; i++) {
      marked = marked.withMargin('0.0125');
    }
    expect(marked.toString()).toContain('/');
    readBack(marked);
  });

  it('is read back after a long chain of rates', () => {
    const there = rate('1.234567');
    const back = exchangeRate('USD', 'EUR', '0.812347');
    let chain: Rate = there;
    for (let i = 0; i < 90; i++) {
      chain = chain.andThen(back).andThen(there);
    }
    expect(chain.toString()).toContain('/');
    readBack(chain);
  });

  it('is kept by a ledger, in exchange() and in rates', () => {
    let marked: Rate<'EUR', 'USD'> = exchangeRate('EUR', 'USD', '1.083712');
    // a ledger takes 100 levels of derivedFrom at most, so the margin here has many places itself
    for (let i = 0; i < 90; i++) {
      marked = marked.withMargin('0.000000000001');
    }
    expect(marked.toString()).toContain('/');
    const about = { id: 'a', effective: '2026-03-01' };
    const bought = exchange({
      from: 'assets:wallet',
      to: 'assets:wallet',
      trading: 'equity:trading',
      account: 'income:rounding',
      amount: money('100', 'EUR'),
      rate: marked,
      ...about,
    });
    const legs = [debit('assets', money('1', 'EUR')), credit('income', money('1', 'EUR'))];
    for (const t of [bought, transaction(legs, { ...about, rates: [marked.toJSON()] })]) {
      expect(t.rates).toEqual([marked.toJSON()]);
    }
  });

  // one factor past the limit settles the form
  it('is written without dividing a long denominator to the end', () => {
    const tiny = exchangeRate('EUR', 'USD', ratio(1n, 2n ** 200_000n));
    const started = performance.now();
    expect(tiny.toString().startsWith('1/')).toBe(true);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
