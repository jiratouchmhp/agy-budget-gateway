import { describe, expect, it } from 'vitest';
import {
  formatDirectoryProviderLabel,
  parsePeopleFilters,
  parseSpendRange,
  spendPresets,
  toPeopleQuery,
  writeSpendRange,
} from './peopleFilters';

describe('directory filters and sort defaults', () => {
  it('defaults to Name (A-Z) sort and parses directory-only statuses and sign-in sources', () => {
    expect(parsePeopleFilters({})).toEqual({
      q: '',
      role: '',
      source: '',
      status: 'all',
      sort: 'name_asc',
    });

    expect(parsePeopleFilters({ status: 'left', role: 'bu_admin', action: 'role_asc', source: 'entra_id' })).toEqual({
      q: '',
      role: 'bu_admin',
      source: 'entra_id',
      status: 'offboarded',
      sort: 'role_asc',
    });

    expect(parsePeopleFilters({ action: 'offboarded_desc', status: 'conflict' })).toMatchObject({
      status: 'conflict',
      sort: 'offboarded_desc',
    });

    expect(
      parsePeopleFilters({ status: 'nonsense', role: 'king', action: 'spend_desc' }),
    ).toMatchObject({
      status: 'all',
      role: '',
      sort: 'name_asc',
    });
  });

  it('maps sign-in source filter to idpProvider or sourceId cleanly', () => {
    expect(toPeopleQuery(parsePeopleFilters({ source: 'entra_id' }), {})).toMatchObject({
      idpProvider: 'entra_id',
      sortBy: 'name_asc',
    });
    expect(toPeopleQuery(parsePeopleFilters({ source: 'local' }), {})).toMatchObject({
      idpProvider: 'standalone_local',
    });
    expect(toPeopleQuery(parsePeopleFilters({ source: 'src-corp-sso-1' }), {})).toMatchObject({
      sourceId: 'src-corp-sso-1',
    });
    expect(formatDirectoryProviderLabel('local')).toBe('Local accounts');
  });
});

describe('spend range helpers preserved for Budgets → User caps', () => {
  it('reads and writes open and closed ranges', () => {
    for (const raw of ['0.5-1.25', '10-', '-1']) {
      expect(writeSpendRange(parseSpendRange(raw)!)).toBe(raw);
    }
  });
  it('ignores invalid ranges', () => {
    for (const raw of [undefined, '', '-', 'abc', '5-1', '1-1', '1-2-3']) {
      expect(parseSpendRange(raw)).toBeNull();
    }
  });
  it('computes presets around the median', () => {
    expect(spendPresets(1.63, 500)).toEqual([
      { fromUsd: null, toUsd: 1 },
      { fromUsd: 1, toUsd: 10 },
      { fromUsd: 10, toUsd: null },
    ]);
    expect(spendPresets(1.63, 3)).toEqual([]);
    expect(spendPresets(0, 0)).toEqual([]);
  });
});
