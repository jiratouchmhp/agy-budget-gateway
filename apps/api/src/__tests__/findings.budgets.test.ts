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

describe('the first cap that runs out', () => {
  it('names one team, counts several, and puts the organization first', () => {
    const one = cap({ stopsOn: '2026-12-28' });
    const two = cap({ name: 'Mobile', stopsOn: '2026-12-28' });
    const later = cap({ name: 'Web', stopsOn: '2026-12-30' });
    expect(describeFirstCap([later, one])).toEqual({ tone: 'warn', title: 'Payments will use up its cap on 28 December' });
    expect(describeFirstCap([later, one, two]).title).toBe('Two teams will use up their caps on 28 December');
    expect(describeFirstCap([one, two, cap({ kind: 'unit', stopsOn: '2026-12-28' })]).title).toBe('Three budgets will use up their caps on 28 December');
    expect(describeFirstCap([one, cap({ kind: 'org', stopsOn: '2026-12-28' })]).title).toBe('The organization cap runs out on 28 December');
  });

  it('says what has already happened before what is coming', () => {
    const coming = cap({ name: 'Web', stopsOn: '2026-12-28' });
    expect(describeFirstCap([coming, cap({ status: 'blocked', usedUsd: 101 })])).toEqual({ tone: 'bad', title: 'Payments has used up its cap' });
    expect(describeFirstCap([cap({ status: 'blocked' }), cap({ status: 'blocked' })]).title).toBe('Two teams have used up their caps');
  });

  it('falls back to cheaper models, then to room left', () => {
    expect(describeFirstCap([cap({ cheaperFrom: '2026-12-29' })]).title).toBe('Payments moves to cheaper models on 29 December');
    expect(describeFirstCap([cap({ status: 'downgraded' })]).title).toBe('Payments is on cheaper models now');
    expect(describeFirstCap([cap({ status: 'alert' })]).title).toBe('Payments is close to its cap');
    expect(describeFirstCap([cap({})])).toEqual({ tone: 'good', title: 'No budget is close to its cap' });
    expect(describeFirstCap([cap({ usedUsd: 0.03 })])).toEqual({ tone: 'good', title: 'Plenty of room in every budget' });
  });

  it('leaves out budgets without a cap and budgets paused at zero', () => {
    expect(describeFirstCap([cap({ capUsd: null })])).toEqual({ tone: 'blue', title: 'No monthly caps are set' });
    expect(describeFirstCap([cap({ capUsd: 0, status: 'blocked' })]).title).toBe('Every budget is paused');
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
  it('speaks up only when units are far apart', () => {
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 67 }, { name: 'B', capUsd: 200, usedUsd: 112 }])).toBe('**A** has used **67%** of its cap, B **56%**.');
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 50 }, { name: 'B', capUsd: 100, usedUsd: 0.2 }])).toBe('**A** has used **50%** of its cap, B **under 1%**.');
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 60 }, { name: 'B', capUsd: 100, usedUsd: 55 }])).toBeNull();
    expect(describeBudgetSplit([{ name: 'A', capUsd: 100, usedUsd: 20 }, { name: 'B', capUsd: 100, usedUsd: 0 }])).toBeNull();
    expect(describeBudgetSplit([{ name: 'A', capUsd: null, usedUsd: 90 }, { name: 'B', capUsd: 100, usedUsd: 0 }])).toBeNull();
  });
});
