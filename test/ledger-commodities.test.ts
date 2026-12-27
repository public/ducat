// The figures of docs/how-to/track-shares-crypto-and-points.md, and what that page claims beside
// them. Every name and price is made up.
import { describe, expect, it } from 'vitest';
import { bag } from '../src/bag.js';
import { exchangeRate, impliedRate } from '../src/rate.js';
import { RateUnavailableError, reversed, via } from '../src/provider.js';
import { quotedTable, rateHistory } from '../src/history.js';
import { defineCryptoCurrencies } from '../src/crypto.js';
import { defineCurrency, money, type Money } from '../src/index.js';
import {
  credit,
  debit,
  exchange,
  journal,
  LedgerConflictError,
  transaction,
  transactionFromJSON,
  transactionToJSON,
  type ChartEntry,
} from '../src/ledger.js';

defineCurrency('ACME', 4);
defineCurrency('PTS', 0);
defineCryptoCurrencies(['BTC']);

const on = (day: string) => ({ effective: day, recorded: `${day}T12:00:00.000Z` });
const acme = {
  from: 'assets:broker',
  to: 'assets:bank',
  trading: 'equity:trading:ACME-EUR',
  account: 'income:rounding',
};
const buy = () =>
  exchange({
    ...acme,
    amount: money('-12.5', 'ACME'),
    rate: exchangeRate('ACME', 'EUR', '20.40'),
    id: 'buy-1',
    ...on('2026-03-02'),
  });
const sell = (count: string, price: string) =>
  exchange({
    ...acme,
    amount: money(count, 'ACME'),
    rate: exchangeRate('ACME', 'EUR', price),
    id: 'sell-1',
    ...on('2026-03-05'),
  });
const move = (to: string, from: string, amount: Money, id: string, day: string) =>
  transaction([debit(to, amount), credit(from, amount)], { id, ...on(day) });

function books(chart?: Record<string, ChartEntry>) {
  const made = journal(chart === undefined ? {} : { chart });
  made.post(move('assets:bank', 'equity:capital', money('1000', 'EUR'), 'deposit', '2026-03-02'));
  made.post(buy());
  const paid = money('290', 'EUR');
  made.post(
    exchange({
      from: 'assets:bank',
      to: 'assets:wallet',
      trading: 'equity:trading:BTC-EUR',
      account: 'income:rounding',
      amount: paid,
      rate: impliedRate(paid, money('0.005', 'BTC')),
      id: 'buy-2',
      ...on('2026-03-03'),
    }),
  );
  made.post(move('expenses:fees', 'assets:bank', money('1.50', 'EUR'), 'fee-1', '2026-03-03'));
  made.post(sell('3.3333', '21.35'));
  return made;
}

const day = (asOf: string, rates: Record<string, string>) =>
  quotedTable({ base: 'EUR', inverted: true, asOf, rates });
const history = rateHistory([
  day('2026-03-05', { ACME: '21.35', BTC: '60000' }),
  day('2026-03-06', { ACME: '21.10', BTC: '59000' }),
]);
const prices = reversed(history);

