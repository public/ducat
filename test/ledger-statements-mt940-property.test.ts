// A writer made from the statement shape, independent of the reader.
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { parseMt940 } from '../src/entries/statements.js';
import { runs, SEED } from './fc-config.js';

const DAY = 86_400_000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const yymmdd = (time: number) => iso(time).slice(2).replaceAll('-', '');
const written = (cents: number) =>
  `${Math.floor(cents / 100)},${String(cents % 100).padStart(2, '0')}`;
const decimal = (cents: number) => written(cents).replace(',', '.');
const shown = (cents: number) => `${cents < 0 ? '-' : ''}${decimal(Math.abs(cents))} EUR`;

const cents = fc.integer({ min: 0, max: 99_999_999 });
// 2001 to 2098, so that the writer's own dates stay inside the century
const day = fc.integer({ min: Date.UTC(2001, 0, 1) / DAY, max: Date.UTC(2098, 11, 31) / DAY });
const narrativeLine = fc.constantFrom('', ' ', 'plain', '  two words ', '{3:x}', 'a//b', '1:2-3');
const row = fc.record({
  mark: fc.constantFrom('C', 'D', 'RC', 'RD'),
  funds: fc.boolean(),
  cents,
  valued: day,
  // within 180 days, the same month and day a year earlier or later is further away
  entryOffset: fc.option(fc.integer({ min: -180, max: 180 }), { nil: undefined }),
  type: fc.constantFrom('NTRF', 'SABC', 'F001'),
  reference: fc.constantFrom('ref-1', 'NONREF', ' spaced ', 'a/b', 'x'.repeat(40)),
  bankReference: fc.option(fc.constantFrom('bank-1', 'a//b', ' b '), { nil: undefined }),
  supplementary: fc.option(fc.constantFrom('more', ' detail'), { nil: undefined }),
  narrative: fc.option(fc.array(narrativeLine, { minLength: 1, maxLength: 4 }), {
    nil: undefined,
  }),
});
const statement = fc.record({
  id: fc.constantFrom('first', ' second ', 'x/1'),
  account: fc.constantFrom('EXAMPLE', 'EXAMPLE/1 '),
  opening: fc.integer({ min: -99_999_999, max: 99_999_999 }),
  intermediate: fc.boolean(),
  date: day,
  rows: fc.array(row, { maxLength: 6 }),
  wrapped: fc.boolean(),
});

it('reads back random statements written as messages', () => {
  const perSeed = runs(100);
  for (let seed = 0; seed < 8; seed += 1) {
    let accepted = 0;
    fc.assert(
      fc.property(
        fc.array(statement, { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        fc.boolean(),
        (statements, crlf, mark) => {
          const balance = (tag: string, value: number, time: number) =>
            `:${tag}:${value < 0 ? 'D' : 'C'}${yymmdd(time)}EUR${written(Math.abs(value))}`;
          const messages = statements.map((made) => {
            const page = made.intermediate ? 'M' : 'F';
            const lines = [
              `:20:${made.id}`,
              `:25:${made.account}`,
              ':28C:1/1',
              balance(`60${page}`, made.opening, made.date * DAY),
            ];
            for (const item of made.rows) {
              const entered =
                item.entryOffset === undefined
                  ? ''
                  : yymmdd((item.valued + item.entryOffset) * DAY).slice(2);
              const bank = item.bankReference === undefined ? '' : `//${item.bankReference}`;
              lines.push(
                `:61:${yymmdd(item.valued * DAY)}${entered}${item.mark}${item.funds ? 'R' : ''}${written(item.cents)}${item.type}${item.reference}${bank}`,
              );
              if (item.supplementary !== undefined) {
                lines.push(item.supplementary);
              }
              if (item.narrative) {
                lines.push(`:86:${item.narrative.join('\n')}`);
              }
            }
            lines.push(balance(`62${page}`, made.opening, made.date * DAY));
            const body = lines.join('\n');
            return made.wrapped
              ? `{1:F01EXAMPLE}{2:I940EXAMPLE}{4:\n${body}\n-}{5:{CHK:EXAMPLE}}\n`
              : `${body}\n-\n`;
          });
          const text = `${mark ? '\ufeff' : ''}${messages.join('\n')}`;
          const parsed = parseMt940(crlf ? text.replaceAll('\n', '\r\n') : text);

          expect(parsed).toHaveLength(statements.length);
          for (const [position, made] of statements.entries()) {
            const actual = parsed[position]!;
            expect(actual.id).toBe(made.id);
            expect(actual.account).toEqual({ other: made.account });
            expect(actual.balances.map((item) => [String(item.amount), item.subtype])).toEqual(
              Array(2).fill([shown(made.opening), made.intermediate ? 'INTM' : undefined]),
            );
            expect(actual.entries).toHaveLength(made.rows.length);
            for (const [index, item] of made.rows.entries()) {
              const entry = actual.entries[index]!;
              const sign = item.mark === 'C' || item.mark === 'RD' ? 1 : -1;
              expect(String(entry.amount)).toBe(shown(item.cents === 0 ? 0 : sign * item.cents));
              expect(entry.reversal).toBe(item.mark.startsWith('R'));
              expect(entry.valued).toBe(iso(item.valued * DAY));
              expect(entry.booked).toBe(
                item.entryOffset === undefined
                  ? undefined
                  : iso((item.valued + item.entryOffset) * DAY),
              );
              expect(entry.reference).toBe(item.reference);
              expect(entry.bankReference).toBe(item.bankReference);
              const narrative = item.narrative?.some((line) => line !== '')
                ? item.narrative.join('\n')
                : undefined;
              expect(entry.text).toBe(narrative);
            }
          }
          accepted += 1;
        },
      ),
      { seed: SEED + seed, numRuns: perSeed },
    );
    expect(accepted).toBe(perSeed);
  }
  console.log(`MT940 round trips: seeds ${SEED} to ${SEED + 7}, ${perSeed} accepted each`);
});
