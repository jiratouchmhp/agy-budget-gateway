import type { UnitEconomicsDailyPoint, WhatIfBaseline } from '@agy/shared';

export interface Plan {
  shiftPct: number;
  targetModelId: string;
  cachePct: number;
  reasoningPct: number;
  capOn: boolean;
  capUsd: number;
}

export type PresetId = 'balanced' | 'stronger' | 'cache';

export function pickDefaultEconomyTargetId(baseline: WhatIfBaseline): string {
  const candidates = [...(baseline.targetEconomyModels ?? [])].sort(
    (a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m,
  );
  return candidates[0]?.modelId ?? baseline.models[0]?.modelId ?? '';
}

export function firstPlan(baseline: WhatIfBaseline): Plan {
  return {
    shiftPct: 30,
    targetModelId: pickDefaultEconomyTargetId(baseline),
    cachePct: Math.min(85, Math.max(Math.round(baseline.currentCacheHitRatePct), 70)),
    reasoningPct: 20,
    capOn: false,
    capUsd: 150,
  };
}

/** The settings of a preset. The model and an unused cap amount stay as they are. */
export function presetPlan(id: PresetId | 'reset', baseline: WhatIfBaseline): Partial<Plan> {
  const today = Math.round(baseline.currentCacheHitRatePct);
  switch (id) {
    case 'balanced':
      return { shiftPct: 35, cachePct: Math.max(70, today), reasoningPct: 25, capOn: false };
    case 'stronger':
      return { shiftPct: 60, cachePct: 80, reasoningPct: 40, capOn: true, capUsd: 125 };
    case 'cache':
      return { shiftPct: 0, cachePct: 80, reasoningPct: 15, capOn: false };
    default:
      return { shiftPct: 0, cachePct: today, reasoningPct: 0, capOn: false };
  }
}

export function matchingPreset(plan: Plan, baseline: WhatIfBaseline): PresetId | '' {
  const same = (id: PresetId) => Object.entries(presetPlan(id, baseline)).every(([k, v]) => plan[k as keyof Plan] === v);
  return (['balanced', 'stronger', 'cache'] as const).find(same) ?? '';
}

/**
 * How a month of 30 days adds up, from tomorrow on. Each day gets the share that its weekday had so far, so weekends
 * are flatter, and the last value is exactly 1. With less than two weeks of use every day counts the same.
 */
export function monthShape(daily: readonly UnitEconomicsDailyPoint[], today: string): { days: string[]; share: number[] } {
  const sum = new Array<number>(7).fill(0);
  const count = new Array<number>(7).fill(0);
  const past = daily.filter((d) => d.date < today);
  for (const d of past) {
    const w = new Date(`${d.date}T00:00:00Z`).getUTCDay();
    sum[w] += d.totalUsd;
    count[w] += 1;
  }
  const known = past.filter((d) => d.totalUsd > 0).length >= 14 && count.every((n) => n > 0);
  const first = Date.parse(`${today}T00:00:00Z`);
  const days = Array.from({ length: 30 }, (_, i) => new Date(first + (i + 1) * 86_400_000).toISOString().slice(0, 10));
  const weights = days.map((d) => {
    const w = new Date(`${d}T00:00:00Z`).getUTCDay();
    return known ? sum[w] / count[w] : 1;
  });
  const total = weights.reduce((a, b) => a + b, 0);
  let run = 0;
  const share = weights.map((w) => (run += w) / total);
  share[share.length - 1] = 1;
  return { days, share };
}
