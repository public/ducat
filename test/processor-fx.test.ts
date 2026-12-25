import '../src/plugins/core.js'; // the tests below use the Money methods
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { money } from '../src/fn.js';
import { adyenRate } from '../src/adyen-fx.js';
import { impliedRate } from '../src/rate.js';
import { stripeImpliedRate, stripeRate } from '../src/stripe-fx.js';

function data(file: string) {
  return JSON.parse(readFileSync(new URL(`../data/${file}`, import.meta.url), 'utf8'));
}

describe('processor rates', () => {
  it('Stripe: the documented 10.00 EUR × 1.234 = 12.34 USD', () => {
    const [{ charge, balanceTransaction: transaction }] = data('stripe-fx.json').vectors;
    const eurUsd = stripeRate(charge.currency, { ...transaction, created: 1_794_000_000 })!;
    expect([eurUsd.from, eurUsd.to, eurUsd.toString(), eurUsd.source]).toEqual([
      'EUR',
      'USD',
      '1.234',
      'stripe',
    ]);
    expect(eurUsd.asOf).toBe('2026-11-06T21:20:00.000Z');
    expect(eurUsd.convert(money('10.00', 'EUR'), 'halfEven').toDecimal()).toBe('12.34');
    expect(
      stripeRate('eur', { amount: 1000, currency: 'eur', exchange_rate: null }),
    ).toBeUndefined();
    expect(stripeImpliedRate(money('10.00', 'EUR'), transaction).toString()).toBe('1.234');
    // a zero-decimal settlement currency: 10.00 EUR -> 1768 JPY
    const yen = { amount: 1768, currency: 'jpy' };
    expect(stripeImpliedRate(money('10.00', 'EUR'), yen).toString()).toBe('176.8');
  });

  it('Adyen: settlement details Exchange Rate, gross to net', () => {
    const [{ row }] = data('adyen-fx.json').vectors;
    expect(adyenRate(row)?.toString()).toBe('1');
    const eurGbp = adyenRate({
      'Creation Date': '2026-11-06 14:03:11',
      'Gross Currency': 'EUR',
      'Net Currency': 'GBP',
      'Exchange Rate': '0.83415',
    })!;
    const fields = [eurGbp.from, eurGbp.to, eurGbp.toString(), eurGbp.source, eurGbp.asOf];
    expect(fields).toEqual(['EUR', 'GBP', '0.83415', 'adyen', '2026-11-06']);
    expect(adyenRate({ 'Gross Currency': 'EUR' })).toBeUndefined();
    expect(
      adyenRate({ 'Gross Currency': 'EUR', 'Net Currency': '', 'Exchange Rate': '1' }),
    ).toBeUndefined();
    expect(
      adyenRate({ 'Gross Currency': 'EUR', 'Net Currency': 'GBP', 'Exchange Rate': ' ' }),
    ).toBeUndefined();
  });

  it('Adyen: Creation Date in UTC from the TimeZone column or the account zone', () => {
    const usdEur = { 'Gross Currency': 'USD', 'Net Currency': 'EUR', 'Exchange Rate': '0.9' };
    const asOf = (created: string, timeZone?: string, account?: string) => {
      const row =
        timeZone === undefined
          ? { ...usdEur, 'Creation Date': created }
          : { ...usdEur, 'Creation Date': created, TimeZone: timeZone };
      return adyenRate(row, account === undefined ? undefined : { timeZone: account })?.asOf;
    };
    // 23:30 in Los Angeles on the 6th is already the 7th in UTC
    expect(asOf('2026-11-06 23:30:00', 'PST')).toBe('2026-11-07T07:30:00.000Z');
    expect(asOf('2026-11-06 00:30:00', 'CET')).toBe('2026-11-05T23:30:00.000Z');
    expect(asOf('2026-11-06 12:00', '+05:30')).toBe('2026-11-06T06:30:00.000Z');
    expect(asOf('2026-11-06 12:00:00', 'GMT-3')).toBe('2026-11-06T15:00:00.000Z');
    // an ambiguous zone, or an offset no zone has, keeps the local day
    expect(asOf('2026-11-06 23:30:00', 'IST')).toBe('2026-11-06');
    expect(asOf('2026-11-06 23:30:00', '+99')).toBe('2026-11-06');
    expect(asOf('2026-11-06 23:30:00', '+05:75')).toBe('2026-11-06');
    // a literal CET in July is taken as +01:00; the account zone gives summer time
    expect(asOf('2026-07-06 12:00:00', 'CET')).toBe('2026-07-06T11:00:00.000Z');
    expect(asOf('2026-07-06 12:00:00', 'CET', 'Europe/Amsterdam')).toBe('2026-07-06T10:00:00.000Z');
    expect(asOf('2026-11-06 12:00:00', 'CET', 'Europe/Amsterdam')).toBe('2026-11-06T11:00:00.000Z');
    expect(asOf('2026-07-06 12:00:00', undefined, 'America/Los_Angeles')).toBe(
      '2026-07-06T19:00:00.000Z',
    );
    // across the autumn change: 03:30 on 25 October 2026 is after the clocks went back in Amsterdam
    expect(asOf('2026-10-25 03:30:00', undefined, 'Europe/Amsterdam')).toBe(
      '2026-10-25T02:30:00.000Z',
    );
    // 24:00 is the next day's midnight when a zone is known; without one it keeps the local day
    expect(asOf('2026-11-06 24:00:00')).toBe('2026-11-06');
    expect(asOf('2026-11-06 24:00:00', undefined, 'UTC')).toBe('2026-11-07T00:00:00.000Z');
    expect(asOf('2026-10-24 24:00:00', 'CET')).toBe('2026-10-24T23:00:00.000Z');
    expect(() => asOf('2026-11-06 12:00:00', undefined, 'Mars/Olympus')).toThrow(RangeError);
  });

  it('Adyen: a Creation Date that is not a real wall-clock time throws, naming it', () => {
    const usdEur = { 'Gross Currency': 'USD', 'Net Currency': 'EUR', 'Exchange Rate': '0.9' };
    for (const created of ['2026-02-30 14:00:00', '2026-11-06 25:00:00']) {
      const message = `Invalid Creation Date ${created}`;
      for (const label of [undefined, 'CET', 'Not/AZone']) {
        const row = {
          ...usdEur,
          'Creation Date': created,
          ...(label === undefined ? {} : { TimeZone: label }),
        };
        expect(() => adyenRate(row)).toThrow(RangeError);
        expect(() => adyenRate(row)).toThrow(message);
        expect(() => adyenRate(row, { timeZone: 'UTC' })).toThrow(RangeError);
        expect(() => adyenRate(row, { timeZone: 'UTC' })).toThrow(message);
      }
      expect(() =>
        adyenRate({ ...usdEur, 'Creation Date': created }, { timeZone: 'Mars/Olympus' }),
      ).toThrow(RangeError);
      expect(() =>
        adyenRate({ ...usdEur, 'Creation Date': created }, { timeZone: 'Mars/Olympus' }),
      ).toThrow(message);
    }
  });

  describe('Adyen account time zones', () => {
    const row = (created: string) => ({
      'Gross Currency': 'USD',
      'Net Currency': 'EUR',
      'Exchange Rate': '0.92',
      'Creation Date': created,
    });

    it('builds one formatter per zone, however many rows', () => {
      const RealDateTimeFormat = Intl.DateTimeFormat;
      const zones: string[] = [];
      const CountingDateTimeFormat = function (
        locales?: string | string[],
        options?: Intl.DateTimeFormatOptions,
      ) {
        zones.push(String(options?.timeZone));
        return new RealDateTimeFormat(locales, options);
      };
      // Assigned directly rather than through vi.stubGlobal, which Bun's test runner lacks.
      (Intl as { DateTimeFormat: unknown }).DateTimeFormat = CountingDateTimeFormat;
      try {
        for (let day = 10; day < 30; day++) {
          const options = { timeZone: 'Asia/Kolkata' };
          expect(adyenRate(row(`2026-03-${day} 12:00:00`), options)?.asOf).toBe(
            `2026-03-${day}T06:30:00.000Z`,
          );
        }
      } finally {
        Intl.DateTimeFormat = RealDateTimeFormat;
      }
      // At most one: the cache is module-wide, so another test may already have built it.
      expect(zones.length).toBeLessThanOrEqual(1);
      expect(zones.every((zone) => zone === 'Asia/Kolkata')).toBe(true);
    });

    it('reads years before 100 literally and offsets with seconds exactly', () => {
      expect(adyenRate(row('0050-06-01 12:00:00'), { timeZone: 'UTC' })?.asOf).toBe(
        '0050-06-01T12:00:00.000Z',
      );
      expect(adyenRate(row('0000-06-01 12:00:00'), { timeZone: 'UTC' })?.asOf).toBe(
        '0000-06-01T12:00:00.000Z',
      );
      expect(adyenRate(row('1960-07-01 12:00:00'), { timeZone: 'Africa/Monrovia' })?.asOf).toBe(
        '1960-07-01T12:44:30.000Z',
      );
    });

    it('stays correct when more zones are used than are cached', () => {
      const zones = Intl.supportedValuesOf('timeZone').slice(0, 100);
      for (const round of [0, 1]) {
        for (const timeZone of zones) {
          const asOf = adyenRate(row('2026-07-06 12:00:00'), { timeZone })?.asOf;
          const back = new Intl.DateTimeFormat('sv-SE', {
            timeZone,
            dateStyle: 'short',
            timeStyle: 'medium',
          }).format(new Date(asOf!));
          expect([round, timeZone, back]).toEqual([round, timeZone, '2026-07-06 12:00:00']);
        }
      }
    });
  });

  it('impliedRate is the exact settled ÷ presented, refunds included', () => {
    expect(impliedRate(money('10.00', 'EUR'), money('12.34', 'USD')).toString()).toBe('1.234');
    expect(impliedRate(money('-3.00', 'EUR'), money('-1000', 'JPY')).toString()).toBe('1000/3');
    expect(() => impliedRate(money('0', 'EUR'), money('1', 'USD'))).toThrow(RangeError);
    expect(() => impliedRate(money('1', 'EUR'), money('-1', 'USD'))).toThrow(RangeError);
  });
});
