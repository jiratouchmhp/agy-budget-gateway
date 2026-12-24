import { describe, expect, it } from 'vitest';
import { describePeopleNeedingALook, describePeopleSpread, selectPeopleOutliers } from '@agy/shared';

const facets = (healthy: number, alert = 0, downgraded = 0, blocked = 0) => ({ healthy, alert, downgraded, blocked });
const person = (spendUsd: number) => ({ userId: `p${spendUsd}`, displayName: 'Person', spendUsd });

describe('people who need a look', () => {
  it('counts everyone who is not fine', () => {
    expect(describePeopleNeedingALook(facets(1196, 2, 1, 1))).toBe('**4 people** are close to a cap or past it. The other 1,196 are fine.');
    expect(describePeopleNeedingALook(facets(1, 1))).toBe('**1 person** is close to a cap or past it. The other 1 is fine.');
    expect(describePeopleNeedingALook(facets(0, 0, 0, 3))).toBe('**3 people** are close to a cap or past it.');
  });

  it('says so when nobody is, and nothing when there is nobody', () => {
    expect(describePeopleNeedingALook(facets(12))).toBe('Nobody is close to a cap.');
    expect(describePeopleNeedingALook(facets(1))).toBe('Far from any cap.');
    expect(describePeopleNeedingALook(facets(0))).toBeNull();
  });
});

describe('who drives the spend', () => {
  it('gives the share of the highest spenders', () => {
    expect(describePeopleSpread({ top: [person(60), person(24)], activeCount: 500, totalUsd: 100 })).toBe('**2 people** make **84%** of the spend.');
  });

  it('counts only promoted outlier dots above the crowd bin and caps below 100% when others spent', () => {
    const bins = [
      { fromUsd: 1, toUsd: 10, count: 205 },
      { fromUsd: 10, toUsd: 100, count: 0 },
      { fromUsd: 100, toUsd: 1500, count: 2 },
    ];
    const top = [person(1202), person(890), person(9.95), person(8.5), person(7.1)];
    expect(selectPeopleOutliers({ bins, top }).map((p) => p.spendUsd)).toEqual([1202, 890]);
    expect(describePeopleSpread({ bins, top, activeCount: 207, totalUsd: 2466 })).toBe('**2 people** make **85%** of the spend.');
    expect(describePeopleSpread({ top: [person(999)], activeCount: 4, totalUsd: 1000 })).toBe('**1 person** makes **99%** of the spend.');
  });

  it('says nothing when spend is even or everyone is in the top list', () => {
    expect(describePeopleSpread({ top: [person(10), person(10)], activeCount: 20, totalUsd: 200 })).toBeNull();
    expect(describePeopleSpread({ top: [person(1)], activeCount: 1, totalUsd: 1 })).toBeNull();
    expect(describePeopleSpread({ top: [], activeCount: 0, totalUsd: 0 })).toBeNull();
  });
});
