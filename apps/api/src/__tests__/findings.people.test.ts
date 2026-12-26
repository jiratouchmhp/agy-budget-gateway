import { describe, expect, it } from 'vitest';
import { describePeopleNeedingALook, describePeopleSpread, selectPeopleOutliers } from '@agy/shared';

const facets = (healthy: number, alert = 0, downgraded = 0, blocked = 0) => ({ healthy, alert, downgraded, blocked });
const person = (spendUsd: number) => ({ userId: `p${spendUsd}`, displayName: 'Person', spendUsd });

describe('users near budget limits', () => {
  it('counts users at or nearing a cap alongside healthy users', () => {
    expect(describePeopleNeedingALook(facets(1196, 2, 1, 1))).toBe('**4 users** at or nearing a budget cap; 1,196 within limits.');
    expect(describePeopleNeedingALook(facets(1, 1))).toBe('**1 user** at or nearing a budget cap; 1 within limits.');
    expect(describePeopleNeedingALook(facets(0, 0, 0, 3))).toBe('**3 users** at or nearing a budget cap.');
  });

  it('says when all users are within thresholds, and nothing when empty', () => {
    expect(describePeopleNeedingALook(facets(12))).toBe('All users are within budget thresholds.');
    expect(describePeopleNeedingALook(facets(1))).toBe('1 user is within budget thresholds.');
    expect(describePeopleNeedingALook(facets(0))).toBeNull();
  });
});

describe('who drives the spend', () => {
  it('gives the share of the highest spenders', () => {
    expect(describePeopleSpread({ top: [person(60), person(24)], activeCount: 500, totalUsd: 100 })).toBe(
      '**2 users** account for **84%** of total spend.',
    );
  });

  it('counts only promoted outlier dots above the crowd bin and caps below 100% when others spent', () => {
    const bins = [
      { fromUsd: 1, toUsd: 10, count: 205 },
      { fromUsd: 10, toUsd: 100, count: 0 },
      { fromUsd: 100, toUsd: 1500, count: 2 },
    ];
    const top = [person(1202), person(890), person(9.95), person(8.5), person(7.1)];
    expect(selectPeopleOutliers({ bins, top }).map((p) => p.spendUsd)).toEqual([1202, 890]);
    expect(describePeopleSpread({ bins, top, activeCount: 207, totalUsd: 2466 })).toBe('**2 users** account for **85%** of total spend.');
    expect(describePeopleSpread({ top: [person(999)], activeCount: 4, totalUsd: 1000 })).toBe(
      '**1 user** accounts for **99%** of total spend.',
    );
  });

  it('says nothing when spend is even or everyone is in the top list', () => {
    expect(describePeopleSpread({ top: [person(10), person(10)], activeCount: 20, totalUsd: 200 })).toBeNull();
    expect(describePeopleSpread({ top: [person(1)], activeCount: 1, totalUsd: 1 })).toBeNull();
    expect(describePeopleSpread({ top: [], activeCount: 0, totalUsd: 0 })).toBeNull();
  });
});
