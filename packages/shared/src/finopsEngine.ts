/**
 * Pure deterministic FinOps for AI Coding Tools calculation engine.
 *
 * Shared across the Control Plane API and Admin Console UI so Efficiency KPIs,
 * Pareto Spend Concentration, Variance Attribution, Deterministic Optimization
 * Playbooks, Interactive What-If Modeling, and FOCUS 1.2 exports produce
 * identical, zero-mock results backed strictly by live telemetry.
 */

import {
  DEFAULT_MODEL_PRICING_MAP,
  getDefaultModelPricing,
  resolveModelAlias,
} from './pricing.js';
import type {
  DeveloperCoachingSummary,
  DeveloperCoachingTip,
  DisplayCurrency,
  EffortTier,
  FinOpsRecommendation,
  Focus12Record,
  ModelCatalogEntry,
  ModelEfficiencyRow,
  ParetoCurvePoint,
  RunawayBurstEvent,
  ScopeType,
  SpendConcentrationSummary,
  SpendDriverItem,
  StatisticalForecast,
  WhatIfBaseline,
  WhatIfScenarioInput,
  WhatIfScenarioResult,
} from './types.js';

/** Neutralizes spreadsheet formula injection (`=`, `+`, `-`, `@`, leading tab/CR) and RFC-4180 quotes. */
export function escapeFinOpsCsvCell(raw: string | number | null | undefined): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/**
 * Extracts requested Antigravity reasoning effort tier from the raw `requested_model`
 * identifier before canonical alias normalization (works retroactively on historical BigQuery rows).
 */
export function extractEffortTier(requestedModel: string | null | undefined): EffortTier {
  const lower = (requestedModel ?? '').trim().toLowerCase();
  if (!lower) return 'default';
  if (/(?:^|[-_/])xhigh(?:$|[-_/])/.test(lower)) return 'xhigh';
  if (/(?:^|[-_/])high(?:$|[-_/])/.test(lower) || lower.endsWith('-thinking')) return 'high';
  if (/(?:^|[-_/])medium(?:$|[-_/])/.test(lower)) return 'medium';
  if (/(?:^|[-_/])low(?:$|[-_/])/.test(lower)) return 'low';
  return 'default';
}

export const EFFORT_TIER_LABELS: Record<EffortTier, string> = {
  xhigh: 'XHigh Reasoning',
  high: 'High Reasoning',
  medium: 'Medium (Balanced)',
  low: 'Low Effort',
  default: 'Standard / Default',
};

/**
 * Computes missed prompt cache savings (USD) when a model or scope sits below `cacheTargetPct`.
 * Returns 0 when already at or above target or when input tokens are zero.
 */
export function computeMissedCacheOpportunityUsd(params: {
  modelId: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheTargetPct: number;
  pricingEntry?: Pick<ModelCatalogEntry, 'inputUsdPer1m' | 'cachedInputUsdPer1m'> | null;
}): number {
  const totalInput = Math.max(0, params.uncachedInputTokens) + Math.max(0, params.cachedInputTokens);
  if (totalInput <= 0) return 0;

  const targetFrac = Math.max(0.1, Math.min(0.95, params.cacheTargetPct / 100));
  const currentFrac = Math.max(0, params.cachedInputTokens) / totalInput;
  if (currentFrac >= targetFrac) return 0;

  const resolved = resolveModelAlias(params.modelId);
  const pricing = params.pricingEntry ?? getDefaultModelPricing(resolved) ?? {
    inputUsdPer1m: 2.0,
    cachedInputUsdPer1m: 0.2,
  };
  const spreadPer1m = Math.max(0, pricing.inputUsdPer1m - pricing.cachedInputUsdPer1m);
  if (spreadPer1m <= 0) return 0;

  const additionalCacheableTokens = totalInput * (targetFrac - currentFrac);
  const savingsUsd = (additionalCacheableTokens * spreadPer1m) / 1_000_000;
  return Number(Math.max(0, savingsUsd).toFixed(4));
}

/**
 * Computes Pareto spend concentration (`Top 10%`, `Top 20%`, Gini coefficient, P50/P90,
 * outlier threshold & 11-point Pareto curve) over active user spend values.
 * Runs in O(n log n) and returns a bounded 11-point curve that scales cleanly to 50,000+ users.
 */
