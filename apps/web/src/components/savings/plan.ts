import {
  simulateWhatIfScenario,
  type BulkApplyBudgetInput,
  type FinOpsAnomaly,
  type RunawayBurstEvent,
  type ScopeType,
  type UnitEconomicsDailyPoint,
  type WhatIfBaseline,
  type WhatIfScenarioResult,
} from '@agy/shared';
import type { EnrichedCommitmentPool } from '../../api/client';

/** Planner caps only lower higher limits by default so nobody is raised unexpectedly. */
export const DEFAULT_CAP_ONLY_LOWER = true;

export interface Plan {
  shiftPct: number;
  targetModelId: string;
  cachePct: number;
  reasoningPct: number;
  capOn: boolean;
  capUsd: number;
  /** When true (default), applying the cap only lowers limits above it. */
  onlyLower?: boolean;
}

export type PresetId = 'balanced' | 'stronger' | 'cache';
export type ScenarioSlotId = 'A' | 'B' | 'C';

export interface SavedScenario {
  slot: ScenarioSlotId;
  name: string;
  plan: Plan;
  color: string;
}

export const SCENARIO_SLOTS: ReadonlyArray<{ slot: ScenarioSlotId; color: string; fallbackName: string }> = [
  { slot: 'A', color: 'var(--viz-1)', fallbackName: 'Scenario A' },
  { slot: 'B', color: 'var(--viz-2)', fallbackName: 'Scenario B' },
  { slot: 'C', color: 'var(--viz-3)', fallbackName: 'Scenario C' },
];

export const SHIFT_GRID_STEPS = [0, 25, 50, 75, 100] as const;
export const CACHE_GRID_STEPS = [20, 40, 60, 75, 90] as const;
export const MAX_SLIDER_SHIFT_PCT = 80;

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
    onlyLower: DEFAULT_CAP_ONLY_LOWER,
  };
}

export type BulkCapApplyPayload = BulkApplyBudgetInput & {
  monthlyUsdLimit: number;
  dailyCapMode: 'keep';
  downgradePct: number;
  hardStopPct: 100;
  dryRun: boolean;
  onlyLower: boolean;
};

/** Builds the bulk monthly cap request, defaulting to lowering limits only. */
export function buildBulkCapApplyPayload(params: {
  targetKind: 'bu' | 'team' | 'user';
  targetId: string;
  monthlyUsdLimit: number;
  downgradePct: number;
  dryRun: boolean;
  onlyLower?: boolean;
}): BulkCapApplyPayload {
  const id = params.targetId.trim();
  const downgradePct = Math.max(50, Math.min(100, Math.round(params.downgradePct || 90)));
  if (!Number.isFinite(params.monthlyUsdLimit) || params.monthlyUsdLimit < 0) {
    throw new Error('Monthly limit per user must be zero or a positive number.');
  }
  if (!id) {
    throw new Error('Select a business unit or team.');
  }
  return {
    ...(params.targetKind === 'bu'
      ? { buId: id }
      : params.targetKind === 'team'
        ? { teamId: id }
        : { userIds: [id] }),
    monthlyUsdLimit: params.monthlyUsdLimit,
    dailyCapMode: 'keep',
    downgradePct,
    hardStopPct: 100,
    dryRun: params.dryRun,
    onlyLower: params.onlyLower ?? DEFAULT_CAP_ONLY_LOWER,
  };
}

function formatPeopleCount(count: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(count) ? count : 0));
  return `${safe.toLocaleString('en-US')} ${safe === 1 ? 'person' : 'people'}`;
}

/** Summarizes how many people change when applying a simulated monthly limit. */
export function formatCapApplySummary(params: {
  affectedCount: number;
  skippedLowerCount: number;
  onlyLower: boolean;
}): string {
  const affected = Math.max(0, Math.floor(Number.isFinite(params.affectedCount) ? params.affectedCount : 0));
  const skipped = Math.max(0, Math.floor(Number.isFinite(params.skippedLowerCount) ? params.skippedLowerCount : 0));
  if (!params.onlyLower) {
    return `Updates limits for ${formatPeopleCount(affected)}.`;
  }
  const stayVerb = skipped === 1 ? 'stays' : 'stay';
  if (skipped > 0) {
    if (affected === 0) {
      return `No limits change; ${formatPeopleCount(skipped)} already below this cap ${stayVerb} unchanged.`;
    }
    return `Lowers limits for ${formatPeopleCount(affected)}; ${formatPeopleCount(skipped)} already below this cap ${stayVerb} unchanged.`;
  }
  if (affected === 0) {
    return 'No limits change in this scope.';
  }
  return `Lowers limits for ${formatPeopleCount(affected)}.`;
}

