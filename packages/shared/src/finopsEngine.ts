/**
 * Pure deterministic FinOps for AI Coding Tools calculation engine.
 *
 * Shared across the Control Plane API and Admin Console UI so Efficiency KPIs,
 * Pareto Spend Concentration, Variance Attribution, Deterministic Optimization
 * Playbooks, Interactive What-If Modeling, and FOCUS 1.2 exports produce
 * identical, zero-mock results backed strictly by live telemetry.
 */

import { formatDisplayCurrency } from './currency.js';
import {
  DEFAULT_1P_MODEL_CATALOG,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeUtilizationPct,
  getDefaultModelPricing,
  microUsdToUsd,
  pickCheapestEconomyModel,
  resolveModelAlias,
} from './pricing.js';
import type {
  BudgetDecision,
  BudgetStatus,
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
  UsageTimeRange,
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

// ---------------------------------------------------------------------------
// What a usage row cost
// ---------------------------------------------------------------------------

export interface UsageCostRow {
  requestedModel: string;
  servedModel: string;
  budgetAction: BudgetDecision;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  estimatedUsd: number;
  /** True when the source recorded what the calls cost, including zero for blocked or failed calls. */
  hasSettledCost?: boolean;
}

export interface UsageCost {
  resolvedModel: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  inputCostUsd: number;
  cachedInputCostUsd: number;
  outputCostUsd: number;
  thinkingCostUsd: number;
  /** Always equals the sum of the four parts above. */
  totalUsd: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
  /** True when the row carried no settled cost and fell back to default estimated pricing rates. */
  hasFallbackPricing?: boolean;
}

/**
 * The cost a source recorded for a row, or null when the source carries no cost.
 * Zero is a real cost: a blocked or failed call is not charged.
 */
export function recordedCostUsd(row: {
  estimatedUsd: number;
  hasSettledCost?: boolean;
}): number | null {
  const usd = Number.isFinite(row.estimatedUsd) ? Math.max(0, row.estimatedUsd) : 0;
  return row.hasSettledCost || usd > 0 ? usd : null;
}

/**
 * The one place that decides what a usage row cost. Every screen, export and report uses it, so
 * their totals agree with the ledger. Tokens are priced from the catalog only when the source has
 * no cost of its own, such as calls made directly to Vertex AI.
 */
export function computeUsageCost(
  row: UsageCostRow,
  catalogById?: Map<string, ModelCatalogEntry>,
): UsageCost {
  const resolvedModel = resolveModelAlias(row.servedModel);
  const listPrice = computeCostBreakdown({
    modelId: resolvedModel,
    inputTokens: row.inputTokens,
    cachedTokens: row.cachedInputTokens,
    outputTokens: row.outputTokens,
    thinkingTokens: row.thinkingTokens,
    pricingEntry: catalogById?.get(resolvedModel),
  });
  const recorded = recordedCostUsd(row);
  const totalUsd = recorded ?? listPrice.costUsd;

  // Split the recorded cost over the four parts in proportion to list price, so they add up to it.
  // A recorded cost without any priced tokens stays whole on the input part.
  const scale = listPrice.costUsd > 0 ? totalUsd / listPrice.costUsd : 0;
  const unsplitUsd = listPrice.costUsd > 0 ? 0 : totalUsd;

  // A call that was not charged saved nothing.
  const charged = totalUsd > 0;
  const downgradeSavingsUsd =
    charged && row.budgetAction === 'DOWNGRADE'
      ? microUsdToUsd(
          computeDowngradeSavingsMicroUsd({
            requestedModel: row.requestedModel,
            servedModel: row.servedModel,
            inputTokens: row.inputTokens,
            cachedTokens: row.cachedInputTokens,
            outputTokens: row.outputTokens,
            thinkingTokens: row.thinkingTokens,
            catalogById,
          }),
        )
      : 0;

  const totalInputTokens = listPrice.billableInputTokens + listPrice.cachedInputTokens;
  return {
    resolvedModel,
    uncachedInputTokens: listPrice.billableInputTokens,
    cachedInputTokens: listPrice.cachedInputTokens,
    totalInputTokens,
    outputTokens: listPrice.outputTokens,
    thinkingTokens: listPrice.thinkingTokens,
    totalTokens: totalInputTokens + listPrice.outputTokens + listPrice.thinkingTokens,
    inputCostUsd: listPrice.inputCostUsd * scale + unsplitUsd,
    cachedInputCostUsd: listPrice.cachedInputCostUsd * scale,
    outputCostUsd: listPrice.outputCostUsd * scale,
    thinkingCostUsd: listPrice.thinkingCostUsd * scale,
    totalUsd,
    cacheSavingsUsd: charged ? listPrice.cacheSavingsUsd : 0,
    downgradeSavingsUsd,
    hasFallbackPricing: recorded === null && Boolean(listPrice.hasFallbackPricing),
  };
}

/** Only the total of `computeUsageCost`, for callers that do not need its parts. */
export function usageCostUsd(
  row: UsageCostRow,
  catalogById?: Map<string, ModelCatalogEntry>,
): number {
  return recordedCostUsd(row) ?? computeUsageCost(row, catalogById).totalUsd;
}

// ---------------------------------------------------------------------------
// Billing months and reporting windows
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

function parseDateKey(raw: string | null | undefined): number | null {
  if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const ms = Date.parse(`${raw}T00:00:00Z`);
  return Number.isNaN(ms) ? null : ms;
}

function toDateKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Moves a `YYYY-MM-DD` day forward (or back, with a negative number) by whole days. */
export function addDaysToDateKey(dateKey: string, days: number): string {
  const ms = parseDateKey(dateKey);
  return ms === null ? dateKey : toDateKey(ms + days * DAY_MS);
}

/**
 * First day of a billing month, and first day of the next one. With a start day of 15, the billing
 * month `2026-12` runs from 15 December to 14 January, which is how the gateway counts it.
 */
export function getBillingMonthBounds(
  billingMonth: string,
  billingCycleStartDay = 1,
): { startDate: string; nextStartDate: string; days: number } {
  const [year, month] = billingMonth.split('-').map(Number);
  const startMs = Date.UTC(year, month - 1, billingCycleStartDay);
  const nextMs = Date.UTC(year, month, billingCycleStartDay);
  return {
    startDate: toDateKey(startMs),
    nextStartDate: toDateKey(nextMs),
    days: Math.round((nextMs - startMs) / DAY_MS),
  };
}

export interface ReportingWindow {
  /** Every day in the window, oldest first. */
  dayKeys: string[];
  /** The same number of days immediately before the window. */
  previousKeys: string[];
}

/**
 * Turns a range such as "month to date" into days. All reports share it, so they cover the same
 * period. Ranges made of months follow the organization's billing months.
 */
export function resolveReportingWindow(params: {
  range: UsageTimeRange;
  /** Today in the organization's time zone. */
  todayKey: string;
  /** The billing month that today belongs to. */
  billingMonth: string;
  billingCycleStartDay?: number;
  /** A specific billing month. Takes priority over `range`. */
  month?: string | null;
  from?: string | null;
  to?: string | null;
}): ReportingWindow {
  const startDay = params.billingCycleStartDay ?? 1;
  const todayMs = parseDateKey(params.todayKey) ?? 0;
  const [billingYear, billingMonthNumber] = params.billingMonth.split('-').map(Number);
  const monthStart = (year: number, monthNumber: number) =>
    Date.UTC(year, monthNumber - 1, startDay);

  let startMs: number;
  let endMs = todayMs;
  let billingTarget: { year: number; month: number } | null = null;
  if (params.month && /^\d{4}-\d{2}$/.test(params.month)) {
    const [year, monthNumber] = params.month.split('-').map(Number);
    startMs = monthStart(year, monthNumber);
    endMs = Math.min(monthStart(year, monthNumber + 1) - DAY_MS, todayMs);
    billingTarget = { year, month: monthNumber };
  } else {
    switch (params.range) {
      case 'custom': {
        const to = parseDateKey(params.to) ?? todayMs;
        const from = parseDateKey(params.from) ?? to - 29 * DAY_MS;
        startMs = Math.min(from, to);
        endMs = Math.max(from, to);
        startMs = Math.max(startMs, endMs - 365 * DAY_MS);
        break;
      }
      case 'last_month':
        startMs = monthStart(billingYear, billingMonthNumber - 1);
        endMs = monthStart(billingYear, billingMonthNumber) - DAY_MS;
        billingTarget = { year: billingYear, month: billingMonthNumber - 1 };
        break;
      case '1d':
        startMs = todayMs;
        break;
      case '7d':
        startMs = todayMs - 6 * DAY_MS;
        break;
      case '14d':
        startMs = todayMs - 13 * DAY_MS;
        break;
      case '30d':
        startMs = todayMs - 29 * DAY_MS;
        break;
      case '90d':
        startMs = todayMs - 89 * DAY_MS;
        break;
      case 'qtd':
        startMs = monthStart(billingYear, Math.floor((billingMonthNumber - 1) / 3) * 3 + 1);
        break;
      case 'ytd':
        startMs = monthStart(billingYear, 1);
        break;
      case '12m':
        startMs = monthStart(billingYear, billingMonthNumber - 11);
        break;
      case 'mtd':
      default:
        startMs = monthStart(billingYear, billingMonthNumber);
        billingTarget = { year: billingYear, month: billingMonthNumber };
    }
  }

  const dayKeys: string[] = [];
  for (let ms = startMs; ms <= endMs; ms += DAY_MS) dayKeys.push(toDateKey(ms));
  const spanDays = Math.max(1, dayKeys.length);
  const previousKeys: string[] = [];
  if (billingTarget) {
    // Compare a billing month against the matching days of the previous billing month
    // (or the whole previous billing month when the selected month is finished).
    const prevStartMs = monthStart(billingTarget.year, billingTarget.month - 1);
    const prevEndMs = startMs - DAY_MS;
    const prevTotalDays = Math.max(1, Math.round((prevEndMs - prevStartMs) / DAY_MS) + 1);
    const nextStartMs = monthStart(billingTarget.year, billingTarget.month + 1);
    const isFullMonth = endMs >= nextStartMs - DAY_MS;
    const prevCount = isFullMonth ? prevTotalDays : Math.min(spanDays, prevTotalDays);
    for (let i = 0; i < prevCount; i += 1) {
      previousKeys.push(toDateKey(prevStartMs + i * DAY_MS));
    }
  } else {
    for (let back = spanDays; back >= 1; back -= 1) {
      previousKeys.push(toDateKey(startMs - back * DAY_MS));
    }
  }
  return { dayKeys, previousKeys };
}

/** The share of a month that a period covers, for comparing its spend with a monthly price. */
export function getMonthFraction(params: {
  range: UsageTimeRange;
  month?: string | null;
  dayCount: number;
  billingMonth: string;
  billingCycleStartDay?: number;
}): number {
  const dayCount = Math.max(1, params.dayCount);
  if (params.month || params.range === 'mtd') {
    const month = params.month || params.billingMonth;
    return Math.min(1, dayCount / getBillingMonthBounds(month, params.billingCycleStartDay).days);
  }
  return params.range === 'last_month' ? 1 : dayCount / 30;
}

// ---------------------------------------------------------------------------
// Budget status of a person, and comparison with fixed seats
// ---------------------------------------------------------------------------

/**
 * The status shown for a person. Blocked and downgraded count by effect, because a team, unit or
 * organization cap really does stop them. "Near cap" looks at the person's own daily and monthly
 * caps only: being in a team that is near its cap says nothing about that person's own use.
 */
export function resolvePersonBudgetStatus(
  effectiveStatus: BudgetStatus,
  ownStatus: BudgetStatus,
): BudgetStatus {
  if (effectiveStatus === 'blocked' || effectiveStatus === 'downgraded') return effectiveStatus;
  return ownStatus === 'healthy' ? 'healthy' : 'alert';
}

export interface SeatComparison {
  equivalentSeatCostUsd: number | null;
  savingsUsd: number | null;
  savingsPct: number | null;
}

/**
 * Compares spend with buying a seat for each person who used the tool in the period.
 * Empty until an administrator has entered the organization's real seat price.
 */
export function compareWithSeats(params: {
  seatPriceConfirmed: boolean | undefined;
  seatPriceUsd: number | undefined;
  activePeople: number;
  /** Share of a month that the period covers. */
  monthFraction: number;
  spendUsd: number;
}): SeatComparison {
  const seatPriceUsd = params.seatPriceUsd ?? 0;
  if (!params.seatPriceConfirmed || !(seatPriceUsd > 0)) {
    return { equivalentSeatCostUsd: null, savingsUsd: null, savingsPct: null };
  }
  const equivalentSeatCostUsd = Number(
    (Math.max(0, params.activePeople) * seatPriceUsd * params.monthFraction).toFixed(2),
  );
  const savingsUsd = Number((equivalentSeatCostUsd - params.spendUsd).toFixed(2));
  return {
    equivalentSeatCostUsd,
    savingsUsd,
    savingsPct:
      equivalentSeatCostUsd > 0
        ? Number(((savingsUsd / equivalentSeatCostUsd) * 100).toFixed(1))
        : null,
  };
}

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
  /** Live model catalog used to resolve the cheapest enabled active economy target dynamically. */
  models?: readonly ModelCatalogEntry[];
  /** Optional org-configured default downgrade/economy model ID (takes precedence when enabled, active, and cheaper than source). */
  defaultDowngradeModelId?: string | null;
}

