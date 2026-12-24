import { describe, expect, it } from 'vitest';
import {
  ADMIN_CHANGE_KINDS,
  adminChangeKindOf,
  adminChangeKindPrefixes,
  countDecisionTimes,
  decisionHours,
  describeChangePeople,
  describeDecisionTimes,
  describeFindingKinds,
  describeLimitsPassed,
  describeRecordDays,
  describeRequestResults,
} from '@agy/shared';

const DAYS = ['2026-12-20', '2026-12-21', '2026-12-22'];

describe('records by day', () => {
  it('names the busiest day only when it stands out', () => {
    expect(describeRecordDays(DAYS, [2, 3, 30], 'finding', 'findings')).toBe('Busiest on **22 December**, with 30 findings.');
    expect(describeRecordDays(DAYS, [5, 5, 5], 'finding', 'findings')).toBe('**15 findings** in 3 days.');
    expect(describeRecordDays(DAYS, [10, 10, 11], 'finding', 'findings')).toBe('**31 findings** in 3 days.');
  });
  it('says so when everything came on one day, and nothing when there is nothing', () => {
    expect(describeRecordDays(DAYS, [0, 3, 0], 'finding', 'findings')).toBe('All 3 findings came on **21 December**.');
    expect(describeRecordDays(DAYS, [0, 1, 0], 'finding', 'findings')).toBe('One finding, on **21 December**.');
    expect(describeRecordDays(DAYS, [0, 0, 0], 'finding', 'findings')).toBeNull();
    expect(describeRecordDays([], [], 'finding', 'findings')).toBeNull();
  });
});

describe('small facts', () => {
  it('describes findings', () => {
    expect(describeFindingKinds({ types: [], hiddenCount: 126, blockedCount: 16 })).toContain('**16 blocked**');
    expect(describeFindingKinds({ types: [], hiddenCount: 0, blockedCount: 0 })).toBeNull();
  });
  it('describes limits', () => {
    expect(describeLimitsPassed([{ thresholdPct: 100 }, { thresholdPct: 90 }, { thresholdPct: 70 }])).toBe('**1 of 3** are about a full cap.');
    expect(describeLimitsPassed([{ thresholdPct: 70 }])).toBe('Nobody reached a cap.');
    expect(describeLimitsPassed([])).toBeNull();
  });
  it('counts a budget that has run out as approved', () => {
    expect(describeRequestResults([{ status: 'expired' }, { status: 'approved' }, { status: 'rejected' }, { status: 'pending' }])).toBe('**2 of 3** decisions were a yes.');
    expect(describeRequestResults([{ status: 'pending' }])).toBe('**1** still waiting, none decided yet.');
    expect(describeRequestResults([])).toBeNull();
  });
  it('sorts decisions into steps that add up', () => {
    const at = (h: number) => ({ createdAt: '2026-12-20T00:00:00Z', decidedAt: new Date(Date.parse('2026-12-20T00:00:00Z') + h * 3_600_000).toISOString() });
    const hours = decisionHours([at(0.5), at(1), at(5), at(30), at(100), { createdAt: '2026-12-20T00:00:00Z', decidedAt: null }]);
    expect(countDecisionTimes(hours)).toEqual([1, 1, 1, 1, 1]);
    expect(describeDecisionTimes(hours)).toBe('Half are decided within **5 hours**.');
    expect(describeDecisionTimes([0.5])).toBe('The slowest took **30 minutes**.');
    expect(describeDecisionTimes([])).toBeNull();
  });
  it('names a person only when they made many of the changes', () => {
    expect(describeChangePeople({ total: 1, top: [{ count: 4, name: 'Ada' }] }, 4)).toBe('All by **Ada**.');
    expect(describeChangePeople({ total: 2, top: [{ count: 999, name: 'Ada' }] }, 1000)).toBe('**Ada** made 99% of them.');
    expect(describeChangePeople({ total: 3, top: [{ count: 5, name: 'Ada' }] }, 10)).toBe('**Ada** made 50% of them.');
    expect(describeChangePeople({ total: 6, top: [{ count: 2, name: 'Ada' }] }, 10)).toBe('**6 people** made changes.');
  });
});

describe('kinds of admin changes', () => {
  it('puts every action in one kind', () => {
    expect(['budget.update', 'topup.approved', 'user.create', 'bu.delete', 'idp.sync', 'service_account.create', 'model_credential.rotate', 'soc.view', 'unknown'].map(adminChangeKindOf)).toEqual([
      'budgets', 'budgets', 'people', 'people', 'access', 'access', 'models', 'other', 'other',
    ]);
  });
  it('gives a database the same rule', () => {
    const matches = (action: string, kind: (typeof ADMIN_CHANGE_KINDS)[number]) => {
      const { exclude, prefixes } = adminChangeKindPrefixes(kind);
      return prefixes.some((p) => action.startsWith(p)) !== exclude;
    };
    for (const action of ['budget.update', 'users.bulk_csv_import', 'user.note', 'key.revoke', 'model.sync_gateway', 'maintenance.run']) {
      expect(ADMIN_CHANGE_KINDS.filter((k) => matches(action, k))).toEqual([adminChangeKindOf(action)]);
    }
  });
});