/** Counts preview rows whose current capped monthly limit would increase. */
export function countRaisedSampleUsers(
  sampleUsers: ReadonlyArray<{
    currentMonthlyUncapped: boolean;
    currentMonthlyUsdLimit: number;
    nextMonthlyUsdLimit: number;
  }>,
): number {
  let raised = 0;
  for (const user of sampleUsers) {
    if (!user.currentMonthlyUncapped && user.currentMonthlyUsdLimit < user.nextMonthlyUsdLimit) {
      raised += 1;
    }
  }
  return raised;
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

/** Evaluates a UI planner configuration using the shared what-if simulator. */
export function evaluatePlan(baseline: WhatIfBaseline, plan: Plan): WhatIfScenarioResult {
  const currentCacheRounded = Math.round(baseline.currentCacheHitRatePct);
  return simulateWhatIfScenario(baseline, {
    frontierShiftPct: plan.shiftPct,
    targetEconomyModelId: plan.targetModelId,
    // At or below today's level nothing changes. Without this, models under the average would still count as savings.
    targetCacheHitPct: plan.cachePct > currentCacheRounded ? plan.cachePct : 0,
    thinkingReductionPct: plan.reasoningPct,
    simulatedUserMonthlyCapUsd: plan.capOn ? plan.capUsd : null,
  });
}

export function defaultScenarioName(slot: ScenarioSlotId, plan: Plan, baseline: WhatIfBaseline): string {
  const preset = matchingPreset(plan, baseline);
  if (preset === 'cache') return 'Conservative';
  if (preset === 'balanced') return 'Balanced';
  if (preset === 'stronger') return 'Aggressive';
  return SCENARIO_SLOTS.find((s) => s.slot === slot)?.fallbackName ?? `Scenario ${slot}`;
}

/** Builds three real preset scenarios (Conservative / Balanced / Aggressive) for instant side-by-side comparison. */
export function buildPresetScenarios(baseline: WhatIfBaseline, targetModelId: string, capUsd: number): SavedScenario[] {
  const make = (slot: ScenarioSlotId, name: string, preset: PresetId): SavedScenario => {
    const color = SCENARIO_SLOTS.find((s) => s.slot === slot)?.color ?? 'var(--viz-1)';
    const base: Plan = {
      shiftPct: 0,
      targetModelId: targetModelId || pickDefaultEconomyTargetId(baseline),
      cachePct: Math.round(baseline.currentCacheHitRatePct),
      reasoningPct: 0,
      capOn: false,
      capUsd,
      onlyLower: DEFAULT_CAP_ONLY_LOWER,
    };
    return {
      slot,
      name,
      color,
      plan: { ...base, ...presetPlan(preset, baseline) },
    };
  };
  return [
    make('A', 'Conservative', 'cache'),
    make('B', 'Balanced', 'balanced'),
    make('C', 'Aggressive', 'stronger'),
  ];
}

export interface SensitivityCellResult {
  shiftPct: number;
  cachePct: number;
  cappedShiftPct: number;
  result: WhatIfScenarioResult;
}

/** Evaluates the 5x5 Frontier-to-Economy Shift % x Cache Hit Target % sensitivity grid over real baseline telemetry. */
export function buildSensitivityMatrix(baseline: WhatIfBaseline, plan: Plan): {
  cells: SensitivityCellResult[];
  best: SensitivityCellResult | null;
  maxSavingsUsd: number;
} {
  const cells: SensitivityCellResult[] = [];
  let best: SensitivityCellResult | null = null;
  let maxSavingsUsd = 0;

  for (const shiftPct of SHIFT_GRID_STEPS) {
    for (const cachePct of CACHE_GRID_STEPS) {
      const result = evaluatePlan(baseline, {
        ...plan,
        shiftPct,
        cachePct,
      });
      const entry: SensitivityCellResult = {
        shiftPct,
        cachePct,
        cappedShiftPct: Math.min(MAX_SLIDER_SHIFT_PCT, shiftPct),
        result,
      };
      cells.push(entry);
      if (result.monthlySavingsUsd > maxSavingsUsd) {
        maxSavingsUsd = result.monthlySavingsUsd;
      }
      if (!best || result.monthlySavingsUsd > best.result.monthlySavingsUsd) {
        best = entry;
      }
    }
  }

  return { cells, best, maxSavingsUsd };
}

export interface PoolBreakevenSummary {
  commitmentId: string;
  name: string;
  commitmentType: EnrichedCommitmentPool['commitmentType'];
  provider: string;
  discountPct: number;
  monthlyCommitmentUsd: number;
  breakevenUtilizationPct: number;
  breakevenSpendUsd: number;
  currentUtilizationPct: number;
  simulatedUtilizationPct: number;
  currentNetSavingsUsd: number;
  simulatedNetSavingsUsd: number;
  simulatedIdleUsd: number;
}

export interface CommitmentBreakevenAnalysis {
  activePoolsCount: number;
  totalCommitmentUsd: number;
  weightedDiscountPct: number;
  breakevenUtilizationPct: number;
  breakevenSpendUsd: number;
  currentRunRateUsd: number;
  simulatedRunRateUsd: number;
  currentUtilizationPct: number;
  simulatedUtilizationPct: number;
  currentNetSavingsUsd: number;
  simulatedNetSavingsUsd: number;
  simulatedIdleUsd: number;
  simulatedOverageUsd: number;
  status: 'optimal' | 'under_committed_headroom' | 'below_breakeven';
  scopeNote: string | null;
  pools: PoolBreakevenSummary[];
}

/**
 * Compares current and simulated monthly run-rates against active CUD/GSU commitment pools.
 * Under a discount rate `d`, breakeven utilization is `(1 - d) * 100%`, and net commitment
 * savings vs on-demand equals `min(spend, commit) - commit * (1 - d)`.
 */
export function computeCommitmentBreakeven(
  pools: readonly EnrichedCommitmentPool[],
  baselineMonthlyUsd: number,
  simulatedMonthlyUsd: number,
  scopeType: ScopeType,
): CommitmentBreakevenAnalysis | null {
  const active = pools.filter((p) => p.status === 'active' && p.monthlyCommitmentUsd > 0);
  if (active.length === 0) return null;

  const totalCommitmentUsd = active.reduce((s, p) => s + p.monthlyCommitmentUsd, 0);
  if (totalCommitmentUsd <= 0) return null;

  const weightedDiscountSum = active.reduce(
    (s, p) => s + p.monthlyCommitmentUsd * Math.max(0, Math.min(100, p.discountPct ?? 0)),
    0,
  );
  const weightedDiscountPct = weightedDiscountSum / totalCommitmentUsd;
  const discountFrac = weightedDiscountPct / 100;
  const breakevenUtilizationPct = Number(((1 - discountFrac) * 100).toFixed(1));
  const breakevenSpendUsd = totalCommitmentUsd * (1 - discountFrac);

  const planDeltaUsd = Math.max(0, baselineMonthlyUsd - simulatedMonthlyUsd);
  const totalRealizedPoolsUsd = active.reduce((s, p) => s + Math.max(0, p.realizedSpendUsd ?? 0), 0);

  // Commitment pools are org-wide contracts. At org scope compare directly to org run-rate;
  // at narrower scopes anchor to org realized pace (or scope run-rate if higher) and apply this scope's savings delta.
  const currentRunRateUsd =
    scopeType === 'org'
      ? Math.max(0, baselineMonthlyUsd)
      : Math.max(totalRealizedPoolsUsd, Math.max(0, baselineMonthlyUsd));
  const simulatedRunRateUsd =
    scopeType === 'org'
      ? Math.max(0, simulatedMonthlyUsd)
      : Math.max(0, currentRunRateUsd - planDeltaUsd);

  const currentUtilizationPct = (currentRunRateUsd / totalCommitmentUsd) * 100;
  const simulatedUtilizationPct = (simulatedRunRateUsd / totalCommitmentUsd) * 100;

  const netSavingsFor = (spend: number, commit: number, dFrac: number) =>
    Math.min(Math.max(0, spend), commit) - commit * (1 - dFrac);

  const currentNetSavingsUsd = netSavingsFor(currentRunRateUsd, totalCommitmentUsd, discountFrac);
  const simulatedNetSavingsUsd = netSavingsFor(simulatedRunRateUsd, totalCommitmentUsd, discountFrac);
  const simulatedIdleUsd = Math.max(0, totalCommitmentUsd - simulatedRunRateUsd);
  const simulatedOverageUsd = Math.max(0, simulatedRunRateUsd - totalCommitmentUsd);

  const retentionRatio = currentRunRateUsd > 0 ? simulatedRunRateUsd / currentRunRateUsd : 1;

  const poolSummaries: PoolBreakevenSummary[] = active.map((p) => {
    const dPct = Math.max(0, Math.min(100, p.discountPct ?? 0));
    const dF = dPct / 100;
    const poolCommit = p.monthlyCommitmentUsd;
    const poolCurrent =
      totalRealizedPoolsUsd > 0
        ? Math.max(0, p.realizedSpendUsd ?? 0) * (currentRunRateUsd / totalRealizedPoolsUsd)
        : currentRunRateUsd * (poolCommit / totalCommitmentUsd);
    const poolSim = poolCurrent * retentionRatio;
    return {
      commitmentId: p.commitmentId,
      name: p.name,
      commitmentType: p.commitmentType,
      provider: p.provider,
      discountPct: dPct,
      monthlyCommitmentUsd: poolCommit,
      breakevenUtilizationPct: Number(((1 - dF) * 100).toFixed(1)),
      breakevenSpendUsd: poolCommit * (1 - dF),
      currentUtilizationPct: poolCommit > 0 ? (poolCurrent / poolCommit) * 100 : 0,
      simulatedUtilizationPct: poolCommit > 0 ? (poolSim / poolCommit) * 100 : 0,
      currentNetSavingsUsd: netSavingsFor(poolCurrent, poolCommit, dF),
      simulatedNetSavingsUsd: netSavingsFor(poolSim, poolCommit, dF),
      simulatedIdleUsd: Math.max(0, poolCommit - poolSim),
    };
  });

  const status: CommitmentBreakevenAnalysis['status'] =
    simulatedUtilizationPct >= 99.5
      ? 'optimal'
      : simulatedUtilizationPct >= breakevenUtilizationPct
        ? 'under_committed_headroom'
        : 'below_breakeven';

  const scopeNote =
    scopeType === 'org'
      ? null
      : 'Commitment pools apply organization-wide; showing organization pace adjusted for this scope’s simulated savings.';

  return {
    activePoolsCount: active.length,
    totalCommitmentUsd,
    weightedDiscountPct: Number(weightedDiscountPct.toFixed(1)),
    breakevenUtilizationPct,
    breakevenSpendUsd,
    currentRunRateUsd,
    simulatedRunRateUsd,
    currentUtilizationPct: Number(currentUtilizationPct.toFixed(1)),
    simulatedUtilizationPct: Number(simulatedUtilizationPct.toFixed(1)),
    currentNetSavingsUsd,
    simulatedNetSavingsUsd,
    simulatedIdleUsd,
    simulatedOverageUsd,
    status,
    scopeNote,
    pools: poolSummaries,
  };
}

/** Computes Pearson correlation coefficient `r` across paired finite samples (null if fewer than 3 or zero variance). */
export function computePearsonCorrelation(
  xs: ReadonlyArray<number | null>,
  ys: ReadonlyArray<number | null>,
): { r: number; sampleSize: number } | null {
  const pairs: Array<[number, number]> = [];
  const len = Math.min(xs.length, ys.length);
  for (let i = 0; i < len; i++) {
    const x = xs[i];
    const y = ys[i];
    if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
      pairs.push([x, y]);
    }
  }
  if (pairs.length < 3) return null;
  const n = pairs.length;
  const meanX = pairs.reduce((s, [x]) => s + x, 0) / n;
  const meanY = pairs.reduce((s, [, y]) => s + y, 0) / n;
  let cov = 0;
  let varX = 0;
  let varY = 0;
  for (const [x, y] of pairs) {
    const dx = x - meanX;
    const dy = y - meanY;
    cov += dx * dy;
    varX += dx * dx;
    varY += dy * dy;
  }
  const denom = Math.sqrt(varX * varY);
  if (denom <= 1e-12) return null;
  const r = Math.max(-1, Math.min(1, cov / denom));
  return { r: Number(r.toFixed(2)), sampleSize: n };
}