describe('commodities in a journal', () => {
  it('buys, and sells with a note of what rounding left out', () => {
    const bought = buy();
    expect(bought.legs.map((leg) => `${leg.account} ${leg.amount}`)).toEqual([
      'assets:broker 12.5000 ACME',
      'equity:trading:ACME-EUR -12.5000 ACME',
      'equity:trading:ACME-EUR 255.00 EUR',
      'assets:bank -255.00 EUR',
    ]);
    expect(bought.residuals).toBeUndefined();
    const sold = sell('3.3333', '21.35');
    expect(sold.legs.map((leg) => `${leg.amount}`)).toEqual([
      '-3.3333 ACME',
      '3.3333 ACME',
      '-71.17 EUR',
      '71.17 EUR',
    ]);
    expect(sold.residuals?.map((note) => String(note.amount))).toEqual(['809/200000 EUR']);
  });

  it('has its own rows and totals in a trial balance', () => {
    const { rows, totals } = books().trialBalance();
    expect(rows.map((row) => `${row.account} ${row.debit} / ${row.credit}`)).toEqual([
      'assets:bank 524.67 EUR / 0.00 EUR',
      'assets:broker 9.1667 ACME / 0.0000 ACME',
      'assets:wallet 0.00500000 BTC / 0.00000000 BTC',
      'equity:capital 0.00 EUR / 1000.00 EUR',
      'equity:trading:ACME-EUR 0.0000 ACME / 9.1667 ACME',
      'equity:trading:ACME-EUR 183.83 EUR / 0.00 EUR',
      'equity:trading:BTC-EUR 0.00000000 BTC / 0.00500000 BTC',
      'equity:trading:BTC-EUR 290.00 EUR / 0.00 EUR',
      'expenses:fees 1.50 EUR / 0.00 EUR',
    ]);
    expect(totals.map((total) => `${total.debit} / ${total.credit}`)).toEqual([
      '9.1667 ACME / 9.1667 ACME',
      '0.00500000 BTC / 0.00500000 BTC',
      '1000.00 EUR / 1000.00 EUR',
    ]);
  });

  it('keeps a commodity and its price through JSON', () => {
    const bought = buy();
    const read = transactionFromJSON(JSON.stringify(transactionToJSON(bought)));
    expect(read).toStrictEqual(bought);
    expect(read.rates).toEqual([{ from: 'ACME', to: 'EUR', rate: '20.40' }]);
  });
});

describe('the value of what is held', () => {
  const made = books();
  const value = (date: string) =>
    made.balance('assets', { effective: date }).total('EUR', prices, 'halfExpand', { asOf: date });

  it('takes the prices of the day, or the last before it', () => {
    expect(String(value('2026-03-05'))).toBe('1020.38 EUR');
    expect(String(value('2026-03-06'))).toBe('1013.09 EUR');
    expect(String(value('2026-03-08'))).toBe('1013.09 EUR');
    expect(prices.rate('ACME', 'EUR', { asOf: '2026-03-08' })?.asOf).toBe('2026-03-06');
    expect(String(value('2026-03-10'))).toBe('1013.09 EUR'); // four days
    expect(() => value('2026-03-11')).toThrow(RateUnavailableError);
    expect(() => value('2026-03-04')).toThrow(RateUnavailableError);
    const longer = reversed(rateHistory(history.tables, { lookback: 10 }));
    expect(longer.rate('ACME', 'EUR', { asOf: '2026-03-16' })?.toString()).toBe('21.10');
  });

  it('mixes days without an error when one date is left out', () => {
    const then = made.balance('assets', { effective: '2026-03-05' });
    expect(String(then.total('EUR', prices, 'halfExpand'))).toBe('1013.09 EUR');
  });

  it('is exact until the total is rounded', () => {
    const balance = made.balance('assets', { effective: '2026-03-05' });
    const exactly = balance.exactTotal('EUR', prices, { asOf: '2026-03-05' });
    expect(String(exactly)).toBe('204075809/200000 EUR');
  });

  it('is an error where a price is missing, for a balance of zero too', () => {
    const points = move(
      'equity:points',
      'liabilities:points',
      money('300', 'PTS'),
      'p',
      '2026-03-05',
    );
    const own = books();
    own.post(points);
    expect(() => own.balance('liabilities').total('EUR', prices, 'halfExpand')).toThrow(
      RateUnavailableError,
    );
    own.post(move('liabilities:points', 'equity:points', money('300', 'PTS'), 'q', '2026-03-05'));
    const gone = own.balance('liabilities');
    expect(() => gone.total('EUR', prices, 'halfExpand')).toThrow(RateUnavailableError);
    const held = bag(...gone.values().filter((amount) => amount.minor !== 0));
    expect(String(held.total('EUR', prices, 'halfExpand'))).toBe('0.00 EUR');
  });

  it('asks through via for another currency', () => {
    const usd = rateHistory([
      quotedTable({
        base: 'EUR',
        inverted: true,
        asOf: '2026-03-05',
        rates: { ACME: '21.35', BTC: '60000', USD: { rate: '1.10', inverted: false } },
      }),
    ]);
    const broker = made.balance('assets:broker', { effective: '2026-03-05' });
    const total = broker.total('USD', via('EUR', usd), 'halfExpand', { asOf: '2026-03-05' });
    expect(String(total)).toBe('215.28 USD');
  });

  it('is what a floor keeps from being oversold', () => {
    const floored = books({ 'assets:broker': { floor: [] } });
    const more = exchange({
      ...acme,
      amount: money('9.1668', 'ACME'),
      rate: exchangeRate('ACME', 'EUR', '21.10'),
      id: 'sell-2',
      ...on('2026-03-06'),
    });
    expect(() => floored.post(more)).toThrow(LedgerConflictError);
  });
});