function resolveDynamicEconomyTarget(
  models: readonly ModelCatalogEntry[] | undefined,
  sourceModel?: { modelId?: string; outputUsdPer1m?: number; inputUsdPer1m?: number } | null,
  preferredModelId?: string | null,
): ModelCatalogEntry | null {
  const hasLiveCatalog = Array.isArray(models) && models.length > 0;
  const pool = hasLiveCatalog ? models : DEFAULT_1P_MODEL_CATALOG;

  if (preferredModelId) {
    const resolvedPref = resolveModelAlias(preferredModelId);
    const preferredEntry = pool.find(
      (m) => m.modelId === preferredModelId || resolveModelAlias(m.modelId) === resolvedPref,
    );
    if (preferredEntry) {
      const validated = pickCheapestEconomyModel([preferredEntry], sourceModel);
      if (validated) return validated;
    }
  }

  return pickCheapestEconomyModel(pool, sourceModel);
}

function formatRecommendationMoney(
  usd: number,
  currency: DisplayCurrency = 'USD',
  exchangeRateToUsd = 1,
  decimals = 0,
): string {
  return formatDisplayCurrency(usd, {
    currency,
    exchangeRateToUsd,
    decimals,
  });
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
    // Switching 40% of heavy frontier/pro traffic to the cheapest enabled active economy target
    const resolvedHeavyId = resolveModelAlias(heavyFrontier.modelId);
    const currentPricing =
      ctx.models?.find(
        (m) => m.modelId === heavyFrontier.modelId || resolveModelAlias(m.modelId) === resolvedHeavyId,
      ) ?? getDefaultModelPricing(heavyFrontier.modelId);
    const workhorse = resolveDynamicEconomyTarget(
      ctx.models,
      currentPricing
        ? {
            modelId: heavyFrontier.modelId,
            outputUsdPer1m: currentPricing.outputUsdPer1m,
            inputUsdPer1m: currentPricing.inputUsdPer1m,
          }
        : { modelId: heavyFrontier.modelId },
      ctx.defaultDowngradeModelId,
    );
    if (workhorse) {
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
          detail: `${heavyFrontier.displayName} drives ${heavyFrontier.spendSharePct.toFixed(0)}% of spend from ${heavyFrontier.requestSharePct.toFixed(0)}% of requests (${heavyFrontier.spendToVolumeRatio.toFixed(1)}× spend-to-volume ratio). Steering 40% of routine tasks to ${workhorse.displayName} via per-scope allowlists or MDM defaults saves ~${fmtMoney(estMonthly, 0)}/mo.`,
          estimatedMonthlySavingsUsd: estMonthly,
          assumptionLabel: '40% of frontier',
          scopeType: ctx.scopeType,
          scopeId: ctx.scopeId,
          scopeName: ctx.scopeName,
          actionLabel: 'Plan a change',
          actionTarget: 'simulator',
        });
      }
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
      actionLabel: 'View requests',
      actionTarget: 'audit_logs',
    });
  }

  // Rule 5: Runaway agentic loop bursts detected
  if (ctx.runawayBursts.length > 0) {
    const topBurst = ctx.runawayBursts[0];
    const resolvedBurstModelId = resolveModelAlias(topBurst.topModel);
    const burstModelName =
      ctx.models?.find(
        (m) => m.modelId === topBurst.topModel || resolveModelAlias(m.modelId) === resolvedBurstModelId,
      )?.displayName ??
      getDefaultModelPricing(topBurst.topModel)?.displayName ??
      topBurst.topModel;
    const avgTokens = Math.max(0, Math.round(topBurst.avgInputTokens));
    const formattedAvgTokens =
      avgTokens >= 1_000_000
        ? `${(avgTokens / 1_000_000).toFixed(1)}M`
        : avgTokens >= 1_000
          ? `${Math.round(avgTokens / 1_000).toLocaleString('en-US')}k`
          : avgTokens.toLocaleString('en-US');
    const reqWord = topBurst.requestCount === 1 ? 'request' : 'requests';
    recs.push({
      id: `rec-runaway-${topBurst.userId}-${topBurst.hourIso}`,
      category: 'model_routing',
      severity: 'high',
      title: `Runaway burst detected for ${topBurst.displayName} (${fmtMoney(topBurst.spendUsd, 2)} in 1 hour)`,
      detail: `${topBurst.requestCount.toLocaleString('en-US')} ${reqWord} in a single hour on ${burstModelName} (average ${formattedAvgTokens} input tokens). Set a daily cap or per-minute limit to stop unattended agent loops.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: 'team',
      scopeId: topBurst.teamId,
      scopeName: topBurst.teamName,
      actionLabel: 'Review cap policy',
      actionTarget: 'policy_drawer',
    });
  }

  // Rule 6: Chronic Top-Up Friction
  for (const chronic of ctx.chronicTopUpScopes.slice(0, 2)) {
    const reqWord = chronic.approvedCount === 1 ? 'extra budget request' : 'extra budget requests';
    recs.push({
      id: `rec-chronic-topup-${chronic.scopeId}`,
      category: 'chronic_topups',
      severity: 'medium',
      title: `${chronic.scopeName} needed ${chronic.approvedCount} approved ${reqWord} in 30 days`,
      detail: `Average approved increase is +${fmtMoney(chronic.avgRequestedUsd, 0)}. Consider raising the base monthly cap instead of handling recurring manual approvals.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: chronic.scopeType,
      scopeId: chronic.scopeId,
      scopeName: chronic.scopeName,
      actionLabel: 'Adjust base cap',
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

  // Rule 8: Stale / Idle Static Keys
  if (ctx.idlePhase1KeysCount > 0) {
    recs.push({
      id: `rec-idle-keys-${ctx.scopeId}`,
      category: 'idle_keys',
      severity: 'info',
      title: `${ctx.idlePhase1KeysCount} active static ${ctx.idlePhase1KeysCount === 1 ? 'key' : 'keys'} with ${fmtMoney(0, 0)} spend in period`,
      detail: `Review and revoke unused static keys or move workstations to sign-in tokens or corporate certificates to tighten access hygiene.`,
      estimatedMonthlySavingsUsd: null,
      scopeType: ctx.scopeType,
      scopeId: ctx.scopeId,
      scopeName: ctx.scopeName,
      actionLabel: 'Inspect active keys',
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
  models?: readonly ModelCatalogEntry[],
): WhatIfScenarioResult {
  const mult = Math.max(1, baseline.monthlyMultiplier);
  const shiftFrac = Math.max(0, Math.min(0.8, (input.frontierShiftPct || 0) / 100));
  const targetCacheFrac = Math.max(0, Math.min(0.9, (input.targetCacheHitPct || 0) / 100));
  const thinkingCutFrac = Math.max(0, Math.min(0.6, (input.thinkingReductionPct || 0) / 100));
  const downgradeFrac = Math.max(0.5, Math.min(1, (input.downgradePct ?? 90) / 100));

  const sortedBaselineTargets = [...baseline.targetEconomyModels].sort(
    (a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m,
  );
  const matchedBaselineTarget =
    baseline.targetEconomyModels.find((m) => m.modelId === input.targetEconomyModelId) ??
    sortedBaselineTargets[0] ??
    null;

  const fallbackCatalogTarget = matchedBaselineTarget
    ? null
    : resolveDynamicEconomyTarget(models, null, input.targetEconomyModelId || null);

  const targetModel =
    matchedBaselineTarget ??
    (fallbackCatalogTarget
      ? {
          modelId: fallbackCatalogTarget.modelId,
          displayName: fallbackCatalogTarget.displayName,
          inputUsdPer1m: fallbackCatalogTarget.inputUsdPer1m,
          cachedInputUsdPer1m: fallbackCatalogTarget.cachedInputUsdPer1m,
          outputUsdPer1m: fallbackCatalogTarget.outputUsdPer1m,
          thinkingOutputUsdPer1m:
            fallbackCatalogTarget.thinkingOutputUsdPer1m > 0
              ? fallbackCatalogTarget.thinkingOutputUsdPer1m
              : fallbackCatalogTarget.outputUsdPer1m,
        }
      : null);

  let modelRoutingSavingsMonthly = 0;
  let promptCacheSavingsMonthly = 0;
  let thinkingSavingsMonthly = 0;

  for (const m of baseline.models) {
    const isShiftCandidate =
      targetModel !== null &&
      (m.tier === 'frontier' || m.tier === 'pro') &&
      m.modelId !== targetModel.modelId;
    const effectiveShift = isShiftCandidate ? shiftFrac : 0;

    // 1. Model routing lever (re-price shifted fraction at targetEconomyModel rates)
    let shiftedSave = 0;
    if (effectiveShift > 0 && targetModel !== null) {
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
    const targetInRate = targetModel ? targetModel.inputUsdPer1m : m.inputUsdPer1m;
    const targetCacheRate = targetModel ? targetModel.cachedInputUsdPer1m : m.cachedInputUsdPer1m;
    const targetThinkRate = targetModel ? targetModel.thinkingOutputUsdPer1m : m.thinkingOutputUsdPer1m;
    const blendedInRate = m.inputUsdPer1m * stayFrac + targetInRate * effectiveShift;
    const blendedCacheRate = m.cachedInputUsdPer1m * stayFrac + targetCacheRate * effectiveShift;
    const blendedThinkRate = m.thinkingOutputUsdPer1m * stayFrac + targetThinkRate * effectiveShift;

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
  /** Day number in the billing month, counting today. */
  daysElapsed: number;
  daysInMonth: number;
  todayKey: string;
  personalCacheHitRatePct: number;
  teamAvgCacheHitPct: number | null;
  thinkingCostSharePct: number;
  longContextRequests: number;
  totalRequests: number;
  /** Spend per day for the forecast, ideally 35 days. Defaults to `dailyBurn14d`. */
  dailyHistory?: readonly DailySpend[];
  dailyBurn14d: Array<{ date: string; spendUsd: number; requests: number }>;
  topModels: DeveloperCoachingSummary['topModels'];
  /** Optional live model catalog for dynamic economy model recommendations. */
  models?: readonly ModelCatalogEntry[];
  /** Optional org-configured default downgrade/economy model ID. */
  defaultDowngradeModelId?: string | null;
}): DeveloperCoachingSummary {
  const monthStartDate = addDaysToDateKey(
    params.todayKey,
    1 - Math.max(1, Math.ceil(params.daysElapsed)),
  );
  const forecast = forecastMonthEnd({
    dailySpend: params.dailyHistory ?? params.dailyBurn14d,
    todayKey: params.todayKey,
    monthStartDate,
    nextMonthStartDate: addDaysToDateKey(monthStartDate, params.daysInMonth),
    monthToDateUsd: params.mtdSpendUsd,
    monthlyCapUsd: params.monthlyUncapped ? null : params.effectiveLimitUsd,
    downgradePct: params.downgradePct,
    hardStopPct: params.hardStopPct,
  });
  const projectedCrossingDate =
    forecast.projectedHardStopDate ?? forecast.projectedDowngradeDate;
  const projectedCrossingKind = forecast.projectedHardStopDate
    ? 'hard_stop'
    : forecast.projectedDowngradeDate
      ? 'downgrade'
      : null;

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

    const topModel = params.topModels[0];
    const economyTarget = resolveDynamicEconomyTarget(
      params.models,
      topModel ? { modelId: topModel.modelId } : null,
      params.defaultDowngradeModelId,
    );

    if (params.thinkingCostSharePct >= 45) {
      tips.push({
        id: 'tip-thinking-high',
        severity: 'warning',
        title: `${params.thinkingCostSharePct.toFixed(0)}% of your output spend is hidden reasoning tokens`,
        detail: economyTarget
          ? `Use medium reasoning effort or ${economyTarget.displayName} for routine edits, saving high/xhigh effort for architecture or complex debugging.`
          : 'Use medium reasoning effort for routine edits, saving high/xhigh effort for architecture or complex debugging.',
      });
    }

    if (params.longContextRequests > 0) {
      tips.push({
        id: 'tip-long-context',
        severity: 'warning',
        title: `${params.longContextRequests} request${params.longContextRequests === 1 ? '' : 's'} crossed long-context pricing cliffs`,
        detail:
          'Large multi-file prompts on 3P models trigger 2×–5× multipliers. Start a fresh thread when switching tasks or use a flat long-context tier.',
      });
    }

    if (topModel && economyTarget && topModel.spendSharePct >= 65 && topModel.requestSharePct <= 40) {
      tips.push({
        id: 'tip-frontier-heavy',
        severity: 'info',
        title: `${topModel.displayName} accounts for ${topModel.spendSharePct.toFixed(0)}% of your spend`,
        detail: `Only ${topModel.requestSharePct.toFixed(0)}% of your requests used ${topModel.displayName}. Switching routine prompts to ${economyTarget.displayName} extends your monthly quota significantly.`,
      });
    }
  }

  return {
    projectedEomUsd: forecast.projectedEomUsd,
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

// ---------------------------------------------------------------------------
// Month-end forecast
// ---------------------------------------------------------------------------

/** Days of history the forecast uses. It normally reaches into the previous month. */
export const FORECAST_HISTORY_DAYS = 35;
/** A day from a week ago counts half as much as yesterday. */
const PACE_HALF_LIFE_DAYS = 7;
/** A change in daily spend must last this many days before the older days are set aside. */
const NEW_LEVEL_MIN_DAYS = 5;
/** How clearly recent days must differ from older ones to count as a new level. */
const NEW_LEVEL_SCORE = 2.5;
/** A steady rise or fall needs at least this many days, and this ratio of slope to its error. */
const TREND_MIN_DAYS = 14;
const TREND_SCORE = 3;
/** One step must leave this much less unexplained than a straight line to be preferred over it. */
const STEP_OVER_TREND = 0.8;
/** A steady rise or fall is expected to go on, each day by a twentieth less than the day before. */
const TREND_FADE = 0.95;
/** The part of a day's surprise that moves the pace itself. It follows from the half-life. */
const PACE_DRIFT = 1 - 2 ** (-1 / PACE_HALF_LIFE_DAYS);
/** An unusual day may differ from the other days by this many times their normal variation. */
const UNUSUAL_DAY_LIMIT = 2.5;
/** Day-to-day variation assumed until enough days have been seen, as a share of daily spend. */
const ASSUMED_VARIATION = 0.3;
const ASSUMED_VARIATION_DAYS = 3;
/** 10th and 90th percentile of a normal distribution. */
const LIKELY_RANGE_Z = 1.2815515655446004;

export interface DailySpend {
  date: string;
  spendUsd: number;
}

export interface MonthEndForecastInput {
  /** Spend per day in any order. Days without spend can be left out. */
  dailySpend: readonly DailySpend[];
  /** Today in the organization's time zone. */
  todayKey: string;
  /** First day of the current billing month. */
  monthStartDate: string;
  /** First day of the next billing month. */
  nextMonthStartDate: string;
  /** Month-to-date total from the ledger. Defaults to the sum of `dailySpend` in this month. */
  monthToDateUsd?: number;
  /** Null when there is no cap. */
  monthlyCapUsd: number | null;
  downgradePct?: number;
  hardStopPct?: number;
}

export interface MonthEndForecast extends StatisticalForecast {
  monthToDateUsd: number;
  /** The forecast shown everywhere. Always equal to `p50EomUsd`. */
  projectedEomUsd: number;
  projectedEomPct: number | null;
  projectedDowngradeDate: string | null;
  projectedHardStopDate: string | null;
  /** Expected spend per day over a normal week of five weekdays and two weekend days. */
  avgDailyBurnUsd: number;
}

interface SpendDay {
  /** 1 is yesterday. */
  age: number;
  spendUsd: number;
  weekend: boolean;
}

interface DailyPace {
  /** Expected spend for a day like this, at today's level. */
  usdPerDay: number;
  /** Variance of a single day around the pace. */
  variance: number;
  /** How many equally weighted days the pace is worth. Fewer days make it less certain. */
  effectiveDays: number;
  averageAge: number;
  /** Steady rise or fall per day in USD, and how uncertain it is. Zero when there is none. */
  changePerDay: number;
  changeError: number;
}

function isWeekendDay(ms: number): boolean {
  const dayOfWeek = new Date(ms).getUTCDay();
  return dayOfWeek === 0 || dayOfWeek === 6;
}

/** Complete days before today, oldest first, starting at the first day with any spend. */
function listCompleteDays(dailySpend: readonly DailySpend[], todayMs: number): SpendDay[] {
  const spendByAge = new Map<number, number>();
  let oldestAge = 0;
  for (const point of dailySpend) {
    const ms = parseDateKey(String(point.date ?? '').slice(0, 10));
    if (ms === null || !Number.isFinite(point.spendUsd)) continue;
    const age = Math.round((todayMs - ms) / DAY_MS);
    if (age < 1 || age > FORECAST_HISTORY_DAYS || point.spendUsd <= 0) continue;
    spendByAge.set(age, (spendByAge.get(age) ?? 0) + point.spendUsd);
    oldestAge = Math.max(oldestAge, age);
  }
  const days: SpendDay[] = [];
  for (let age = oldestAge; age >= 1; age -= 1) {
    days.push({
      age,
      spendUsd: spendByAge.get(age) ?? 0,
      weekend: isWeekendDay(todayMs - age * DAY_MS),
    });
  }
  return days;
}

/**
 * How clearly recent days are higher (or lower) than older days. Weekdays are compared with
 * weekdays and weekends with weekends. It ranks days instead of averaging them (a Mann-Whitney
 * test), so a single extreme day cannot look like a new level.
 */
function levelChangeScore(older: readonly SpendDay[], recent: readonly SpendDay[]): number {
  let difference = 0;
  let variance = 0;
  for (const weekend of [false, true]) {
    const before = older.filter((d) => d.weekend === weekend);
    const after = recent.filter((d) => d.weekend === weekend);
    const pairs = before.length * after.length;
    if (pairs === 0) continue;
    let higher = 0;
    for (const a of after) {
      for (const b of before) {
        if (a.spendUsd > b.spendUsd) higher += 1;
        else if (a.spendUsd === b.spendUsd) higher += 0.5;
      }
    }
    difference += higher - pairs / 2;
    variance += (pairs * (before.length + after.length + 1)) / 12;
  }
  return variance > 0 ? Math.abs(difference) / Math.sqrt(variance) : 0;
}

/**
 * Drops days from before the last lasting change in spend, so a step up (or down) sets the pace as
 * soon as it has held for five days instead of being averaged away.
 */
function daysAtCurrentLevel(days: readonly SpendDay[]): readonly SpendDay[] {
  let current = days;
  for (;;) {
    let bestScore = NEW_LEVEL_SCORE;
    let bestCut = 0;
    for (let cut = 1; current.length - cut >= NEW_LEVEL_MIN_DAYS; cut += 1) {
      const score = levelChangeScore(current.slice(0, cut), current.slice(cut));
      if (score > bestScore) {
        bestScore = score;
        bestCut = cut;
      }
    }
    if (bestCut === 0) return current;
    current = current.slice(bestCut);
  }
}

/** Pulls a day that is far away from all the others back towards them. */
function limitUnusualDays(values: readonly number[]): number[] {
  if (values.length < 4) return [...values];
  const sum = values.reduce((s, v) => s + v, 0);
  const squares = values.reduce((s, v) => s + v * v, 0);
  const others = values.length - 1;
  return values.map((value) => {
    const mean = (sum - value) / others;
    const variation = Math.sqrt(Math.max(0, (squares - value * value) / others - mean * mean));
    const room = UNUSUAL_DAY_LIMIT * Math.max(variation, mean * 0.15);
    return Math.min(mean + room, Math.max(mean - room, value));
  });
}

/** Average spend per day, with recent days counting more. With a trend, the level reached today. */
function measurePace(days: readonly SpendDay[], trend: SpendTrend | null = null): DailyPace | null {
  if (days.length === 0) return null;
  const limited = limitUnusualDays(days.map((d) => d.spendUsd));
  const average = limited.reduce((s, v) => s + v, 0) / limited.length;
  const changePerDay = average * (trend?.changePerDay ?? 0);
  const values = limited.map((v, i) => v + changePerDay * days[i].age);
  const weights = days.map((d) => 2 ** (-(d.age - 1) / PACE_HALF_LIFE_DAYS));
  const weightSum = weights.reduce((s, w) => s + w, 0);
  const usdPerDay = Math.max(0, values.reduce((s, v, i) => s + v * weights[i], 0) / weightSum);
  const effectiveDays = weightSum ** 2 / weights.reduce((s, w) => s + w * w, 0);
  // Unusual days are limited in the pace, but they count in full for how much days vary.
  const observed =
    days.reduce(
      (s, d, i) => s + weights[i] * (d.spendUsd + changePerDay * d.age - usdPerDay) ** 2,
      0,
    ) / weightSum;
  const assumed = (ASSUMED_VARIATION * usdPerDay) ** 2;
  return {
    usdPerDay,
    variance:
      (effectiveDays * observed + ASSUMED_VARIATION_DAYS * assumed) /
      (effectiveDays - 1 + ASSUMED_VARIATION_DAYS),
    effectiveDays,
    averageAge: days.reduce((s, d, i) => s + d.age * weights[i], 0) / weightSum,
    changePerDay,
    changeError: average * (trend?.error ?? 0),
  };
}

interface SpendTrend {
  /** Change per day and its error, as a share of average daily spend. */
  changePerDay: number;
  error: number;
}

function sumOfSquares(values: readonly number[]): number {
  const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
  return values.reduce((s, v) => s + (v - mean) ** 2, 0);
}

/**
 * Finds a steady rise or fall over the whole history. Returns null when there is none, or when one
 * step up or down explains the days clearly better than a straight line does.
 */
function findSteadyTrend(days: readonly SpendDay[]): SpendTrend | null {
  // Put weekdays and weekends on the same scale: 1 is an average day of its kind.
  const points: Array<{ age: number; value: number }> = [];
  for (const weekend of [false, true]) {
    const sameKind = days.filter((d) => d.weekend === weekend);
    const values = limitUnusualDays(sameKind.map((d) => d.spendUsd));
    const mean = values.reduce((s, v) => s + v, 0) / Math.max(1, values.length);
    if (mean > 0) sameKind.forEach((d, i) => points.push({ age: d.age, value: values[i] / mean }));
  }
  const count = points.length;
  if (count < TREND_MIN_DAYS) return null;
  points.sort((a, b) => b.age - a.age);

  const averageAge = points.reduce((s, p) => s + p.age, 0) / count;
  const averageValue = points.reduce((s, p) => s + p.value, 0) / count;
  const ageSpread = points.reduce((s, p) => s + (p.age - averageAge) ** 2, 0);
  const changePerDay =
    points.reduce((s, p) => s + (averageAge - p.age) * (p.value - averageValue), 0) / ageSpread;
  const errorAroundLine = points.reduce(
    (s, p) => s + (p.value - averageValue - changePerDay * (averageAge - p.age)) ** 2,
    0,
  );
  const error = Math.sqrt(errorAroundLine / (count - 2) / ageSpread);
  if (changePerDay === 0 || Math.abs(changePerDay) < TREND_SCORE * error) return null;

  const values = points.map((p) => p.value);
  for (let cut = 1; count - cut >= NEW_LEVEL_MIN_DAYS; cut += 1) {
    const errorAroundStep = sumOfSquares(values.slice(0, cut)) + sumOfSquares(values.slice(cut));
    if (errorAroundStep < STEP_OVER_TREND * errorAroundLine) return null;
  }
  return { changePerDay, error };
}

interface WeekPace {
  weekday: DailyPace;
  weekend: DailyPace;
}

function measureWeekPace(days: readonly SpendDay[]): WeekPace | null {
  const trend = findSteadyTrend(days);
  const current = trend ? days : daysAtCurrentLevel(days);
  const weekday = measurePace(current.filter((d) => !d.weekend), trend);
  const weekend = measurePace(current.filter((d) => d.weekend), trend);
  if (weekday && weekend) return { weekday, weekend };
  const known = weekday ?? weekend;
  if (!known) return null;

  // One kind of day has not been seen at this level yet. Keep the ratio between weekdays and
  // weekends from the older days, or treat them alike when there are none.
  const older = days.slice(0, days.length - current.length);
  const olderWeekday = measurePace(older.filter((d) => !d.weekend))?.usdPerDay ?? 0;
  const olderWeekend = measurePace(older.filter((d) => d.weekend))?.usdPerDay ?? 0;
  const bothSeen = olderWeekday > 0 && olderWeekend > 0;
  const ratio = !bothSeen ? 1 : weekday ? olderWeekend / olderWeekday : olderWeekday / olderWeekend;
  const estimated: DailyPace = {
    ...known,
    usdPerDay: known.usdPerDay * ratio,
    variance: known.variance * ratio ** 2,
    effectiveDays: 1,
  };
  return weekday ? { weekday, weekend: estimated } : { weekday: estimated, weekend: known };
}

/** Normal distribution, from Abramowitz and Stegun 7.1.26 (error below 1.5e-7). */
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
 * The month-end forecast. There is only this one, so every screen and report shows the same number.
 *
 * It takes what has been spent, then adds the current pace for each day that is left. The pace is
 * measured on up to 35 complete days, separately for weekdays and weekends. Recent days count more,
 * days from before a lasting change are left out, and one unusual day has a limited effect. Today is
 * left out because it is not over yet: it counts as a normal day, or as what has already been spent
 * if that is more.
 *
 * The likely range covers normal variation between days, how well the pace is known, and that the
 * pace can move. The share of the cap and the dates on which the cap is reached come from the same
 * day-by-day amounts.
 */
export function forecastMonthEnd(input: MonthEndForecastInput): MonthEndForecast {
  const todayMs = parseDateKey(input.todayKey) ?? 0;
  const monthStartMs = parseDateKey(input.monthStartDate) ?? todayMs;
  const nextMonthMs = parseDateKey(input.nextMonthStartDate) ?? todayMs + DAY_MS;

  let todaySpendUsd = 0;
  let summedMonthToDateUsd = 0;
  for (const point of input.dailySpend) {
    const ms = parseDateKey(String(point.date ?? '').slice(0, 10));
    if (ms === null || !Number.isFinite(point.spendUsd) || point.spendUsd <= 0) continue;
    if (ms === todayMs) todaySpendUsd += point.spendUsd;
    if (ms >= monthStartMs && ms <= todayMs) summedMonthToDateUsd += point.spendUsd;
  }
  const monthToDateUsd = Math.max(0, input.monthToDateUsd ?? summedMonthToDateUsd);

  let pace = measureWeekPace(listCompleteDays(input.dailySpend, todayMs));
  if (!pace) {
    // No complete day to measure. Fall back to the average of this month, or to today's spend.
    const earlierDays = Math.round((todayMs - monthStartMs) / DAY_MS);
    const earlierUsd = Math.max(0, monthToDateUsd - todaySpendUsd);
    const usdPerDay = earlierDays > 0 && earlierUsd > 0 ? earlierUsd / earlierDays : todaySpendUsd;
    const average: DailyPace = {
      usdPerDay,
      variance: (ASSUMED_VARIATION * usdPerDay) ** 2,
      effectiveDays: 1,
      averageAge: 1,
      changePerDay: 0,
      changeError: 0,
    };
    pace = { weekday: average, weekend: average };
  }

  const capUsd =
    input.monthlyCapUsd !== null && Number.isFinite(input.monthlyCapUsd)
      ? input.monthlyCapUsd
      : null;
  const downgradeUsd =
    capUsd !== null && capUsd > 0 ? (capUsd * (input.downgradePct ?? 90)) / 100 : null;
  const hardStopUsd =
    capUsd !== null && capUsd > 0 ? (capUsd * (input.hardStopPct ?? 100)) / 100 : null;

  let expectedUsd = monthToDateUsd;
  let variance = 0;
  let trendError = 0;
  let fadedDays = 0;
  let fade = 1;
  const daysLeft = { weekday: 0, weekend: 0 };
  const amountsToCome: number[] = [];
  let projectedDowngradeDate: string | null = null;
  let projectedHardStopDate: string | null = null;
  for (let ms = todayMs; ms < nextMonthMs; ms += DAY_MS) {
    const kind = isWeekendDay(ms) ? 'weekend' : 'weekday';
    const { usdPerDay, changePerDay, changeError, averageAge, variance: dayVariance } = pace[kind];
    if (ms > todayMs) {
      fade *= TREND_FADE;
      fadedDays += fade;
    }
    const wholeDay = Math.max(0, usdPerDay + changePerDay * fadedDays);
    const stillToCome = ms === todayMs ? Math.max(0, wholeDay - todaySpendUsd) : wholeDay;
    const shareOfDay = wholeDay > 0 ? stillToCome / wholeDay : 0;
    expectedUsd += stillToCome;
    variance += shareOfDay * dayVariance;
    trendError += shareOfDay * (averageAge + fadedDays) * changeError;
    daysLeft[kind] += shareOfDay;
    amountsToCome.push(stillToCome);
    if (downgradeUsd !== null && !projectedDowngradeDate && expectedUsd >= downgradeUsd) {
      projectedDowngradeDate = toDateKey(ms);
    }
    if (hardStopUsd !== null && !projectedHardStopDate && expectedUsd >= hardStopUsd) {
      projectedHardStopDate = toDateKey(ms);
    }
  }
  // The pace itself also moves from day to day, and each move affects all the days after it.
  const squares = amountsToCome.reduce((s, usd) => s + usd ** 2, 0);
  const relativeVariance = squares > 0 ? variance / squares : 0;
  let laterUsd = 0;
  for (const usd of amountsToCome.reverse()) {
    laterUsd += usd;
    variance += (PACE_DRIFT * laterUsd) ** 2 * relativeVariance;
  }
  // A pace that is a little wrong is wrong on every day that is left, so this part adds up faster.
  variance +=
    (daysLeft.weekday ** 2 * pace.weekday.variance) / pace.weekday.effectiveDays +
    (daysLeft.weekend ** 2 * pace.weekend.variance) / pace.weekend.effectiveDays +
    trendError ** 2;
  const spread = Math.sqrt(variance);

  let exhaustionProbabilityPct = 0;
  if (capUsd !== null) {
    if (capUsd <= 0) exhaustionProbabilityPct = expectedUsd > 0 ? 100 : 0;
    else if (monthToDateUsd >= capUsd) exhaustionProbabilityPct = 100;
    else if (spread <= 1e-9) exhaustionProbabilityPct = expectedUsd >= capUsd ? 100 : 0;
    else {
      const chance = 1 - standardNormalCdf((capUsd - expectedUsd) / spread);
      exhaustionProbabilityPct = Number((Math.max(0, Math.min(1, chance)) * 100).toFixed(1));
    }
  }

  const p50EomUsd = Number(expectedUsd.toFixed(2));
  return {
    p10EomUsd: Number(
      Math.min(p50EomUsd, Math.max(monthToDateUsd, expectedUsd - LIKELY_RANGE_Z * spread)).toFixed(2),
    ),
    p50EomUsd,
    p90EomUsd: Number(Math.max(p50EomUsd, expectedUsd + LIKELY_RANGE_Z * spread).toFixed(2)),
    exhaustionProbabilityPct,
    weekdayAvgUsd: Number(pace.weekday.usdPerDay.toFixed(2)),
    weekendAvgUsd: Number(pace.weekend.usdPerDay.toFixed(2)),
    monthToDateUsd: Number(monthToDateUsd.toFixed(4)),
    projectedEomUsd: p50EomUsd,
    projectedEomPct:
      capUsd !== null && capUsd > 0 ? computeUtilizationPct(p50EomUsd, capUsd, false) : null,
    projectedDowngradeDate,
    projectedHardStopDate,
    avgDailyBurnUsd: Number(
      ((pace.weekday.usdPerDay * 5 + pace.weekend.usdPerDay * 2) / 7).toFixed(4),
    ),
  };
}

export interface SavingsPart {
  category: FinOpsRecommendation['category'];
  usd: number;
}

/**
 * Computes combined non-overlapping monthly savings across triggered recommendations.
 * Shared by `/api/v1/home` and `/savings` so both views always report the exact same total.
 */
export function computeCombinedMonthlySavings(
  params: {
    whatIfBaseline: WhatIfBaseline;
    cacheTargetPct: number;
    models?: readonly ModelCatalogEntry[];
    defaultDowngradeModelId?: string | null;
  },
  activeRecommendations: readonly FinOpsRecommendation[],
): {
  combinedMonthlyUsd: number;
  hasOverlapReduction: boolean;
  naiveSumUsd: number;
  parts: SavingsPart[];
} {
  const withSavings = activeRecommendations.filter(
    (r) => typeof r.estimatedMonthlySavingsUsd === 'number' && r.estimatedMonthlySavingsUsd > 0,
  );
  if (withSavings.length === 0) {
    return { combinedMonthlyUsd: 0, hasOverlapReduction: false, naiveSumUsd: 0, parts: [] };
  }

  const naiveSumUsd = withSavings.reduce((s, r) => s + (r.estimatedMonthlySavingsUsd ?? 0), 0);
  if (withSavings.length === 1) {
    const only = Number(naiveSumUsd.toFixed(2));
    return {
      combinedMonthlyUsd: only,
      hasOverlapReduction: false,
      naiveSumUsd: only,
      parts: [{ category: withSavings[0].category, usd: only }],
    };
  }

  const hasRouting = withSavings.some((r) => r.category === 'model_routing');
  const hasCache = withSavings.some((r) => r.category === 'prompt_cache');
  const hasThinking = withSavings.some((r) => r.category === 'thinking_tax');
  const longContextSavings = withSavings
    .filter((r) => r.category === 'long_context')
    .reduce((s, r) => s + (r.estimatedMonthlySavingsUsd ?? 0), 0);

  const sortedBaselineTargets = [...params.whatIfBaseline.targetEconomyModels].sort(
    (a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m,
  );
  const preferredBaselineTarget = params.defaultDowngradeModelId
    ? params.whatIfBaseline.targetEconomyModels.find(
        (m) => m.modelId === params.defaultDowngradeModelId,
      )?.modelId
    : undefined;
  const liveCatalogTarget =
    params.models && params.models.length > 0
      ? resolveDynamicEconomyTarget(params.models, null, params.defaultDowngradeModelId)?.modelId
      : undefined;
  const liveTargetInBaseline = liveCatalogTarget
    ? params.whatIfBaseline.targetEconomyModels.find((m) => m.modelId === liveCatalogTarget)?.modelId
    : undefined;
  const defaultTarget =
    preferredBaselineTarget ??
    liveTargetInBaseline ??
    sortedBaselineTargets[0]?.modelId ??
    liveCatalogTarget ??
    pickCheapestEconomyModel(DEFAULT_1P_MODEL_CATALOG)?.modelId ??
    '';

  const sim = simulateWhatIfScenario(
    params.whatIfBaseline,
    {
      frontierShiftPct: hasRouting ? 40 : 0,
      targetEconomyModelId: defaultTarget,
      targetCacheHitPct: hasCache ? params.cacheTargetPct : 0,
      thinkingReductionPct: hasThinking ? 35 : 0,
      simulatedUserMonthlyCapUsd: null,
    },
    params.models,
  );

  // Scale long-context surcharge savings by the remaining non-shifted share so we never double-count.
  const remainingShare =
    sim.baselineMonthlyUsd > 0
      ? Math.max(0, sim.simulatedMonthlyUsd / sim.baselineMonthlyUsd)
      : 1;
  const adjustedLongContext = longContextSavings * remainingShare;

  const rawCombined = sim.monthlySavingsUsd + adjustedLongContext;
  const boundedCombined = Math.min(
    naiveSumUsd,
    sim.baselineMonthlyUsd > 0 ? sim.baselineMonthlyUsd : naiveSumUsd,
    rawCombined > 0 ? rawCombined : naiveSumUsd,
  );
  const combinedMonthlyUsd = Number(boundedCombined.toFixed(2));

  const raw: SavingsPart[] = [
    { category: 'model_routing', usd: sim.savingsByLever.modelRoutingUsd },
    { category: 'prompt_cache', usd: hasCache ? sim.savingsByLever.promptCacheUsd : 0 },
    { category: 'thinking_tax', usd: sim.savingsByLever.thinkingDisciplineUsd },
    { category: 'long_context', usd: adjustedLongContext },
  ];
  const rawSum = raw.reduce((sum, p) => sum + p.usd, 0);
  const parts =
    rawSum > 0
      ? raw
          .filter((p) => p.usd > 0)
          .map((p) => ({ ...p, usd: Number(((p.usd * combinedMonthlyUsd) / rawSum).toFixed(2)) }))
      : withSavings.map((r) => ({
          category: r.category,
          usd: Number((((r.estimatedMonthlySavingsUsd ?? 0) * combinedMonthlyUsd) / naiveSumUsd).toFixed(2)),
        }));

  // Reconcile 1-cent / 1-dollar rounding residual on the last part so parts add up to combinedMonthlyUsd.
  if (parts.length > 1) {
    const sumInit = parts.slice(0, -1).reduce((s, p) => s + p.usd, 0);
    parts[parts.length - 1] = {
      ...parts[parts.length - 1],
      usd: Number(Math.max(0, combinedMonthlyUsd - sumInit).toFixed(2)),
    };
  }

  return {
    combinedMonthlyUsd,
    parts,
    hasOverlapReduction: naiveSumUsd - combinedMonthlyUsd >= 1,
    naiveSumUsd: Number(naiveSumUsd.toFixed(2)),
  };
}