/** Converts an ISO timestamp or YYYY-MM-DD date into a `YYYY-MM-DD` key in the organization timezone. */
export function isoToDateKeyInTz(isoOrDate: string | null | undefined, timeZone?: string): string | null {
  if (!isoOrDate) return null;
  const trimmed = isoOrDate.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      timeZone: timeZone || 'UTC',
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    const day = parts.find((p) => p.type === 'day')?.value;
    if (y && m && day) return `${y}-${m}-${day}`;
  } catch {
    // Fall back to UTC below.
  }
  return d.toISOString().slice(0, 10);
}

/** Extracts the calendar date (`YYYY-MM-DD`) of a FinOps anomaly in the organization timezone. */
export function anomalyDateKey(anomaly: FinOpsAnomaly, timeZone?: string): string | null {
  if (anomaly.detailJson) {
    try {
      const parsed = JSON.parse(anomaly.detailJson) as {
        date?: unknown;
        dayBucket?: unknown;
        hourBucket?: unknown;
      };
      if (typeof parsed.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date)) {
        return parsed.date;
      }
      if (typeof parsed.dayBucket === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.dayBucket)) {
        return parsed.dayBucket;
      }
      if (typeof parsed.hourBucket === 'string') {
        const key = isoToDateKeyInTz(parsed.hourBucket, timeZone);
        if (key) return key;
      }
    } catch {
      // Fall back to detectedAt below.
    }
  }
  return isoToDateKeyInTz(anomaly.detectedAt, timeZone);
}