export function computeSpendConcentration(activeUserSpendsUsd: readonly number[]): SpendConcentrationSummary {
  const positive = activeUserSpendsUsd
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => b - a); // Descending (highest spenders first)

  const n = positive.length;
  if (n === 0) {
    return {
      activeUsersCount: 0,
      top10PctUserCount: 0,
      top10PctSpendShare: 0,
      top20PctUserCount: 0,
      top20PctSpendShare: 0,
      giniCoefficient: 0,
      medianUserSpendUsd: 0,
      p90UserSpendUsd: 0,
      outlierThresholdUsd: 25,
      outlierUsersCount: 0,
      paretoCurve: [
        { userPct: 0, spendPct: 0 },
        { userPct: 100, spendPct: 0 },
      ],
    };
  }

  const totalSpend = positive.reduce((s, v) => s + v, 0);
  const top10Count = Math.max(1, Math.ceil(n * 0.1));
  const top20Count = Math.max(1, Math.ceil(n * 0.2));
  const top10Sum = positive.slice(0, top10Count).reduce((s, v) => s + v, 0);
  const top20Sum = positive.slice(0, top20Count).reduce((s, v) => s + v, 0);

  // Ascending copy for percentile & Gini math
  const asc = [...positive].reverse();
  const median =
    n % 2 === 1 ? asc[Math.floor(n / 2)] : (asc[n / 2 - 1] + asc[n / 2]) / 2;
  const p90Idx = Math.min(n - 1, Math.floor(n * 0.9));
  const p90 = asc[p90Idx];

  // Gini coefficient: sum((2i - n - 1) * x_i) / (n * sum(x_i)) for 1-indexed sorted ascending values
  let giniNum = 0;
  for (let i = 0; i < n; i += 1) {
    giniNum += (2 * (i + 1) - n - 1) * asc[i];
  }
  const gini = totalSpend > 0 ? Math.max(0, Math.min(1, giniNum / (n * totalSpend))) : 0;

  const outlierThresholdUsd = Number(Math.max(25, median * 3).toFixed(2));
  const outlierUsersCount = positive.filter((v) => v >= outlierThresholdUsd).length;

  // Bounded 11-point Pareto curve: top k% of engineers -> cumulative % of spend
  const paretoCurve: ParetoCurvePoint[] = [{ userPct: 0, spendPct: 0 }];
  for (let pct = 10; pct <= 100; pct += 10) {
    const count = Math.min(n, Math.max(1, Math.round((n * pct) / 100)));
    const cumSum = positive.slice(0, count).reduce((s, v) => s + v, 0);
    paretoCurve.push({
      userPct: pct,
      spendPct: totalSpend > 0 ? Number(((cumSum / totalSpend) * 100).toFixed(1)) : 0,
    });
  }

  return {
    activeUsersCount: n,
    top10PctUserCount: top10Count,
    top10PctSpendShare: totalSpend > 0 ? Number(((top10Sum / totalSpend) * 100).toFixed(1)) : 0,
    top20PctUserCount: top20Count,
    top20PctSpendShare: totalSpend > 0 ? Number(((top20Sum / totalSpend) * 100).toFixed(1)) : 0,
    giniCoefficient: Number(gini.toFixed(2)),
    medianUserSpendUsd: Number(median.toFixed(2)),
    p90UserSpendUsd: Number(p90.toFixed(2)),
    outlierThresholdUsd,
    outlierUsersCount,
    paretoCurve,
  };
}

/**
 * Computes top period-over-period spend variance drivers sorted by largest positive delta first.
 */
export function computeSpendDrivers(
  currentMap: ReadonlyMap<string, { label: string; subtitle?: string | null; usd: number }>,
  previousMap: ReadonlyMap<string, number>,
  limit = 5,
): SpendDriverItem[] {
  const keys = new Set<string>([...currentMap.keys(), ...previousMap.keys()]);
  const drivers: SpendDriverItem[] = [];
  for (const id of keys) {
    const cur = currentMap.get(id);
    const currentUsd = cur?.usd ?? 0;
    const previousUsd = previousMap.get(id) ?? 0;
    if (currentUsd <= 0 && previousUsd <= 0) continue;
    const deltaUsd = currentUsd - previousUsd;
    const deltaPct =
      previousUsd > 0 ? Number(((deltaUsd / previousUsd) * 100).toFixed(1)) : null;
    drivers.push({
      id,
      label: cur?.label ?? id,
      subtitle: cur?.subtitle ?? null,
      currentUsd: Number(currentUsd.toFixed(4)),
      previousUsd: Number(previousUsd.toFixed(4)),
      deltaUsd: Number(deltaUsd.toFixed(4)),
      deltaPct,
    });
  }
  return drivers
    .sort((a, b) => b.deltaUsd - a.deltaUsd || b.currentUsd - a.currentUsd)
    .slice(0, limit);
}

export interface RecommendationContext {
  scopeType: ScopeType;
  scopeId: string;
  scopeName: string;
  monthlyMultiplier: number;
  cacheTargetPct: number;
  totalUsd: number;
  totalRequests: number;
  cacheHitRatePct: number;
  missedCacheOpportunityUsd: number;
  thinkingTaxUsd: number;
  thinkingCostSharePct: number;
  longContextCliffRequests: number;
  longContextCliffUsd: number;
  modelEfficiency: readonly ModelEfficiencyRow[];
  runawayBursts: readonly RunawayBurstEvent[];
  underUtilizedScopes: ReadonlyArray<{
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    allocatedUsd: number;
    utilizationPct: number;
  }>;
  chronicTopUpScopes: ReadonlyArray<{
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    approvedCount: number;
    avgRequestedUsd: number;
  }>;
  idlePhase1KeysCount: number;
  displayCurrency?: DisplayCurrency;
  exchangeRateToUsd?: number;
}

const REC_CURRENCY_SYMBOLS: Record<DisplayCurrency, string> = {
  USD: '$',
  THB: '฿',
  SGD: 'S$',
  IDR: 'Rp',
  JPY: '¥',
  AUD: 'A$',
};

