import { describe, expect, it } from 'vitest';
import {
  describeDeviceVersions,
  describeExtraAccess,
  describeKeyExpiry,
  describeLastSeen,
  describeReviewsLeft,
  describeTokenExpiry,
  describeWorkloadBudgets,
  type AccessSummary,
} from '@agy/shared';

const role = (name: AccessSummary['roles'][number]['role'], count: number) => ({ role: name, count, people: [] });
const weeks = (...counts: number[]) =>
  ['This week', '28 Dec', '4 Jan', '11 Jan', '18 Jan', 'Later'].map((label, i) => ({ label, count: counts[i] ?? 0 }));
const seen = (day: number, week: number, month: number, older: number): AccessSummary['devicesByLastSeen'] => [
  { lastSeen: 'day', count: day },
  { lastSeen: 'week', count: week },
  { lastSeen: 'month', count: month },
  { lastSeen: 'older', count: older },
];

describe('findings on Identity and access', () => {
  it('says how many people have more access', () => {
    expect(describeExtraAccess([role('org_admin', 1), role('team_manager', 7), role('developer', 1205)])).toBe(
      '**8 people**. The other 1,205 only see their own use.',
    );
    expect(describeExtraAccess([role('org_admin', 1)])).toBe('**1 person**, and nobody else has an account yet.');
    expect(describeExtraAccess([role('developer', 3)])).toBe('Everyone only sees their own use.');
    expect(describeExtraAccess([])).toBeNull();
  });

  it('says when keys run out', () => {
    expect(describeKeyExpiry(weeks(1, 0, 0, 8, 4), 0)).toBe('**1 key** expires this week, 12 more from 11 Jan.');
    expect(describeKeyExpiry(weeks(0, 0, 2), 0)).toBe('**2 keys** expire soon, the first in the week of 4 Jan.');
    expect(describeKeyExpiry(weeks(0, 0, 0, 0, 0, 5), 0)).toBe('No key expires in the next 5 weeks.');
    expect(describeKeyExpiry(weeks(), 2)).toBe('**2 keys** without an end date.');
    expect(describeKeyExpiry(weeks(), 0)).toBeNull();
    expect(describeKeyExpiry([], 0)).toBeNull();
  });

  it('describes laptops', () => {
    expect(describeDeviceVersions([{ version: '1.1.0', count: 9 }, { version: '1.0.4', count: 3 }])).toBe(
      '**75%** run version 1.1.0.',
    );
    expect(describeDeviceVersions([{ version: '1.2.0', count: 999 }, { version: '1.1.0', count: 1 }])).toBe(
      '**99%** run version 1.2.0.',
    );
    expect(describeDeviceVersions([{ version: '1.1.0', count: 9 }])).toBe('All run version **1.1.0**.');
    expect(describeDeviceVersions([{ version: '', count: 2 }])).toBeNull();
    expect(describeLastSeen(seen(5, 5, 2, 0))).toBe('**10 of 12** were used in the last 7 days.');
    expect(describeLastSeen(seen(5, 5, 2, 1))).toBe('**1 laptop** not seen for more than 30 days.');
    expect(describeLastSeen(seen(5, 5, 0, 0))).toBe('All were used in the last 7 days.');
    expect(describeLastSeen([])).toBeNull();
  });

  it('names the workload closest to its budget', () => {
    const build = { name: 'build', spentUsd: 84.6, capUsd: 100 };
    expect(describeWorkloadBudgets([build, { name: 'docs', spentUsd: 90, capUsd: 1000 }])).toBe(
      '**build** is closest, with 84% used.',
    );
    expect(describeWorkloadBudgets([{ ...build, spentUsd: 100 }])).toBe('**build** has used all of its budget.');
    expect(describeWorkloadBudgets([{ ...build, spentUsd: 0 }])).toBe('Nothing spent this month.');
    expect(describeWorkloadBudgets([{ ...build, capUsd: 0 }])).toBeNull();
  });

  it('describes tokens and reviews', () => {
    expect(describeTokenExpiry([{ daysLeft: 6 }, { daysLeft: null }])).toBe('**1 token** runs out within 30 days.');
    expect(describeTokenExpiry([{ daysLeft: 80 }, { daysLeft: null }])).toBe('**1 token** has no end date.');
    expect(describeTokenExpiry([{ daysLeft: 80 }])).toBe('None run out within 30 days.');
    expect(describeTokenExpiry([])).toBeNull();
    expect(describeReviewsLeft([{ waiting: 3 }, { waiting: 0 }])).toBe('**3 people** still to check.');
    expect(describeReviewsLeft([{ waiting: 0 }])).toBe('Every decision is made.');
    expect(describeReviewsLeft([])).toBeNull();
  });
});
