import { describe, expect, it } from 'vitest';
import { describeBudgetSplit, describeFirstCap, willGoOver, type CapForecast } from '@agy/shared';

const cap = (over: Partial<CapForecast>): CapForecast => ({
  name: 'Payments',
  kind: 'team',
  status: 'healthy',
  capUsd: 100,
  usedUsd: 60,
  projectedEndUsd: 80,
  cheaperFrom: null,
  stopsOn: null,
  ...over,
});

describe('the first cap expected to be reached', () => {
  it('names one team, counts several, and puts the organization first', () => {
    const one = cap({ stopsOn: '2026-12-28' });
    const two = cap({ name: 'Mobile', stopsOn: '2026-12-28' });
    const later = cap({ name: 'Web', stopsOn: '2026-12-30' });
    expect(describeFirstCap([later, one])).toEqual({ tone: 'warn', title: 'Payments projected to reach its cap on December 28' });
    expect(describeFirstCap([later, one, two]).title).toBe('2 teams projected to reach their caps on December 28');
    expect(describeFirstCap([one, two, cap({ kind: 'unit', stopsOn: '2026-12-28' })]).title).toBe(
      '3 budgets projected to reach their caps on December 28',
    );
    expect(describeFirstCap([one, cap({ kind: 'org', stopsOn: '2026-12-28' })]).title).toBe(
      'Organization budget projected to reach its cap on December 28',
    );
  });

  it('says what has already happened before what is coming', () => {
    const coming = cap({ name: 'Web', stopsOn: '2026-12-28' });
    expect(describeFirstCap([coming, cap({ status: 'blocked', usedUsd: 101 })])).toEqual({
      tone: 'bad',
      title: 'Payments has reached its monthly cap',
    });
    expect(describeFirstCap([cap({ status: 'blocked' }), cap({ status: 'blocked' })]).title).toBe('2 teams have reached their monthly caps');
    expect(describeFirstCap([cap({ kind: 'unit', status: 'blocked' }), cap({ kind: 'unit', status: 'blocked' })]).title).toBe(
      '2 business units have reached their monthly caps',
    );
  });

  it('falls back to fallback models, then to utilization headroom', () => {
    expect(describeFirstCap([cap({ cheaperFrom: '2026-12-29' })]).title).toBe(
      'Payments projected to switch to fallback models on December 29',
    );
    expect(describeFirstCap([cap({ status: 'downgraded' })]).title).toBe('Payments is using fallback models');
    expect(describeFirstCap([cap({ status: 'alert' })]).title).toBe('Payments is nearing its monthly cap');
    expect(describeFirstCap([cap({})])).toEqual({ tone: 'good', title: 'All budgets are within normal thresholds' });
    expect(describeFirstCap([cap({ usedUsd: 0.03 })])).toEqual({ tone: 'good', title: 'All budgets are below 50% utilization' });
  });

  it('leaves out budgets without a cap and budgets paused at zero', () => {
    expect(describeFirstCap([cap({ capUsd: null })])).toEqual({ tone: 'blue', title: 'No monthly budget caps configured' });
    expect(describeFirstCap([cap({ capUsd: 0, status: 'blocked' })]).title).toBe('All budgets are paused ($0 cap)');
    expect(describeFirstCap([cap({ capUsd: 0, status: 'blocked' }), cap({ usedUsd: 1 })]).tone).toBe('good');
  });
});

describe('will go over', () => {
  it('follows the date, the likely month end and what is already spent', () => {
    expect(willGoOver(cap({ stopsOn: '2026-12-28' }))).toBe(true);
    expect(willGoOver(cap({ projectedEndUsd: 100.5 }))).toBe(true);
    expect(willGoOver(cap({ usedUsd: 101, projectedEndUsd: null }))).toBe(true);
    expect(willGoOver(cap({ projectedEndUsd: 100 }))).toBe(false);
    expect(willGoOver(cap({ capUsd: null, projectedEndUsd: 500 }))).toBe(false);
  });
});

describe('how the budget is split', () => {
  it('speaks up only when business units are far apart', () => {
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 67 }, { name: 'B', capUsd: 200, usedUsd: 112 }])).toBe(
      '**A** is at **67%** of cap, compared with **56%** for B.',
    );
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 50 }, { name: 'B', capUsd: 100, usedUsd: 0.2 }])).toBe(
      '**A** is at **50%** of cap, compared with **under 1%** for B.',
    );
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 60 }, { name: 'B', capUsd: 100, usedUsd: 55 }])).toBeNull();
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 20 }, { name: 'B', capUsd: 100, usedUsd: 0 }])).toBeNull();
    expect(describeBudgetSplit([{ name: 'A', capUsd: null, usedUsd: 90 }, { name: 'B', capUsd: 100, usedUsd: 0 }])).toBeNull();
  });
});
