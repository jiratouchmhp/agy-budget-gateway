import { describe, expect, it } from 'vitest';
import { parsePeopleFilters, parseSpendRange, spendPresets, toPeopleQuery, writeSpendRange } from './peopleFilters';

describe('the spend range in the address', () => {
  it('reads and writes open and closed ranges', () => {
    for (const raw of ['0.5-1.25', '10-', '-1']) expect(writeSpendRange(parseSpendRange(raw)!)).toBe(raw);
  });
  it('ignores what makes no sense', () => {
    for (const raw of [undefined, '', '-', 'abc', '5-1', '1-1', '1-2-3']) expect(parseSpendRange(raw)).toBeNull();
  });
  it('asks the server for the same range, and leaves out people without spend', () => {
    expect(toPeopleQuery(parsePeopleFilters({ spend: '0.5-1.25' }), {})).toMatchObject({ minSpendUsd: 0.5, maxSpendUsd: 1.25 });
    expect(toPeopleQuery(parsePeopleFilters({ spend: '-1' }), {}).minSpendUsd).toBeGreaterThan(0);
    expect(toPeopleQuery(parsePeopleFilters({}), {}).minSpendUsd).toBeUndefined();
  });
});

describe('filters', () => {
  it('still understand links from earlier releases', () => {
    expect(parsePeopleFilters({ status: 'blocked' }).status).toBe('stopped');
    expect(parsePeopleFilters({ status: 'downgraded' }).status).toBe('cheaper_model');
    expect(parsePeopleFilters({ status: 'nonsense', role: 'king', action: 'x' })).toMatchObject({ status: 'all', role: '', sort: 'spend_desc' });
  });
});

describe('ranges to choose from', () => {
  it('sit around the person in the middle', () => {
    expect(spendPresets(1.63, 500)).toEqual([
      { fromUsd: null, toUsd: 1 },
      { fromUsd: 1, toUsd: 10 },
      { fromUsd: 10, toUsd: null },
    ]);
    expect(spendPresets(1.63, 3)).toEqual([]);
    expect(spendPresets(0, 0)).toEqual([]);
  });
});
