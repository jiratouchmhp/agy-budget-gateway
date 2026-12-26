import { describe, expect, it } from 'vitest';
import {
  describeLevelChange,
  describeListPrice,
  describeLongPrompts,
  describeModelShare,
  describePriceSpread,
} from '@agy/shared';

describe('savings findings', () => {
  it('compares effective spend with list price', () => {
    expect(describeListPrice(73, 27)).toBe('Effective spend is **27% below** list price.');
    expect(describeListPrice(0.03, 0)).toBeNull();
    expect(describeListPrice(0, 0)).toBeNull();
  });

  it('names the day a level changed, and only for a clear change', () => {
    const days = [50, 51, 49, 50, 43, 42, 44, 43].map((pct, i) => ({ date: `2026-12-0${i + 1}`, pct }));
    expect(describeLevelChange(days)).toBe('Fell from **50%** to **43%** on December 5.');
    expect(describeLevelChange(days.map((d) => ({ ...d, pct: 45 })))).toBeNull();
    expect(describeLevelChange([{ date: '2026-12-01', pct: null }])).toBeNull();
    expect(describeLevelChange([])).toBeNull();
  });

  it('names the model with more spend than requests', () => {
    const models = [
      { displayName: 'A', requestSharePct: 10.2, spendSharePct: 31.4 },
      { displayName: 'B', requestSharePct: 89.8, spendSharePct: 68.6 },
    ];
    expect(describeModelShare(models)).toBe('**A** accounts for **31%** of spend from **10%** of requests.');
    expect(describeModelShare(models.slice(0, 1))).toBeNull();
    expect(describeModelShare([])).toBeNull();
  });

  it('compares the highest-priced model with the lowest-priced model', () => {
    expect(describePriceSpread([{ displayName: 'A', usdPer1m: 6 }, { displayName: 'B', usdPer1m: 2 }, { displayName: 'C', usdPer1m: 0 }])).toBe(
      '**A** costs **3×** more per token than **B**.',
    );
    expect(describePriceSpread([{ displayName: 'A', usdPer1m: 6 }])).toBeNull();
  });

  it('counts long-context prompts', () => {
    expect(describeLongPrompts(1, 4)).toBe('**1 request** triggered long-context pricing tiers.');
    expect(describeLongPrompts(0, 4)).toBe('4 prompts exceeded 100,000 tokens.');
    expect(describeLongPrompts(0, 0)).toBeNull();
  });
});