export interface TimelineSpikeDay {
  date: string;
  dayIndex: number;
  dailySpendUsd: number;
  severity: 'critical' | 'warning' | 'burst';
  anomalies: FinOpsAnomaly[];
  bursts: RunawayBurstEvent[];
  primaryAnomaly: FinOpsAnomaly | null;
  primaryBurst: RunawayBurstEvent | null;
  sampleTraceId: string | null;
  eventCount: number;
}

/** Maps anomalies and runaway bursts onto the daily spend series and builds a 7-day trailing baseline. */
export function buildSpendTimelineData(
  daily: readonly UnitEconomicsDailyPoint[],
  anomalies: readonly FinOpsAnomaly[],
  bursts: readonly RunawayBurstEvent[],
  timeZone?: string,
): {
  spendValues: number[];
  rollingBaseline: Array<number | null>;
  spikeDays: TimelineSpikeDay[];
} {
  const spendValues = daily.map((d) => Math.max(0, d.totalUsd));
  const rollingBaseline: Array<number | null> = daily.map((_, i) => {
    if (daily.length < 3 || i === 0) return null;
    const window = daily.slice(Math.max(0, i - 7), i);
    if (window.length === 0) return null;
    const avg = window.reduce((s, d) => s + Math.max(0, d.totalUsd), 0) / window.length;
    return Number(avg.toFixed(4));
  });

  const indexByDate = new Map<string, number>();
  daily.forEach((d, idx) => indexByDate.set(d.date, idx));

  const anomaliesByIdx = new Map<number, FinOpsAnomaly[]>();
  for (const a of anomalies) {
    if (a.status === 'false_positive') continue;
    const key = anomalyDateKey(a, timeZone);
    if (!key) continue;
    const idx = indexByDate.get(key);
    if (idx === undefined) continue;
    const list = anomaliesByIdx.get(idx) ?? [];
    list.push(a);
    anomaliesByIdx.set(idx, list);
  }

  const burstsByIdx = new Map<number, RunawayBurstEvent[]>();
  for (const b of bursts) {
    const key = isoToDateKeyInTz(b.hourIso, timeZone);
    if (!key) continue;
    const idx = indexByDate.get(key);
    if (idx === undefined) continue;
    const list = burstsByIdx.get(idx) ?? [];
    list.push(b);
    burstsByIdx.set(idx, list);
  }

  const flaggedIndices = Array.from(new Set([...anomaliesByIdx.keys(), ...burstsByIdx.keys()])).sort(
    (a, b) => a - b,
  );

  const spikeDays: TimelineSpikeDay[] = flaggedIndices.map((dayIndex) => {
    const dayAnoms = [...(anomaliesByIdx.get(dayIndex) ?? [])].sort((a, b) => {
      const sevRank = (s: FinOpsAnomaly['severity']) => (s === 'critical' ? 2 : 1);
      return sevRank(b.severity) - sevRank(a.severity) || b.observedUsd - a.observedUsd;
    });
    const dayBursts = [...(burstsByIdx.get(dayIndex) ?? [])].sort((a, b) => b.spendUsd - a.spendUsd);

    const hasCritical = dayAnoms.some((a) => a.severity === 'critical');
    const hasWarning = dayAnoms.length > 0;
    const severity: TimelineSpikeDay['severity'] = hasCritical
      ? 'critical'
      : hasWarning
        ? 'warning'
        : 'burst';

    const primaryAnomaly = dayAnoms[0] ?? null;
    const primaryBurst = dayBursts[0] ?? null;
    const sampleTraceId = dayBursts.find((b) => Boolean(b.sampleTraceId))?.sampleTraceId ?? null;

    return {
      date: daily[dayIndex].date,
      dayIndex,
      dailySpendUsd: spendValues[dayIndex],
      severity,
      anomalies: dayAnoms,
      bursts: dayBursts,
      primaryAnomaly,
      primaryBurst,
      sampleTraceId,
      eventCount: dayAnoms.length + dayBursts.length,
    };
  });

  return { spendValues, rollingBaseline, spikeDays };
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
