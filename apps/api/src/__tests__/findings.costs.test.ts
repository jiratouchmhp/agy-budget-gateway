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
    expect(describeTokenCost(tokens(t))).toBe('Output accounts for **13% of tokens** but **49% of spend**.');
    expect(describeTokenCost(tokens({ ...t, outputCostUsd: 14, inputCostUsd: 78 }))).toBeNull();
    expect(describeTokenCost(tokens({ ...t, totalTokens: 0 }))).toBeNull();
  });

  it('name the largest app and provider', () => {
    expect(describeApps([{ label: 'VS Code', value: 1 }, { label: 'JetBrains', value: 3 }])).toBe('**75%** of spend comes from **JetBrains**.');
    expect(describeApps([{ label: 'VS Code', value: 1 }])).toBe('All spend comes from **VS Code**.');
    expect(describeApps([])).toBeNull();
    expect(describeVendors([{ label: 'Google', value: 57 }, { label: 'xAI', value: 43 }])).toBe(
      '2 active providers; **Google** accounts for **57%** of spend.',
    );
    expect(describeVendors([{ label: 'Google', value: 999 }, { label: 'xAI', value: 1 }])).toBe(
      '2 active providers; **Google** accounts for **99%** of spend.',
    );
    expect(describeVendors([{ label: 'Google', value: 57 }, { label: 'xAI', value: 0 }])).toBe('All spend is with **Google**.');
  });

  it('find the working hours, also where the reader is and over midnight', () => {
    const office = week((d, h) => (d < 5 && h >= 1 && h < 11 ? 10 : 0));
    expect(describeWorkHours(office, 'UTC')).toBe('Peak hours: **01:00–10:00 UTC**. Weekends are quiet.');
    expect(describeWorkHours(office, 'UTC', { offsetHours: 7, place: 'Bangkok' })).toBe(
      'Peak hours: 01:00–10:00 UTC (**08:00–17:00 Bangkok**). Weekends are quiet.',
    );
    expect(describeWorkHours(office, 'UTC', null, false)).toBe('Peak hours: **01:00–10:00 UTC**.');
    expect(describeWorkHours(week((_, h) => (h === 23 || h === 0 ? 10 : 0)), 'Asia/Ho_Chi_Minh')).toBe(
      'Peak hours: **23:00–01:00 Ho Chi Minh**.',
    );
    expect(describeWorkHours(week(() => 10), 'UTC')).toBeNull();
    expect(describeWorkHours(week((d, h) => (d === 0 && h === 0 ? 13 : 0)), 'UTC')).toBeNull();
  });

  it('say how much the highest spenders account for', () => {
    const top = Array.from({ length: 12 }, (_, i) => ({ userId: String(i), displayName: 'A person', spendUsd: 6 }));
    expect(describeTopSpenders({ top, activeCount: 1197, totalUsd: 100 })).toBe(
      'The top **12 of 1,197** active users account for **72%** of spend.',
    );
    expect(describeTopSpenders({ top: [{ userId: '0', displayName: 'A', spendUsd: 999 }], activeCount: 4, totalUsd: 1000 })).toBe(
      'The top spender accounts for **99%** of total spend.',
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
    ).toBe('The top **2 of 207** active users account for **83%** of spend.');
    expect(describeTopSpenders({ top: top.slice(0, 1), activeCount: 1, totalUsd: 6 })).toBeNull();
    expect(describeWhoUsedIt([{ label: 'Engineering', value: 12 }, { label: 'Pilot', value: 1 }], 13)).toBe('**Engineering** sent 12 of 13 requests.');
    expect(describeWhoUsedIt([{ label: 'Engineering', value: 13 }], 13)).toBe('**Engineering** sent all 13 requests.');
  });

  it('describe results without hiding requests that did not complete on the requested model', () => {
    expect(describeRequestOutcomes(outcomes({ answered: [93], cheaper: [5], failed: [2] }))).toBe(
      '**93% completed on the requested model**. 5 routed to a fallback model.',
    );
    expect(describeRequestOutcomes(outcomes({ answered: [999], stopped: [1] }))).toBe(
      '**Over 99% completed on the requested model**. 1 blocked by budget limits.',
    );
    expect(describeRequestOutcomes(outcomes({ answered: [3] }))).toBe('All 3 requests **completed on the requested model**.');
    expect(describeRequestOutcomes(outcomes({}))).toBeNull();
  });

  it('describe latency and tools', () => {
    expect(describeSpeed([3600, null, 3700, 3800])).toBe('Median response time is **3.7 s**.');
    expect(describeSpeed([null])).toBeNull();
    expect(describeSlowestStep([{ label: 'Model response', value: 920 }, { label: 'Budget check', value: 5 }], 1000)).toBe(
      '**Model response** accounted for **92%** of total latency.',
    );
    expect(describeToolMix([{ label: 'Files', value: 3 }, { label: 'Terminal', value: 1 }])).toBe(
      '**Files** accounts for **75%** of tool calls.',
    );
    expect(describeToolMix([])).toBeNull();
    expect(describeToolFailureCount(232, 3494)).toBe('**7% failed**: 232 of 3,494.');
    expect(describeToolFailureCount(1, 3494)).toBe('**Under 1% failed**: 1 of 3,494.');
    expect(describeToolFailureCount(0, 1)).toBe('1 tool call succeeded (0 failures).');
    expect(describeSlowTools([{ label: 'query', ms: 2367 }])).toBe('The slowest 5% of **query** calls exceed **2.4 s**.');
    expect(describeSlowTools([])).toBeNull();
  });
});
