import { describe, expect, it } from 'vitest';
import {
  describeCapsRunningOut,
  describeChange,
  describeLargestShare,
  describeHomeOutcomes,
  describeSavings,
  describeWaiting,
  describeWeekdayUse,
  findStepUp,
} from '@agy/shared';

const money = (usd: number) => `$${Math.round(usd).toLocaleString('en-US')}`;
const month = (values: number[]) =>
  values.map((totalUsd, i) => ({ date: `2026-12-${String(i + 1).padStart(2, '0')}`, totalUsd }));

describe('home findings', () => {
  it('names the caps projected to be reached first, and those already reached before anything else', () => {
    const rows = [
      { name: 'Payments', usedPct: 72, stopsOn: '2026-12-28' },
      { name: 'Mobile', usedPct: 73, stopsOn: '2026-12-28' },
      { name: 'Research', usedPct: 67, stopsOn: '2026-12-31' },
      { name: 'Web', usedPct: null, stopsOn: null },
    ];
    expect(describeCapsRunningOut(rows)).toBe('**Payments** and **Mobile** are projected to reach their cap on December 28.');
    expect(describeCapsRunningOut([...rows, { name: 'Cloud', usedPct: 101, stopsOn: null }])).toBe(
      '**Cloud** has reached its monthly cap.',
    );
    expect(describeCapsRunningOut(rows.map((r) => ({ ...r, stopsOn: '2026-12-28' })))).toBe(
      '**4 budgets** are projected to reach their cap on December 28.',
    );
    expect(describeCapsRunningOut(rows.map((r) => ({ ...r, stopsOn: '2026-12-28' })), 'business units')).toBe(
      '**4 business units** are projected to reach their cap on December 28.',
    );
    expect(describeCapsRunningOut([rows[3]])).toBeNull();
    expect(describeCapsRunningOut([])).toBeNull();
  });

  it('gives a share only when there is something to compare', () => {
    expect(describeLargestShare([{ name: 'A', usd: 31 }, { name: 'B', usd: 20 }], 100)).toBe('**A** accounts for **31%** of spend.');
    expect(describeLargestShare([{ name: 'A', usd: 99 }, { name: 'B', usd: 1 }], 100)).toBe('**A** accounts for **99%** of spend.');
    expect(describeLargestShare([{ name: 'A', usd: 2 }, { name: 'B', usd: 1 }], 100)).toBeNull();
    expect(describeLargestShare([{ name: 'A', usd: 5 }], 5)).toBeNull();
    expect(describeLargestShare([{ name: 'A', usd: 0 }, { name: 'B', usd: 0 }], 0)).toBeNull();
  });

  it('finds the day daily spend stepped up, and says nothing about ordinary ups and downs', () => {
    const rise = month([50, 60, 55, 10, 12, 60, 58, 61, 63, 900, 950, 400, 420, 980, 940, 1000]);
    expect(findStepUp(rise)).toBe('2026-12-10');
    expect(findStepUp(month([50, 60, 55, 10, 12, 60, 58, 61, 63]))).toBeNull();
    expect(findStepUp(month([1, 100]))).toBeNull();
    expect(findStepUp([])).toBeNull();
    expect(describeChange({ deltaUsd: 14_284, days: rise, wholeMonth: false, money })).toBe(
      '**+$14,284** vs. same period last month. Daily spend increased starting December 10.',
    );
    expect(describeChange({ deltaUsd: -20, days: rise, wholeMonth: true, money })).toBe('**−$20** vs. prior month.');
    expect(describeChange({ deltaUsd: 0, days: rise, wholeMonth: true, money })).toBeNull();
  });

  it('adds up savings', () => {
    expect(describeSavings(5172, 2, money)).toBe('Estimated **$5,172/month** from 2 optimizations.');
    expect(describeSavings(0, 0, money)).toBeNull();
  });

  it('compares weekdays only and needs enough of them', () => {
    const start = Date.parse('2026-09-21T00:00:00Z');
    const days = Array.from({ length: 90 }, (_, i) => new Date(start + i * 86_400_000).toISOString().slice(0, 10));
    const values = days.map((d, i) => ([0, 6].includes(new Date(d).getUTCDay()) ? 9999 : i < 45 ? 100 : 186));
    expect(describeWeekdayUse(days, values)).toBe('Weekday activity is up **86%** since early October.');
    expect(describeWeekdayUse(days, days.map(() => 100))).toBeNull();
    expect(describeWeekdayUse(days, days.map(() => 0))).toBeNull();
    expect(describeWeekdayUse(days.slice(0, 20), values)).toBeNull();
  });

  it('describes results and open items', () => {
    const none = { answered: 0, cheaper: 0, stopped: 0, protected: 0, failed: 0, other: 0 };
    expect(describeHomeOutcomes({ ...none, answered: 8, cheaper: 1, stopped: 4 })).toBe(
      '8 completed, 1 routed to fallback, 4 blocked by budget.',
    );
    expect(describeHomeOutcomes({ ...none, answered: 8 })).toBeNull();
    expect(describeWaiting(62, 11)).toBe('62 open items (**11 urgent**).');
    expect(describeWaiting(1, 0)).toBe('1 open item.');
    expect(describeWaiting(0, 0)).toBeNull();
  });
});
