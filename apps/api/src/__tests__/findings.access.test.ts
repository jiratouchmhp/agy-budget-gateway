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
  it('says how many users have elevated roles', () => {
    expect(describeExtraAccess([role('org_admin', 1), role('team_manager', 7), role('developer', 1205)])).toBe(
      '**8 users** with elevated roles; 1,205 have self-service access only.',
    );
    expect(describeExtraAccess([role('org_admin', 1)])).toBe(
      '**1 user** with elevated roles (no standard developer accounts yet).',
    );
    expect(describeExtraAccess([role('developer', 3)])).toBe('All users have standard self-service access.');
    expect(describeExtraAccess([])).toBeNull();
  });

  it('says when keys expire', () => {
    expect(describeKeyExpiry(weeks(1, 0, 0, 8, 4), 0)).toBe(
      '**1 key** expires this week; 12 more starting the week of 11 Jan.',
    );
    expect(describeKeyExpiry(weeks(0, 0, 2), 0)).toBe('**2 keys** expire in upcoming weeks, starting 4 Jan.');
    expect(describeKeyExpiry(weeks(0, 0, 0, 0, 0, 5), 0)).toBe('No keys expire in the next 5 weeks.');
    expect(describeKeyExpiry(weeks(), 2)).toBe('**2 keys** have no expiration date.');
    expect(describeKeyExpiry(weeks(), 0)).toBeNull();
    expect(describeKeyExpiry([], 0)).toBeNull();
  });

  it('describes devices', () => {
    expect(describeDeviceVersions([{ version: '1.1.0', count: 9 }, { version: '1.0.4', count: 3 }])).toBe(
      '**75%** of devices run version **1.1.0**.',
    );
    expect(describeDeviceVersions([{ version: '1.2.0', count: 999 }, { version: '1.1.0', count: 1 }])).toBe(
      '**99%** of devices run version **1.2.0**.',
    );
    expect(describeDeviceVersions([{ version: '1.1.0', count: 9 }])).toBe('All devices run version **1.1.0**.');
    expect(describeDeviceVersions([{ version: '', count: 2 }])).toBeNull();
    expect(describeLastSeen(seen(5, 5, 2, 0))).toBe('**10 of 12** devices were active in the last 7 days.');
    expect(describeLastSeen(seen(5, 5, 2, 1))).toBe('**1 device** has not connected in over 30 days.');
    expect(describeLastSeen(seen(5, 5, 0, 0))).toBe('All devices were active in the last 7 days.');
    expect(describeLastSeen([])).toBeNull();
  });

  it('names the workload with the highest budget utilization', () => {
    const build = { name: 'build', spentUsd: 84.6, capUsd: 100 };
    expect(describeWorkloadBudgets([build, { name: 'docs', spentUsd: 90, capUsd: 1000 }])).toBe(
      '**build** has the highest utilization at **84%** of its cap.',
    );
    expect(describeWorkloadBudgets([{ ...build, spentUsd: 100 }])).toBe('**build** has reached its monthly cap.');
    expect(describeWorkloadBudgets([{ ...build, spentUsd: 0 }])).toBe('No workload spend recorded this month.');
    expect(describeWorkloadBudgets([{ ...build, capUsd: 0 }])).toBeNull();
  });

  it('describes tokens and reviews', () => {
    expect(describeTokenExpiry([{ daysLeft: 6 }, { daysLeft: null }])).toBe('**1 token** expires within 30 days.');
    expect(describeTokenExpiry([{ daysLeft: 80 }, { daysLeft: null }])).toBe('**1 token** has no expiration date.');
    expect(describeTokenExpiry([{ daysLeft: 80 }])).toBe('No tokens expire within 30 days.');
    expect(describeTokenExpiry([])).toBeNull();
    expect(describeReviewsLeft([{ waiting: 3 }, { waiting: 0 }])).toBe('**3 users** pending access review.');
    expect(describeReviewsLeft([{ waiting: 0 }])).toBe('All access reviews are complete.');
    expect(describeReviewsLeft([])).toBeNull();
  });
});
