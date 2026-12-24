import { describe, expect, it } from 'vitest';
import { describeBudgetLimits, describeCaughtFindings, peopleByLimit } from '@agy/shared';

const RULE = { alertPct1: 70, downgradePct: 90, hardStopPct: 100 };
/** People by how much of their cap they used. */
const group = (used: Record<number, number>, peopleWithoutCap = 0) => {
  const peopleByUsedPct = Array.from({ length: 101 }, (_, i) => used[i] ?? 0);
  return { peopleByUsedPct, peopleWithoutCap, people: peopleByUsedPct.reduce((a, b) => a + b, 0) + peopleWithoutCap };
};

describe('findings about guardrails', () => {
  it('counts everybody exactly once, whatever the limits', () => {
    const data = group({ 0: 1000, 69: 5, 70: 2, 89: 1, 90: 3, 99: 1, 100: 4 }, 7);
    expect(peopleByLimit(data, RULE)).toEqual({ fine: 1012, told: 3, cheaper: 4, stopped: 4 });
    for (const rule of [RULE, { alertPct1: 1, downgradePct: 1, hardStopPct: 1 }, { alertPct1: 70, downgradePct: 100, hardStopPct: 100 }]) {
      const c = peopleByLimit(data, rule);
      expect(c.fine + c.told + c.cheaper + c.stopped).toBe(data.people);
    }
  });

  it('says how many people are past a limit', () => {
    expect(describeBudgetLimits(group({ 10: 1196, 75: 2, 92: 1, 100: 1 }), RULE)).toBe('**4 people** past a limit today, 1,196 below.');
    expect(describeBudgetLimits(group({ 10: 6, 75: 2 }, 1188), RULE)).toBe('**2 people** past a limit today, 6 below, 1,188 without a personal cap.');
    expect(describeBudgetLimits(group({ 10: 5 }), RULE)).toBe('All **5 people** are below every limit.');
    expect(describeBudgetLimits(group({ 0: 1 }), RULE)).toBe('The only person so far is below every limit.');
    expect(describeBudgetLimits(group({}, 3), RULE)).toBe('Nobody has a personal cap yet.');
    expect(describeBudgetLimits(group({}), RULE)).toBeNull();
  });

  it('says what was caught', () => {
    const caught = (hiddenCount: number, blockedCount: number) => describeCaughtFindings({ days: ['2026-12-21', '2026-12-22'], types: [], hiddenCount, blockedCount });
    expect(caught(127, 17)).toBe('**144** in 2 days. 127 hidden before the model saw them, 17 blocked.');
    expect(caught(1, 0)).toBe('**1** in 2 days. All were hidden before the model saw them.');
    expect(caught(0, 2)).toBe('**2** in 2 days. All were blocked.');
    expect(caught(0, 0)).toBeNull();
  });
});