function formatRecommendationMoney(
  usd: number,
  currency: DisplayCurrency = 'USD',
  exchangeRateToUsd = 1,
  decimals = 0,
): string {
  const safeUsd = Number.isFinite(usd) ? usd : 0;
  if (!currency || currency === 'USD') {
    return `$${safeUsd.toFixed(decimals)}`;
  }
  const rate =
    Number.isFinite(exchangeRateToUsd) && exchangeRateToUsd > 0 ? exchangeRateToUsd : 1;
  const converted = safeUsd * rate;
  const sym = REC_CURRENCY_SYMBOLS[currency] ?? `${currency} `;
  const resolvedDecimals =
    currency === 'JPY' || currency === 'IDR'
      ? 0
      : currency === 'THB'
        ? Math.abs(converted) >= 100 || Math.abs(converted) === 0
          ? 0
          : decimals
        : decimals;
  const formatted = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: resolvedDecimals,
    maximumFractionDigits: resolvedDecimals,
  }).format(Math.abs(converted));
  return `${converted < 0 ? '-' : ''}${sym}${formatted}`;
}

/**
 * Deterministic 7-rule FinOps optimization engine backed strictly by real telemetry.
 * Emits zero speculative recommendations when spend/requests are zero.
 */
export function generateFinOpsRecommendations(
  ctx: RecommendationContext,
): FinOpsRecommendation[] {
  const recs: FinOpsRecommendation[] = [];
  const mult = Math.max(1, ctx.monthlyMultiplier);
  const displayCurrency: DisplayCurrency = ctx.displayCurrency ?? 'USD';
  const exchangeRateToUsd = ctx.exchangeRateToUsd ?? 1;
  const fmtMoney = (usd: number, decimals = 0) =>
    formatRecommendationMoney(usd, displayCurrency, exchangeRateToUsd, decimals);

  // Rule 1: Frontier model over-provisioning (high spend share vs low request share)
  const heavyFrontier = ctx.modelEfficiency.find(
    (m) =>
      (m.tier === 'frontier' || m.tier === 'pro') &&
      m.spendSharePct >= 35 &&
      m.totalUsd >= 1 &&
      (m.spendToVolumeRatio >= 1.6 || m.tier === 'frontier'),
  );
  if (heavyFrontier && ctx.totalUsd > 0) {
    // Switching 40% of heavy frontier/pro traffic to gemini-4-hydrogen saves ~62% of shifted spend
    const workhorse = DEFAULT_MODEL_PRICING_MAP['gemini-4-hydrogen'];
    const currentPricing = getDefaultModelPricing(heavyFrontier.modelId);
    const rateRatio =
      currentPricing && currentPricing.outputUsdPer1m > 0
        ? Math.max(0.25, 1 - workhorse.outputUsdPer1m / currentPricing.outputUsdPer1m)
        : 0.55;
    const estMonthly = Number((heavyFrontier.totalUsd * 0.4 * rateRatio * mult).toFixed(2));
    if (estMonthly >= 1) {
      recs.push({
        id: `rec-model-routing-${heavyFrontier.modelId}`,
        category: 'model_routing',
        severity: estMonthly >= 50 || heavyFrontier.spendSharePct >= 60 ? 'high' : 'medium',
        title: `Right-size ${heavyFrontier.displayName} routing (${heavyFrontier.spendSharePct.toFixed(0)}% of spend)`,
        detail: `${heavyFrontier.displayName} drives ${heavyFrontier.spendSharePct.toFixed(0)}% of spend from ${heavyFrontier.requestSharePct.toFixed(0)}% of requests (${heavyFrontier.spendToVolumeRatio.toFixed(1)}× spend-to-volume ratio). Steering 40% of routine tasks to Gemini 4 Hydrogen via per-scope allowlists or MDM defaults saves ~${fmtMoney(estMonthly, 0)}/mo.`,
        estimatedMonthlySavingsUsd: estMonthly,
        scopeType: ctx.scopeType,
        scopeId: ctx.scopeId,
        scopeName: ctx.scopeName,
        actionLabel: 'Model in Simulator',
        actionTarget: 'simulator',
      });
    }
  }

  // Rule 2: Missed prompt cache opportunity
  const monthlyCacheOpp = Number((ctx.missedCacheOpportunityUsd * mult).toFixed(2));
  if (
    ctx.totalRequests >= 5 &&
    ctx.cacheHitRatePct < ctx.cacheTargetPct - 10 &&
    monthlyCacheOpp >= 1
  ) {
    recs.push({
      id: `rec-prompt-cache-${ctx.scopeId}`,
      category: 'prompt_cache',
      severity: monthlyCacheOpp >= 40 || ctx.cacheHitRatePct < 30 ? 'high' : 'medium',
      title: `Prompt cache hit is ${ctx.cacheHitRatePct.toFixed(0)}% vs ${ctx.cacheTargetPct}% target`,
      detail: `Raising cache hit rate toward ${ctx.cacheTargetPct}% (keeping stable system prompts and avoiding unnecessary context resets across agent loops) recovers an estimated ${fmtMoney(monthlyCacheOpp, 0)}/mo in uncached input spend.`,
      estimatedMonthlySavingsUsd: monthlyCacheOpp,
      scopeType: ctx.scopeType,
      scopeId: ctx.scopeId,
      scopeName: ctx.scopeName,
      actionLabel: 'Simulate Cache Lift',
      actionTarget: 'simulator',
    });
  }

  // Rule 3: Reasoning / Thinking Token Tax
  const monthlyThinking = Number((ctx.thinkingTaxUsd * mult).toFixed(2));
  if (ctx.thinkingCostSharePct >= 40 && monthlyThinking >= 2) {
    const estSave = Number((monthlyThinking * 0.35).toFixed(2));
    recs.push({
      id: `rec-thinking-tax-${ctx.scopeId}`,
      category: 'thinking_tax',
      severity: ctx.thinkingCostSharePct >= 55 ? 'high' : 'medium',
      title: `Hidden reasoning tokens account for ${ctx.thinkingCostSharePct.toFixed(0)}% of output spend`,
      detail: `Standardizing routine edits on medium effort instead of high/xhigh reasoning trims ~35% of hidden thinking tokens (estimated ${fmtMoney(estSave, 0)}/mo savings) without reducing final code quality.`,
      estimatedMonthlySavingsUsd: estSave,
      scopeType: ctx.scopeType,
      scopeId: ctx.scopeId,
      scopeName: ctx.scopeName,
      actionLabel: 'Simulate Effort Shift',
      actionTarget: 'simulator',
    });
  }

  // Rule 4: Long-context pricing cliff exposure
  if (ctx.longContextCliffRequests > 0 && ctx.longContextCliffUsd >= 0.5) {
    const monthlyCliff = Number((ctx.longContextCliffUsd * mult).toFixed(2));
    recs.push({
      id: `rec-long-context-${ctx.scopeId}`,
      category: 'long_context',
      severity: monthlyCliff >= 25 ? 'high' : 'medium',
      title: `${ctx.longContextCliffRequests} request${ctx.longContextCliffRequests === 1 ? '' : 's'} crossed long-context pricing cliffs`,
      detail: `Prompts exceeding model long-context thresholds incur 2×–5× token multipliers (${fmtMoney(ctx.longContextCliffUsd, 2)} in window). Encourage compacting workspace threads or switching long-context tasks to Gemini 4 (1M flat tier).`,
      estimatedMonthlySavingsUsd: Number((monthlyCliff * 0.5).toFixed(2)),
      scopeType: ctx.scopeType,
      scopeId: ctx.scopeId,
      scopeName: ctx.scopeName,
      actionLabel: 'Inspect Audit Logs',
      actionTarget: 'audit_logs',
    });
  }

  // Rule 5: Runaway agentic loop bursts detected
  if (ctx.runawayBursts.length > 0) {
    const topBurst = ctx.runawayBursts[0];
    recs.push({
      id: `rec-runaway-${topBurst.userId}-${topBurst.hourIso}`,
      category: 'model_routing',
      severity: 'high',
      title: `Runaway burst detected for ${topBurst.displayName} (${fmtMoney(topBurst.spendUsd, 2)} in 1 hr)`,
      detail: `${topBurst.requestCount} requests in a single hour on ${topBurst.topModel} (avg ${Math.round(topBurst.avgInputTokens / 1000)}k input tok). Set a daily cap or TPM/RPM ceiling to stop unattended agent loops.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: 'team',
      scopeId: topBurst.teamId,
      scopeName: topBurst.teamName,
      actionLabel: 'Review Cap Policy',
      actionTarget: 'policy_drawer',
    });
  }

  // Rule 6: Chronic Top-Up Friction
  for (const chronic of ctx.chronicTopUpScopes.slice(0, 2)) {
    recs.push({
      id: `rec-chronic-topup-${chronic.scopeId}`,
      category: 'chronic_topups',
      severity: 'medium',
      title: `${chronic.scopeName} needed ${chronic.approvedCount} approved top-ups in 30 days`,
      detail: `Average approved top-up is +${fmtMoney(chronic.avgRequestedUsd, 0)}. Consider raising the base monthly cap instead of handling recurring manual emergency approvals.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: chronic.scopeType,
      scopeId: chronic.scopeId,
      scopeName: chronic.scopeName,
      actionLabel: 'Adjust Base Cap',
      actionTarget: 'policy_drawer',
    });
  }

  // Rule 7: Under-utilized / Stranded Budget Pools
  for (const under of ctx.underUtilizedScopes.slice(0, 2)) {
    recs.push({
      id: `rec-rightsize-${under.scopeId}`,
      category: 'budget_rightsize',
      severity: 'info',
      title: `${under.scopeName} utilized only ${under.utilizationPct.toFixed(0)}% of ${fmtMoney(under.allocatedUsd, 0)} cap`,
      detail: `Rebalancing stranded allocation toward high-growth teams improves capital efficiency without restricting developer productivity.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: under.scopeType,
      scopeId: under.scopeId,
      scopeName: under.scopeName,
      actionLabel: 'Rebalance Cap',
      actionTarget: 'policy_drawer',
    });
  }

  // Rule 8: Stale / Idle Phase 1 Static Keys
  if (ctx.idlePhase1KeysCount > 0) {
    recs.push({
      id: `rec-idle-keys-${ctx.scopeId}`,
      category: 'idle_keys',
      severity: 'info',
      title: `${ctx.idlePhase1KeysCount} active Phase 1 key${ctx.idlePhase1KeysCount === 1 ? '' : 's'} with ${fmtMoney(0, 0)} spend in period`,
      detail: `Review and revoke unused testing keys or migrate workstations to corporate mTLS certificates to tighten access hygiene.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: ctx.scopeType,
      scopeId: ctx.scopeId,
      scopeName: ctx.scopeName,
      actionLabel: 'Inspect Active Keys',
      actionTarget: 'active_keys',
    });
  }

  const sevRank: Record<'high' | 'medium' | 'info', number> = { high: 0, medium: 1, info: 2 };
  return recs
    .sort((a, b) => {
      const sDiff = sevRank[a.severity] - sevRank[b.severity];
      if (sDiff !== 0) return sDiff;
      return (b.estimatedMonthlySavingsUsd ?? 0) - (a.estimatedMonthlySavingsUsd ?? 0);
    })
    .slice(0, 8);
}

