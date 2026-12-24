import { describe, expect, it } from 'vitest';
import {
  describeApps,
  describeRequestOutcomes,
  describeSlowestStep,
  describeSlowTools,
  describeSpeed,
  describeTokenCost,
  describeToolFailureCount,
  describeToolMix,
  describeTopSpenders,
  describeVendors,
  describeWhoUsedIt,
  describeWorkHours,
  type OutcomeSeries,
  type TokenCostBreakdown,
} from '@agy/shared';

const tokens = (t: Partial<TokenCostBreakdown>) => t as TokenCostBreakdown;
const outcomes = (o: Partial<OutcomeSeries>): OutcomeSeries => ({
  keys: ['2026-12-01'], answered: [0], cheaper: [0], stopped: [0], protected: [0], failed: [0], other: [0], p50Ms: [null], p95Ms: [null], ...o,
});
const week = (at: (day: number, hour: number) => number) =>
  Array.from({ length: 7 }, (_, d) => Array.from({ length: 24 }, (_, h) => at(d, h)));

describe('Findings on Costs', () => {
  it('compare tokens with cost only when they differ clearly', () => {
    const t = { totalTokens: 1000, outputTokens: 130, thinkingTokens: 10, uncachedInputTokens: 860, totalUsd: 100, outputCostUsd: 49, thinkingCostUsd: 8, inputCostUsd: 43 };
    expect(describeTokenCost(tokens(t))).toBe('Output is **13% of tokens** but **49% of the bill**.');
    expect(describeTokenCost(tokens({ ...t, outputCostUsd: 14, inputCostUsd: 78 }))).toBeNull();
    expect(describeTokenCost(tokens({ ...t, totalTokens: 0 }))).toBeNull();
  });

  it('name the largest app and vendor', () => {
    expect(describeApps([{ label: 'VS Code', value: 1 }, { label: 'JetBrains', value: 3 }])).toBe('**75%** of the spend comes from **JetBrains**.');
    expect(describeApps([{ label: 'VS Code', value: 1 }])).toBe('All of the spend comes from **VS Code**.');
    expect(describeApps([])).toBeNull();
    expect(describeVendors([{ label: 'Google', value: 57 }, { label: 'xAI', value: 43 }])).toBe('Two vendors, one bill. **Google** is 57%.');
    expect(describeVendors([{ label: 'Google', value: 999 }, { label: 'xAI', value: 1 }])).toBe('Two vendors, one bill. **Google** is 99%.');
    expect(describeVendors([{ label: 'Google', value: 57 }, { label: 'xAI', value: 0 }])).toBe('All of the spend is with **Google**.');
  });

  it('find the working hours, also where the reader is and over midnight', () => {
    const office = week((d, h) => (d < 5 && h >= 1 && h < 11 ? 10 : 0));
    expect(describeWorkHours(office, 'UTC')).toBe('Busiest from **01:00 to 10:00** UTC. Quiet at weekends.');
    expect(describeWorkHours(office, 'UTC', { offsetHours: 7, place: 'Bangkok' })).toBe(
      'Busiest from 01:00 to 10:00 UTC, which is **08:00 to 17:00 in Bangkok**. Quiet at weekends.',
    );
    expect(describeWorkHours(office, 'UTC', null, false)).toBe('Busiest from **01:00 to 10:00** UTC.');
    expect(describeWorkHours(week((_, h) => (h === 23 || h === 0 ? 10 : 0)), 'Asia/Ho_Chi_Minh')).toBe('Busiest from **23:00 to 01:00** Ho Chi Minh.');
    expect(describeWorkHours(week(() => 10), 'UTC')).toBeNull();
    expect(describeWorkHours(week((d, h) => (d === 0 && h === 0 ? 13 : 0)), 'UTC')).toBeNull();
  });

  it('say how much the highest spenders make up', () => {
    const top = Array.from({ length: 12 }, (_, i) => ({ userId: String(i), displayName: 'A person', spendUsd: 6 }));
    expect(describeTopSpenders({ top, activeCount: 1197, totalUsd: 100 })).toBe('The top 12 of 1,197 people with spend make up **72% of the spend**.');
    expect(describeTopSpenders({ top: [{ userId: '0', displayName: 'A', spendUsd: 999 }], activeCount: 4, totalUsd: 1000 })).toBe(
      'The highest spender makes up **99% of the spend**.',
    );
    expect(
      describeTopSpenders({
        bins: [
          { fromUsd: 1, toUsd: 10, count: 205 },
          { fromUsd: 10, toUsd: 100, count: 0 },
          { fromUsd: 100, toUsd: 1500, count: 2 },
        ],
        top: [
          { userId: '1', displayName: 'A', spendUsd: 1200 },
          { userId: '2', displayName: 'B', spendUsd: 800 },
          { userId: '3', displayName: 'C', spendUsd: 9 },
        ],
        activeCount: 207,
        totalUsd: 2400,
      }),
    ).toBe('The top 2 of 207 people with spend make up **83% of the spend**.');
    expect(describeTopSpenders({ top: top.slice(0, 1), activeCount: 1, totalUsd: 6 })).toBeNull();
    expect(describeWhoUsedIt([{ label: 'Engineering', value: 12 }, { label: 'Pilot', value: 1 }], 13)).toBe('**Engineering** sent 12 of 13 requests.');
    expect(describeWhoUsedIt([{ label: 'Engineering', value: 13 }], 13)).toBe('**Engineering** sent all 13 requests.');
  });

  it('describe results without hiding the ones that were not answered', () => {
    expect(describeRequestOutcomes(outcomes({ answered: [93], cheaper: [5], failed: [2] }))).toBe('**93% answered as asked**. 5 moved to a cheaper model.');
    expect(describeRequestOutcomes(outcomes({ answered: [999], stopped: [1] }))).toBe('**Over 99% answered as asked**. 1 stopped by a budget or rule.');
    expect(describeRequestOutcomes(outcomes({ answered: [3] }))).toBe('All 3 requests were **answered as asked**.');
    expect(describeRequestOutcomes(outcomes({}))).toBeNull();
  });

  it('describe speed and tools', () => {
    expect(describeSpeed([3600, null, 3700, 3800])).toBe('On most days, half the answers arrive within **3.7 s**.');
    expect(describeSpeed([null])).toBeNull();
    expect(describeSlowestStep([{ label: 'Model response', value: 920 }, { label: 'Budget check', value: 5 }], 1000)).toBe('**Model response** took 92% of the time.');
    expect(describeToolMix([{ label: 'Files', value: 3 }, { label: 'Terminal', value: 1 }])).toBe('**Files** leads with 75% of the calls.');
    expect(describeToolMix([])).toBeNull();
    expect(describeToolFailureCount(232, 3494)).toBe('**7% failed**: 232 of 3,494.');
    expect(describeToolFailureCount(1, 3494)).toBe('**Under 1% failed**: 1 of 3,494.');
    expect(describeToolFailureCount(0, 1)).toBe('The only tool call worked.');
    expect(describeSlowTools([{ label: 'query', ms: 2367 }])).toBe('1 in 20 calls to **query** takes longer than 2.4 s.');
    expect(describeSlowTools([])).toBeNull();
  });
});