describe('beside the page', () => {
  it('prices points like any other code', () => {
    const own = books();
    own.post(move('equity:points', 'liabilities:points', money('300', 'PTS'), 'p', '2026-03-05'));
    const priced = reversed(rateHistory([day('2026-03-05', { PTS: '0.01' })]));
    const owed = own.balance('liabilities').total('EUR', priced, 'halfExpand', {
      asOf: '2026-03-05',
    });
    expect(String(owed)).toBe('3.00 EUR');
  });

  it('takes all that was ever posted when effective is left out, at the prices of asOf', () => {
    const own = books();
    own.post(
      exchange({
        ...acme,
        amount: money('9.1667', 'ACME'),
        rate: exchangeRate('ACME', 'EUR', '21.10'),
        id: 'sell-all',
        ...on('2026-03-06'),
      }),
    );
    const asOf = { asOf: '2026-03-05' };
    const wallet = own.balance('assets:broker').total('EUR', prices, 'halfExpand', asOf);
    expect(String(wallet)).toBe('0.00 EUR');
    const then = own.balance('assets:broker', { effective: '2026-03-05' });
    expect(String(then.total('EUR', prices, 'halfExpand', asOf))).toBe('195.71 EUR');
  });

  it('keeps a prefixed code through JSON, a balance and a price', () => {
    defineCurrency('XEXA.ACME', 4);
    const share = money('2', 'XEXA.ACME');
    const gift = move('assets:broker', 'income:gifts', share, 'gift', '2026-03-05');
    const read = transactionFromJSON(JSON.stringify(transactionToJSON(gift)));
    expect(read).toStrictEqual(gift);
    const own = journal();
    own.post(read);
    const priced = reversed(rateHistory([day('2026-03-05', { 'XEXA.ACME': '21.35' })]));
    const total = own.balance('assets').total('EUR', priced, 'halfExpand', { asOf: '2026-03-05' });
    expect(String(total)).toBe('42.70 EUR');
  });
});

describe('codes', () => {
  it('cannot redefine an ISO code or give one code two exponents', () => {
    expect(() => defineCurrency('ALL', 4)).toThrow(TypeError);
    expect(() => defineCurrency('ALL', 2)).toThrow(TypeError);
    expect(() => defineCurrency('ACME', 2)).toThrow(TypeError);
  });

  it('takes one code with the same decimals as one currency', () => {
    defineCurrency('ACME', 4);
    expect(String(money('10', 'ACME').add(money('5', 'ACME')))).toBe('15.0000 ACME');
  });

  it('cannot read a code before it is defined', () => {
    const stored = JSON.stringify(transactionToJSON(buy())).replaceAll('ACME"', 'UNDEFINED-YET"');
    expect(() => transactionFromJSON(stored)).toThrow(RangeError);
    defineCurrency('UNDEFINED-YET', 4);
    expect(transactionFromJSON(stored).legs).toHaveLength(4);
  });
});