/**
 * Interactive What-If Scenario Modeler — runs identically on server and client
 * over real historical period baseline data (zero fabricated multipliers).
 */
export function simulateWhatIfScenario(
  baseline: WhatIfBaseline,
  input: WhatIfScenarioInput,
): WhatIfScenarioResult {
  const mult = Math.max(1, baseline.monthlyMultiplier);
  const shiftFrac = Math.max(0, Math.min(0.8, (input.frontierShiftPct || 0) / 100));
  const targetCacheFrac = Math.max(0, Math.min(0.9, (input.targetCacheHitPct || 0) / 100));
  const thinkingCutFrac = Math.max(0, Math.min(0.6, (input.thinkingReductionPct || 0) / 100));
  const downgradeFrac = Math.max(0.5, Math.min(1, (input.downgradePct ?? 90) / 100));

  const targetModel =
    baseline.targetEconomyModels.find((m) => m.modelId === input.targetEconomyModelId) ??
    baseline.targetEconomyModels[0] ?? {
      modelId: 'gemini-4-hydrogen',
      displayName: 'Gemini 4 Hydrogen',
      inputUsdPer1m: 1.5,
      cachedInputUsdPer1m: 0.075,
      outputUsdPer1m: 7.5,
      thinkingOutputUsdPer1m: 7.5,
    };

  let modelRoutingSavingsMonthly = 0;
  let promptCacheSavingsMonthly = 0;
  let thinkingSavingsMonthly = 0;

  for (const m of baseline.models) {
    const isShiftCandidate =
      (m.tier === 'frontier' || m.tier === 'pro') && m.modelId !== targetModel.modelId;
    const effectiveShift = isShiftCandidate ? shiftFrac : 0;

    // 1. Model routing lever (re-price shifted fraction at targetEconomyModel rates)
    let shiftedSave = 0;
    if (effectiveShift > 0) {
      const shiftedOrigUsd = m.totalUsd * effectiveShift;
      const shiftedTargetUsd =
        ((m.uncachedInputTokens * effectiveShift * targetModel.inputUsdPer1m) +
          (m.cachedInputTokens * effectiveShift * targetModel.cachedInputUsdPer1m) +
          (m.outputTokens * effectiveShift * targetModel.outputUsdPer1m) +
          (m.thinkingTokens * effectiveShift * targetModel.thinkingOutputUsdPer1m)) /
        1_000_000;
      shiftedSave = Math.max(0, shiftedOrigUsd - shiftedTargetUsd);
      modelRoutingSavingsMonthly += shiftedSave * mult;
    }

    // Remaining fraction stays on original model; shifted fraction uses target model rates
    const stayFrac = 1 - effectiveShift;
    const blendedInRate = m.inputUsdPer1m * stayFrac + targetModel.inputUsdPer1m * effectiveShift;
    const blendedCacheRate =
      m.cachedInputUsdPer1m * stayFrac + targetModel.cachedInputUsdPer1m * effectiveShift;
    const blendedThinkRate =
      m.thinkingOutputUsdPer1m * stayFrac + targetModel.thinkingOutputUsdPer1m * effectiveShift;

    // 2. Prompt cache lift lever (applied cleanly after model shift so savings never double-count)
    const totalInput = m.uncachedInputTokens + m.cachedInputTokens;
    const curCacheFrac = totalInput > 0 ? m.cachedInputTokens / totalInput : 0;
    if (totalInput > 0 && targetCacheFrac > curCacheFrac) {
      const extraCachedTokens = totalInput * (targetCacheFrac - curCacheFrac);
      const spread = Math.max(0, blendedInRate - blendedCacheRate);
      promptCacheSavingsMonthly += ((extraCachedTokens * spread) / 1_000_000) * mult;
    }

    // 3. Thinking / reasoning effort discipline lever (applied after model shift)
    if (thinkingCutFrac > 0 && m.thinkingTokens > 0) {
      thinkingSavingsMonthly +=
        ((m.thinkingTokens * thinkingCutFrac * blendedThinkRate) / 1_000_000) * mult;
    }
  }

  const baselineMonthly = Math.max(0, baseline.currentMonthlyRunRateUsd);
  const preCapSavings =
    modelRoutingSavingsMonthly + promptCacheSavingsMonthly + thinkingSavingsMonthly;
  const scaleFactor =
    baselineMonthly > 0 ? Math.max(0, (baselineMonthly - preCapSavings) / baselineMonthly) : 1;

  // 4. Per-User Monthly Cap Sensitivity (evaluated on post-optimization user spend distribution)
  let userCapSavingsMonthly = 0;
  let usersHittingDowngradeCount = 0;
  let usersHittingHardStopCount = 0;
  const cap = input.simulatedUserMonthlyCapUsd;
  if (cap !== null && cap > 0) {
    const dgThreshold = cap * downgradeFrac;
    for (const userMonthly of baseline.activeUserMonthlySpendsUsd) {
      const adjustedUserSpend = userMonthly * scaleFactor;
      if (adjustedUserSpend >= cap) {
        usersHittingHardStopCount += 1;
        usersHittingDowngradeCount += 1;
        userCapSavingsMonthly += adjustedUserSpend - cap;
      } else if (adjustedUserSpend >= dgThreshold) {
        usersHittingDowngradeCount += 1;
      }
    }
  }

  const totalSavings = Math.min(
    baselineMonthly,
    preCapSavings + userCapSavingsMonthly,
  );
  const simulatedMonthly = Math.max(0, baselineMonthly - totalSavings);
  const savingsPct =
    baselineMonthly > 0 ? Number(((totalSavings / baselineMonthly) * 100).toFixed(1)) : 0;
  const activeCount = baseline.activeUsersCount;

  return {
    baselineMonthlyUsd: Number(baselineMonthly.toFixed(2)),
    simulatedMonthlyUsd: Number(simulatedMonthly.toFixed(2)),
    monthlySavingsUsd: Number(totalSavings.toFixed(2)),
    annualizedSavingsUsd: Number((totalSavings * 12).toFixed(2)),
    savingsPct,
    savingsByLever: {
      modelRoutingUsd: Number(modelRoutingSavingsMonthly.toFixed(2)),
      promptCacheUsd: Number(promptCacheSavingsMonthly.toFixed(2)),
      thinkingDisciplineUsd: Number(thinkingSavingsMonthly.toFixed(2)),
      userCapUsd: Number(userCapSavingsMonthly.toFixed(2)),
    },
    capImpact: {
      activeUsersCount: activeCount,
      usersHittingDowngradeCount,
      usersHittingHardStopCount,
      impactedUserPct:
        activeCount > 0
          ? Number(((usersHittingDowngradeCount / activeCount) * 100).toFixed(1))
          : 0,
    },
  };
}

