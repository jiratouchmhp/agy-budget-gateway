import { describe, expect, it } from 'vitest';
import { describeBillShare, describeBudgets, describeVendorMix, monthCloseStep, type CostCentreOutlook } from '@agy/shared';

const row = (name: string, spentUsd: number, likelyUsd: number | null, more: Partial<CostCentreOutlook> = {}): CostCentreOutlook => ({
  name,
  spentUsd,
  budgetUsd: 100,
  likelyUsd,
  runsOutOn: null,
  ...more,
});

describe('chargeback findings', () => {
  it('knows which month-end step comes next', () => {
    expect(monthCloseStep(false, '2026-12-23', '2027-01-01')).toBe('collecting');
    expect(monthCloseStep(false, '2027-01-01', '2027-01-01')).toBe('review');
    expect(monthCloseStep(true, '2027-01-05', '2027-01-01')).toBe('closed');
    expect(monthCloseStep(false, '2027-01-05', null)).toBe('collecting');
  });

  it('says who is over budget and who will be', () => {
    expect(describeBudgets([row('A', 50, 80), row('B', 60, 90), row('C', 10, null)])).toBe('All three are inside budget.');
    expect(describeBudgets([row('A', 50, 80), row('B', 10, null)])).toBe('Both are inside budget.');
    expect(describeBudgets([row('A', 50, 80), row('B', 60, 120, { runsOutOn: '2026-12-30' })])).toBe(
      'Inside budget today. **B** will likely go over on 30 December.',
    );
    expect(describeBudgets([row('A', 50, 130), row('B', 60, 120)])).toBe('Inside budget today. **Two** will likely go over by month end.');
    expect(describeBudgets([row('A', 101, null), row('B', 60, 120)])).toBe('**A** is over budget.');
    expect(describeBudgets([row('A', 1, null, { budgetUsd: null })])).toBeNull();
    expect(describeBudgets([])).toBeNull();
  });

  it('names the largest share and the most spend outside Google', () => {
    expect(describeBillShare([{ name: 'A', usd: 41 }, { name: 'B', usd: 59 }])).toBe('**B** carries 59%.');
    expect(describeBillShare([{ name: 'A', usd: 0.03 }])).toBeNull();
    const google = { provider: 'google', usd: 42 };
    expect(describeVendorMix([{ name: 'A', totalUsd: 100, vendors: [google, { provider: 'openai', usd: 58 }] }, { name: 'B', totalUsd: 42, vendors: [google] }])).toBe(
      '**A** spends the most outside Google: 58%.',
    );
    expect(describeVendorMix([{ name: 'B', totalUsd: 42, vendors: [google] }])).toBe('All spend is on Google models.');
    expect(describeVendorMix([{ name: 'A', totalUsd: 100, vendors: [{ provider: 'google', usd: 60 }, { provider: 'openai', usd: 40 }] }, { name: 'Small', totalUsd: 1, vendors: [{ provider: 'openai', usd: 1 }] }])).toBe('**40%** is spent outside Google.');
    expect(describeVendorMix([])).toBeNull();
  });
});