export const FOCUS_12_HEADERS: readonly (keyof Focus12Record)[] = [
  'BillingPeriodStart',
  'BillingPeriodEnd',
  'ChargePeriodStart',
  'ChargePeriodEnd',
  'ChargeCategory',
  'ChargeFrequency',
  'BillingAccountId',
  'BillingAccountName',
  'SubAccountId',
  'SubAccountName',
  'ProviderName',
  'PublisherName',
  'ServiceCategory',
  'ServiceName',
  'SkuId',
  'SkuPriceId',
  'PricingCategory',
  'PricingUnit',
  'PricingQuantity',
  'ListUnitPrice',
  'ListCost',
  'EffectiveCost',
  'BilledCost',
  'BillingCurrency',
  'Tags',
];

/** Serializes normalized FOCUS 1.2 rows to RFC-4180 formula-safe CSV text. */
export function buildFocus12Csv(rows: readonly Focus12Record[]): string {
  const lines: string[] = [FOCUS_12_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(
      FOCUS_12_HEADERS.map((col) => escapeFinOpsCsvCell(row[col])).join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Generates deterministic personal coaching tips for a developer from real usage telemetry.
 * Emits zero generic tips when telemetry is healthy or empty.
 */
export function buildDeveloperCoachingSummary(params: {
  mtdSpendUsd: number;
  effectiveLimitUsd: number;
  monthlyUncapped?: boolean;
  downgradePct: number;
  hardStopPct: number;
  daysElapsed: number;
  daysInMonth: number;
  todayKey: string;
  personalCacheHitRatePct: number;
  teamAvgCacheHitPct: number | null;
  thinkingCostSharePct: number;
  longContextRequests: number;
  totalRequests: number;
  dailyBurn14d: Array<{ date: string; spendUsd: number; requests: number }>;
  topModels: DeveloperCoachingSummary['topModels'];
}): DeveloperCoachingSummary {
  const elapsedFrac = Math.max(0.5, params.daysElapsed);
  const dailyRate = params.mtdSpendUsd / elapsedFrac;
  const projectedEomUsd = Number((dailyRate * params.daysInMonth).toFixed(2));

  let projectedCrossingDate: string | null = null;
  let projectedCrossingKind: 'downgrade' | 'hard_stop' | null = null;

  if (!params.monthlyUncapped && params.effectiveLimitUsd > 0 && dailyRate > 0) {
    const [ty, tm, td] = params.todayKey.split('-').map(Number);
    const hardUsd = (params.effectiveLimitUsd * params.hardStopPct) / 100;
    const dgUsd = (params.effectiveLimitUsd * params.downgradePct) / 100;
    const projectDay = (targetUsd: number): string | null => {
      if (params.mtdSpendUsd >= targetUsd) return params.todayKey;
      const daysUntil = Math.ceil((targetUsd - params.mtdSpendUsd) / dailyRate);
      const crossDay = td + daysUntil;
      if (crossDay > params.daysInMonth) return null;
      return new Date(Date.UTC(ty, tm - 1, crossDay)).toISOString().slice(0, 10);
    };
    const hsDate = projectDay(hardUsd);
    const dgDate = projectDay(dgUsd);
    if (hsDate) {
      projectedCrossingDate = hsDate;
      projectedCrossingKind = 'hard_stop';
    } else if (dgDate) {
      projectedCrossingDate = dgDate;
      projectedCrossingKind = 'downgrade';
    }
  }

  const tips: DeveloperCoachingTip[] = [];
  if (params.totalRequests >= 3) {
    if (
      params.teamAvgCacheHitPct !== null &&
      params.personalCacheHitRatePct + 15 < params.teamAvgCacheHitPct
    ) {
      tips.push({
        id: 'tip-cache-below-team',
        severity: 'warning',
        title: `Prompt cache hit (${params.personalCacheHitRatePct.toFixed(0)}%) trails team avg (${params.teamAvgCacheHitPct.toFixed(0)}%)`,
        detail:
          'Keep related edits in a single Antigravity thread instead of resetting context frequently so prompt cache reads earn up to 90% input discounts.',
      });
    } else if (params.personalCacheHitRatePct < 35) {
      tips.push({
        id: 'tip-cache-low',
        severity: 'info',
        title: `Prompt cache hit is ${params.personalCacheHitRatePct.toFixed(0)}%`,
        detail:
          'Reuse active Antigravity sessions for multi-step refactors so static codebase context stays warm in Vertex AI prompt cache.',
      });
    }

    if (params.thinkingCostSharePct >= 45) {
      tips.push({
        id: 'tip-thinking-high',
        severity: 'warning',
        title: `${params.thinkingCostSharePct.toFixed(0)}% of your output spend is hidden reasoning tokens`,
        detail:
          'Use medium reasoning effort or Gemini 4 Hydrogen for routine edits, saving high/xhigh effort for architecture or complex debugging.',
      });
    }

    if (params.longContextRequests > 0) {
      tips.push({
        id: 'tip-long-context',
        severity: 'warning',
        title: `${params.longContextRequests} request${params.longContextRequests === 1 ? '' : 's'} crossed long-context pricing cliffs`,
        detail:
          'Large multi-file prompts on 3P models trigger 2×–5× multipliers. Start a fresh thread when switching tasks or use Gemini 4 (1M flat tier).',
      });
    }

    const topModel = params.topModels[0];
    if (topModel && topModel.spendSharePct >= 65 && topModel.requestSharePct <= 40) {
      tips.push({
        id: 'tip-frontier-heavy',
        severity: 'info',
        title: `${topModel.displayName} accounts for ${topModel.spendSharePct.toFixed(0)}% of your spend`,
        detail: `Only ${topModel.requestSharePct.toFixed(0)}% of your requests used ${topModel.displayName}. Switching routine prompts to Gemini 4 Hydrogen extends your monthly quota significantly.`,
      });
    }
  }

  return {
    projectedEomUsd,
    projectedCrossingDate,
    projectedCrossingKind,
    personalCacheHitRatePct: Number(params.personalCacheHitRatePct.toFixed(1)),
    teamAvgCacheHitPct:
      params.teamAvgCacheHitPct !== null ? Number(params.teamAvgCacheHitPct.toFixed(1)) : null,
    thinkingCostSharePct: Number(params.thinkingCostSharePct.toFixed(1)),
    longContextRequests: params.longContextRequests,
    dailyBurn14d: params.dailyBurn14d,
    topModels: params.topModels,
    tips: tips.slice(0, 4),
  };
}

const Z_SCORE_90 = 1.2815515655446004; // Standard normal 90th percentile (symmetric P10/P90)
const EWMA_VARIANCE_ALPHA = 0.25;

/** Standard normal CDF via Abramowitz & Stegun 7.1.26 erf approximation (error < 1.5e-7). */
function standardNormalCdf(z: number): number {
  if (!Number.isFinite(z)) return z > 0 ? 1 : 0;
  const sign = z < 0 ? -1 : 1;
  const x = Math.abs(z) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * x);
  const poly =
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t);
  const erf = 1 - poly * Math.exp(-x * x);
  return 0.5 * (1 + sign * erf);
}

/**
 * Weekday vs weekend weighted statistical EOM forecast with EWMA variance bands (P10 / P50 / P90)
 * and analytical probability of exhausting `monthlyCapUsd` before month-end.
 */
export function computeStatisticalForecast(
  dailyPoints: Array<{ date: string; spendUsd: number }>,
  remainingDays: number,
  monthlyCapUsd: number | null,
): StatisticalForecast {
  const safeRemainingDays = Number.isFinite(remainingDays)
    ? Math.max(0, Math.floor(remainingDays))
    : 0;

  const parsed = dailyPoints
    .map((p) => {
      const dateStr = String(p.date ?? '').slice(0, 10);
      const ms = Date.parse(`${dateStr}T00:00:00Z`);
      const spend = Number.isFinite(p.spendUsd) ? Math.max(0, p.spendUsd) : 0;
      const dow = Number.isNaN(ms) ? 1 : new Date(ms).getUTCDay();
      return {
        date: dateStr,
        ms,
        spendUsd: spend,
        isWeekend: dow === 0 || dow === 6,
      };
    })
    .filter((p) => p.date.length === 10 && !Number.isNaN(p.ms))
    .sort((a, b) => a.ms - b.ms);

  if (parsed.length === 0) {
    return {
      p10EomUsd: 0,
      p50EomUsd: 0,
      p90EomUsd: 0,
      exhaustionProbabilityPct: 0,
      weekdayAvgUsd: 0,
      weekendAvgUsd: 0,
    };
  }

  let currentSpendUsd = 0;
  let weekdaySum = 0;
  let weekdayCount = 0;
  let weekendSum = 0;
  let weekendCount = 0;

  for (const p of parsed) {
    currentSpendUsd += p.spendUsd;
    if (p.isWeekend) {
      weekendSum += p.spendUsd;
      weekendCount += 1;
    } else {
      weekdaySum += p.spendUsd;
      weekdayCount += 1;
    }
  }

  const overallAvg = currentSpendUsd / parsed.length;
  const weekdayAvgUsd = weekdayCount > 0 ? weekdaySum / weekdayCount : 0;
  const weekendAvgUsd = weekendCount > 0 ? weekendSum / weekendCount : 0;

  // For projection, fall back to overallAvg only if one day-class has 0 observations so far
  const projWeekdayRate = weekdayCount > 0 ? weekdayAvgUsd : overallAvg;
  const projWeekendRate = weekendCount > 0 ? weekendAvgUsd : overallAvg;

  // Count how many of the remaining calendar days are weekdays vs weekends
  const lastMs = parsed[parsed.length - 1].ms;
  let remainingWeekdays = 0;
  let remainingWeekends = 0;
  for (let d = 1; d <= safeRemainingDays; d += 1) {
    const dow = new Date(lastMs + d * 86_400_000).getUTCDay();
    if (dow === 0 || dow === 6) {
      remainingWeekends += 1;
    } else {
      remainingWeekdays += 1;
    }
  }

  const expectedRemainingUsd =
    remainingWeekdays * projWeekdayRate + remainingWeekends * projWeekendRate;
  const rawP50 = currentSpendUsd + expectedRemainingUsd;

  // EWMA variance of day-type-adjusted residuals so weekday/weekend cadence does not inflate bands
  let ewmaVar = 0;
  for (let i = 0; i < parsed.length; i += 1) {
    const p = parsed[i];
    const expected = p.isWeekend ? projWeekendRate : projWeekdayRate;
    const sqErr = (p.spendUsd - expected) ** 2;
    ewmaVar = i === 0 ? sqErr : EWMA_VARIANCE_ALPHA * sqErr + (1 - EWMA_VARIANCE_ALPHA) * ewmaVar;
  }

  const dailyStd = Math.sqrt(Math.max(0, ewmaVar));
  const remainingStd = dailyStd * Math.sqrt(safeRemainingDays);

  const rawP10 = Math.max(currentSpendUsd, rawP50 - Z_SCORE_90 * remainingStd);
  const rawP90 = Math.max(rawP50, rawP50 + Z_SCORE_90 * remainingStd);

  let exhaustionProbabilityPct = 0;
  if (monthlyCapUsd !== null && Number.isFinite(monthlyCapUsd)) {
    if (monthlyCapUsd <= 0) {
      exhaustionProbabilityPct = rawP50 > 0 || currentSpendUsd > 0 ? 100 : 0;
    } else if (currentSpendUsd >= monthlyCapUsd) {
      exhaustionProbabilityPct = 100;
    } else if (remainingStd <= 1e-9) {
      exhaustionProbabilityPct = rawP50 >= monthlyCapUsd ? 100 : 0;
    } else {
      const z = (monthlyCapUsd - rawP50) / remainingStd;
      const prob = 1 - standardNormalCdf(z);
      exhaustionProbabilityPct = Number((Math.max(0, Math.min(1, prob)) * 100).toFixed(1));
    }
  }

  return {
    p10EomUsd: Number(rawP10.toFixed(2)),
    p50EomUsd: Number(rawP50.toFixed(2)),
    p90EomUsd: Number(rawP90.toFixed(2)),
    exhaustionProbabilityPct,
    weekdayAvgUsd: Number(weekdayAvgUsd.toFixed(2)),
    weekendAvgUsd: Number(weekendAvgUsd.toFixed(2)),
  };
}
