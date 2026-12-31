import {
  ProjectTeamIdSchema,
  addDaysToDateKey,
  cleanBaseModelDisplayName,
  coalesceToolUsageEvents,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeSafeDailyPace,
  computeThroughputRates,
  computeUsageCost,
  computeUtilizationPct,
  formatBlockReason,
  getBillingMonthBounds,
  getDefaultModelPricing,
  microUsdToUsd,
  pickCheapestEconomyModel,
  resolveEffectiveMemberAllowance,
  resolveModelAlias,
  stripEffortSuffix,
  usageCostUsd,
  type BrokerBudgetAction,
  type BrokerDailyBurnPoint,
  type BrokerPersonalUsageResponse,
  type BrokerRecentRequestItem,
  type BrokerTopModelItem,
  type BrokerTopToolItem,
  type BrokerUsageDeviceItem,
  type BrokerUsageLimitScope,
  type BrokerUsageWindowSummary,
  isEvalClientSurface,
  type BudgetPolicy,
  type BudgetStatus,
  type BusinessUnit,
  type FinOpsEvent,
  type ModelCatalogEntry,
  type ModelProvider,
  type OpsSettings,
  type PersonalAllowanceMeta,
  type PersonalRecentRequestItem,
  type PersonalUsageTeamOption,
  type SharedPoolNotice,
  type Team,
  type ToolCategory,
  type ToolUsageEvent,
  type User,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  BoundedTtlLruCache,
  roundIsoToUtcDayStart,
  type BigQueryTelemetryService,
  type UserDailyRollup,
} from './bigqueryTelemetry.js';
import {
  computeDailyActiveTopup,
  getDateKeyInTz,
  getMonthKey,
  getPeriodKeys,
  getUtcDateKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from './budgetEngine.js';
import {
  isCohortExpired,
  makeFallbackPolicy,
  resolvePublicEndpoints,
  type AppServices,
} from '../routes/context.js';

const RECENT_REQUESTS_LIMIT = 20;
const RECENT_REQUESTS_FETCH_LIMIT = 40;
const RECENT_REQUESTS_LOOKBACK_DAYS = 7;
const PERSONAL_ROLLUP_LOOKBACK_DAYS = 30;
const PERSONAL_DETAILS_CACHE_TTL_MS = 5 * 60 * 1000;
const PERSONAL_DETAILS_CACHE_MAX_ENTRIES = 2_000;
const TOP_MODELS_BROKER_LIMIT = 6;
const TOP_TOOLS_BROKER_LIMIT = 8;

interface CachedPersonalDetailPayload {
  userRawTools: ToolUsageEvent[];
  recentEvents: FinOpsEvent[];
}

interface PersonalDetailCacheBucket {
  cache: BoundedTtlLruCache<{ expiresAtMs: number; value: CachedPersonalDetailPayload }>;
  inflight: Map<string, Promise<CachedPersonalDetailPayload>>;
}

const personalDetailsCacheByBq = new WeakMap<BigQueryTelemetryService, PersonalDetailCacheBucket>();

function getPersonalDetailCacheBucket(
  bqTelemetry: BigQueryTelemetryService,
): PersonalDetailCacheBucket {
  let bucket = personalDetailsCacheByBq.get(bqTelemetry);
  if (!bucket) {
    bucket = {
      cache: new BoundedTtlLruCache<{ expiresAtMs: number; value: CachedPersonalDetailPayload }>(
        PERSONAL_DETAILS_CACHE_MAX_ENTRIES,
      ),
      inflight: new Map<string, Promise<CachedPersonalDetailPayload>>(),
    };
    personalDetailsCacheByBq.set(bqTelemetry, bucket);
  }
  return bucket;
}

interface SharedRollupScopeTotals {
  dailyByUser: Map<string, number>;
  monthlyByUser: Map<string, number>;
  monthlyByTeam: Map<string, number>;
  monthlyByBu: Map<string, number>;
  monthlyByOrg: Map<string, number>;
}

const sharedRollupScopeIndex = new WeakMap<
  Map<string, UserDailyRollup>,
  Map<string, SharedRollupScopeTotals>
>();

function getSharedRollupScopeTotals(
  rollup: Map<string, UserDailyRollup>,
  monthStartDate: string,
  todayKey: string,
): SharedRollupScopeTotals {
  let byWindow = sharedRollupScopeIndex.get(rollup);
  if (!byWindow) {
    byWindow = new Map();
    sharedRollupScopeIndex.set(rollup, byWindow);
  }
  const windowKey = `${monthStartDate}|${todayKey}`;
  const existing = byWindow.get(windowKey);
  if (existing) return existing;

  const totals: SharedRollupScopeTotals = {
    dailyByUser: new Map(),
    monthlyByUser: new Map(),
    monthlyByTeam: new Map(),
    monthlyByBu: new Map(),
    monthlyByOrg: new Map(),
  };
  for (const userEntry of rollup.values()) {
    for (const b of userEntry.buckets) {
      const usd = Number.isFinite(b.estimatedUsd) ? b.estimatedUsd : 0;
      if (usd === 0) continue;
      if (b.usageDate === todayKey && b.userId) {
        totals.dailyByUser.set(b.userId, (totals.dailyByUser.get(b.userId) ?? 0) + usd);
      }
      if (b.usageDate >= monthStartDate && b.usageDate <= todayKey) {
        if (b.userId) {
          totals.monthlyByUser.set(b.userId, (totals.monthlyByUser.get(b.userId) ?? 0) + usd);
        }
        if (b.teamId) {
          totals.monthlyByTeam.set(b.teamId, (totals.monthlyByTeam.get(b.teamId) ?? 0) + usd);
        }
        if (b.buId) {
          totals.monthlyByBu.set(b.buId, (totals.monthlyByBu.get(b.buId) ?? 0) + usd);
        }
        if (b.orgId) {
          totals.monthlyByOrg.set(b.orgId, (totals.monthlyByOrg.get(b.orgId) ?? 0) + usd);
        }
      }
    }
  }
  byWindow.set(windowKey, totals);
  return totals;
}

/**
 * Returns `YYYY-MM-DDT00:00:00.000Z` for `daysAgo` UTC days before `now`.
 */
export function getUtcDayStartDaysAgoIso(now: Date = new Date(), daysAgo = 0): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - daysAgo, 0, 0, 0, 0),
  ).toISOString();
}

export function isSyntheticProbeModel(model?: string | null): boolean {
  return Boolean(model && model.trim().toLowerCase().startsWith('__agy_probe_'));
}

export function isSyntheticProbeRecord(record: {
  servedModel?: string | null;
  requestedModel?: string | null;
  clientSurface?: string | null;
}): boolean {
  return (
    isSyntheticProbeModel(record.servedModel) ||
    isSyntheticProbeModel(record.requestedModel) ||
    isEvalClientSurface(record.clientSurface)
  );
}

export function normalizeBrokerBudgetAction(action?: string | null): BrokerBudgetAction {
  const upper = (action ?? '').trim().toUpperCase();
  if (upper === 'BLOCK' || upper === 'BLOCKED') return 'blocked';
  if (upper === 'DOWNGRADE' || upper === 'DOWNGRADED') return 'downgraded';
  return 'allowed';
}

function computeTimezoneOffsetMs(utcMs: number, safeTz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(new Date(utcMs));
  const py = Number(parts.find((p) => p.type === 'year')?.value ?? 1970);
  const pm = Number(parts.find((p) => p.type === 'month')?.value ?? 1);
  const pd = Number(parts.find((p) => p.type === 'day')?.value ?? 1);
  const rawHour = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const ph = rawHour === 24 ? 0 : rawHour;
  const pmin = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  const psec = Number(parts.find((p) => p.type === 'second')?.value ?? 0);
  const asUtcMs = Date.UTC(py, pm - 1, pd, ph, pmin, psec, 0);
  return asUtcMs - utcMs;
}

/**
 * Returns the exact UTC ISO timestamp for `00:00:00` local time on `YYYY-MM-DD` in `tz`,
 * using a 2-pass offset refinement so DST transition boundaries resolve accurately.
 */
export function getExactLocalMidnightIsoInTz(dateKey: string, tz?: string | null): string {
  const safeTz = normalizeTimeZone(tz);
  const [y, m, d] = dateKey.split('-').map(Number);
  const approxUtcMs = Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  if (safeTz === 'UTC') {
    return new Date(approxUtcMs).toISOString();
  }
  const offset1 = computeTimezoneOffsetMs(approxUtcMs, safeTz);
  const guess1 = approxUtcMs - offset1;
  const offset2 = computeTimezoneOffsetMs(guess1, safeTz);
  return new Date(approxUtcMs - offset2).toISOString();
}

/**
 * Returns the UTC ISO timestamp of the next local midnight in `tz` (strictly after `now`).
 */
export function getNextDailyResetIsoInTz(
  now: Date = new Date(),
  tz?: string | null,
): string {
  const safeTz = normalizeTimeZone(tz);
  const todayKey = getDateKeyInTz(now, safeTz);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const nextDateKey = getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td + 1)));
  return getExactLocalMidnightIsoInTz(nextDateKey, safeTz);
}

/**
 * Returns the UTC ISO timestamp at which the next billing month starts: 00:00 local time in `tz` on
 * the billing start day, or on the 1st when none is set.
 */
export function getNextMonthlyResetIsoInTz(
  now: Date = new Date(),
  tz?: string | null,
  billingCycleStartDay = 1,
): string {
  const safeTz = normalizeTimeZone(tz);
  const startDay = normalizeBillingCycleStartDay(billingCycleStartDay);
  const { nextStartDate } = getBillingMonthBounds(getMonthKey(now, safeTz, startDay), startDay);
  return getExactLocalMidnightIsoInTz(nextStartDate, safeTz);
}

/** The last 14 days up to today, oldest first. */
export function getBurnDayKeys(todayKey: string): string[] {
  return Array.from({ length: 14 }, (_, i) => addDaysToDateKey(todayKey, i - 13));
}

function inferModelProvider(
  modelId: string,
  catalogById?: Map<string, ModelCatalogEntry>,
  fallbackProvider?: ModelProvider,
): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const { baseModelId } = stripEffortSuffix(resolved);
  const resolvedBase = resolveModelAlias(baseModelId);
  const entry =
    catalogById?.get(resolvedBase) ??
    catalogById?.get(resolved) ??
    getDefaultModelPricing(resolvedBase) ??
    getDefaultModelPricing(resolved);
  if (entry) return entry.provider;
  const lower = resolvedBase.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  if (lower.includes('llama') || lower.includes('meta/')) return 'meta';
  if (lower.includes('mistral') || lower.includes('codestral') || lower.includes('mixtral')) {
    return 'mistral';
  }
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('qwen') || lower.includes('qwq')) return 'qwen';
  if (lower.includes('glm') || lower.includes('zai')) return 'zai';
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'moonshot';
  if (lower.includes('minimax')) return 'minimax';
  if (lower.includes('jamba') || lower.includes('ai21')) return 'ai21';
  if (lower.includes('palmyra') || lower.includes('writer')) return 'writer';
  if (lower.includes('gemini')) return 'google';
  return fallbackProvider ?? 'google';
}

export function resolveModelDisplayMeta(
  modelId: string,
  catalogById?: Map<string, ModelCatalogEntry>,
  fallbackProvider?: ModelProvider,
): { displayName: string; provider: ModelProvider } {
  const raw = (modelId ?? '').trim();
  if (!raw) {
    return { displayName: '', provider: fallbackProvider ?? 'google' };
  }

  const { baseModelId: rawBase, effort: rawEffort } = stripEffortSuffix(raw);
  const resolved = resolveModelAlias(raw);
  const { baseModelId: resolvedStrippedBase, effort: resolvedEffort } = stripEffortSuffix(resolved);
  const hasEffort = resolvedEffort !== null || rawEffort !== null;
  const baseModelId = hasEffort ? resolveModelAlias(resolvedStrippedBase) : resolved;

  const entry = hasEffort
    ? (catalogById?.get(baseModelId) ??
        catalogById?.get(resolvedStrippedBase) ??
        getDefaultModelPricing(baseModelId) ??
        catalogById?.get(resolved) ??
        getDefaultModelPricing(resolved))
    : (catalogById?.get(resolved) ??
        catalogById?.get(raw) ??
        getDefaultModelPricing(resolved));

  const lookupBaseId = baseModelId || resolved || rawBase || raw;
  const displayName = entry
    ? cleanBaseModelDisplayName(entry.displayName, lookupBaseId)
    : cleanBaseModelDisplayName(undefined, lookupBaseId);
  const provider = entry?.provider ?? inferModelProvider(lookupBaseId, catalogById, fallbackProvider);

  return { displayName, provider };
}

export interface PersonalToolStat {
  toolName: string;
  category: ToolCategory;
  mcpServer: string | null;
  invocations: number;
  errorCount: number;
  errorRatePct: number;
  avgDurationMs: number | null;
}

export function computePersonalToolStats(rawTools: ToolUsageEvent[]): PersonalToolStat[] {
  const toolMap = new Map<
    string,
    {
      category: ToolCategory;
      mcpServer: string | null;
      count: number;
      errors: number;
      durSum: number;
      durCnt: number;
    }
  >();

  for (const tev of coalesceToolUsageEvents(rawTools).events) {
    if (tev.eventKind !== 'tool_execution') continue;
    const cur = toolMap.get(tev.toolName) ?? {
      category: tev.toolCategory,
      mcpServer: tev.mcpServer,
      count: 0,
      errors: 0,
      durSum: 0,
      durCnt: 0,
    };
    cur.count += 1;
    if (tev.status === 'ERROR' || tev.status === 'DENIED') cur.errors += 1;
    if (typeof tev.durationMs === 'number' && tev.durationMs >= 0) {
      cur.durSum += tev.durationMs;
      cur.durCnt += 1;
    }
    toolMap.set(tev.toolName, cur);
  }

  return Array.from(toolMap.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .map(([toolName, v]) => ({
      toolName,
      category: v.category,
      mcpServer: v.mcpServer,
      invocations: v.count,
      errorCount: v.errors,
      errorRatePct: v.count > 0 ? Number(((v.errors / v.count) * 100).toFixed(1)) : 0,
      avgDurationMs: v.durCnt > 0 ? Math.round(v.durSum / v.durCnt) : null,
    }));
}

interface WindowAccumulator {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  spendUsd: number;
  cacheSavedUsd: number;
  requestCount: number;
  timedTokens: number;
  timedOutputTokens: number;
  timedDurationMs: number;
}

function createWindowAccumulator(): WindowAccumulator {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    spendUsd: 0,
    cacheSavedUsd: 0,
    requestCount: 0,
    timedTokens: 0,
    timedOutputTokens: 0,
    timedDurationMs: 0,
  };
}

function addBucketToWindow(
  acc: WindowAccumulator,
  params: {
    billableInputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    thinkingTokens: number;
    totalTokens: number;
    spendUsd: number;
    cacheSavedUsd: number;
    requestCount: number;
    latencyMs: number;
  },
): void {
  acc.inputTokens += params.billableInputTokens;
  acc.cachedInputTokens += params.cachedInputTokens;
  acc.outputTokens += params.outputTokens;
  acc.thinkingTokens += params.thinkingTokens;
  acc.totalTokens += params.totalTokens;
  acc.spendUsd += params.spendUsd;
  acc.cacheSavedUsd += params.cacheSavedUsd;
  acc.requestCount += params.requestCount;
  if (params.latencyMs > 0) {
    acc.timedTokens += params.totalTokens;
    acc.timedOutputTokens += params.outputTokens + params.thinkingTokens;
    acc.timedDurationMs += params.latencyMs;
  }
}

/**
 * Single token-weighted prompt cache hit rate formula (`cached / totalInput * 100`, rounded to 0.1%).
 * Reused across personal usage windows and summaries so every card agrees on the same rate.
 */
export function computeCacheHitRatePct(
  cachedInputTokens: number,
  totalInputTokens: number,
): number {
  const safeTotal = Number.isFinite(totalInputTokens) ? Math.max(0, totalInputTokens) : 0;
  if (safeTotal <= 0) return 0;
  const safeCached = Math.min(
    safeTotal,
    Number.isFinite(cachedInputTokens) ? Math.max(0, cachedInputTokens) : 0,
  );
  return Number(((safeCached / safeTotal) * 100).toFixed(1));
}

function finalizeWindow(acc: WindowAccumulator): BrokerUsageWindowSummary {
  const cacheHitRatePct = computeCacheHitRatePct(
    acc.cachedInputTokens,
    acc.inputTokens + acc.cachedInputTokens,
  );
  const { outputTokPerSec } = computeThroughputRates({
    timedTokens: acc.timedTokens,
    timedOutputTokens: acc.timedOutputTokens,
    timedDurationMs: acc.timedDurationMs,
  });

  return {
    totalTokens: Math.round(acc.totalTokens),
    inputTokens: Math.round(acc.inputTokens),
    cachedInputTokens: Math.round(acc.cachedInputTokens),
    outputTokens: Math.round(acc.outputTokens),
    thinkingTokens: Math.round(acc.thinkingTokens),
    spendUsd: Number(acc.spendUsd.toFixed(6)),
    cacheSavedUsd: Number(acc.cacheSavedUsd.toFixed(6)),
    cacheHitRatePct,
    requestCount: Math.round(acc.requestCount),
    avgTokensPerSec: outputTokPerSec,
  };
}

export interface AggregatePersonalUsageBucketsInput {
  buckets: readonly UsageAnalyticsBucketRow[];
  catalogById: Map<string, ModelCatalogEntry>;
  todayKey: string;
  monthStartDate: string;
  burnDayKeys: readonly string[];
}

export interface PersonalUsageBucketAggregation {
  windows: {
    today: BrokerUsageWindowSummary;
    month: BrokerUsageWindowSummary;
    rolling14d: BrokerUsageWindowSummary;
  };
  dailyBurn14d: BrokerDailyBurnPoint[];
  topModels: BrokerTopModelItem[];
  coachingTopModels: Array<{
    modelId: string;
    displayName: string;
    provider: ModelProvider;
    spendUsd: number;
    spendSharePct: number;
    requestSharePct: number;
    requests: number;
  }>;
  personalInputTok: number;
  personalCachedTok: number;
  personalOutputCostUsd: number;
  personalThinkingCostUsd: number;
  personalReqsMtd: number;
  personalSpendMtd: number;
  /** Month-to-date token-weighted cache hit rate, identical to `windows.month.cacheHitRatePct`. */
  personalCacheHitRatePct: number;
  /** Spend on every day in the given buckets, for the month-end forecast. */
  dailySpend: Array<{ date: string; spendUsd: number }>;
}

export function aggregatePersonalUsageBuckets(
  input: AggregatePersonalUsageBucketsInput,
): PersonalUsageBucketAggregation {
  const { buckets, catalogById, todayKey, monthStartDate, burnDayKeys } = input;
  const dailyBurnMap = new Map(
    burnDayKeys.map((dk) => [dk, { spendUsd: 0, totalTokens: 0, requests: 0 }]),
  );

  const todayAcc = createWindowAccumulator();
  const monthAcc = createWindowAccumulator();
  const rolling14dAcc = createWindowAccumulator();

  let personalInputTok = 0;
  let personalCachedTok = 0;
  let personalOutputCostUsd = 0;
  let personalThinkingCostUsd = 0;
  let personalReqsMtd = 0;
  let personalSpendMtd = 0;
  const spendByDay = new Map<string, number>();
  const personalModelMap = new Map<
    string,
    { spendUsd: number; totalTokens: number; requests: number }
  >();

  for (const b of buckets) {
    if (isSyntheticProbeRecord(b)) continue;

    const cost = computeUsageCost(
      { ...b, servedModel: b.servedModel || b.requestedModel || 'unknown' },
      catalogById,
    );
    const { resolvedModel: resolved, totalUsd: usd, totalTokens } = cost;
    spendByDay.set(b.usageDate, (spendByDay.get(b.usageDate) ?? 0) + usd);
    const latencyMs =
      typeof b.totalLatencyMs === 'number' && Number.isFinite(b.totalLatencyMs) && b.totalLatencyMs > 0
        ? b.totalLatencyMs
        : 0;
    const reqCount = Number.isFinite(b.requestCount) ? Math.max(0, b.requestCount) : 0;

    const contribution = {
      billableInputTokens: cost.uncachedInputTokens,
      cachedInputTokens: cost.cachedInputTokens,
      outputTokens: cost.outputTokens,
      thinkingTokens: cost.thinkingTokens,
      totalTokens,
      spendUsd: usd,
      cacheSavedUsd: cost.cacheSavingsUsd,
      requestCount: reqCount,
      latencyMs,
    };

    if (b.usageDate === todayKey) {
      addBucketToWindow(todayAcc, contribution);
    }

    const dayCell = dailyBurnMap.get(b.usageDate);
    if (dayCell) {
      dayCell.spendUsd += usd;
      dayCell.totalTokens += totalTokens;
      dayCell.requests += reqCount;
      addBucketToWindow(rolling14dAcc, contribution);
    }

    if (b.usageDate >= monthStartDate && b.usageDate <= todayKey) {
      addBucketToWindow(monthAcc, contribution);
      personalInputTok += cost.totalInputTokens;
      personalCachedTok += cost.cachedInputTokens;
      personalOutputCostUsd += cost.outputCostUsd;
      personalThinkingCostUsd += cost.thinkingCostUsd;
      personalReqsMtd += reqCount;
      personalSpendMtd += usd;
      const mp = personalModelMap.get(resolved) ?? { spendUsd: 0, totalTokens: 0, requests: 0 };
      mp.spendUsd += usd;
      mp.totalTokens += totalTokens;
      mp.requests += reqCount;
      personalModelMap.set(resolved, mp);
    }
  }

  const sortedModels = Array.from(personalModelMap.entries()).sort((a, b) => {
    if (b[1].spendUsd !== a[1].spendUsd) return b[1].spendUsd - a[1].spendUsd;
    if (b[1].totalTokens !== a[1].totalTokens) return b[1].totalTokens - a[1].totalTokens;
    return b[1].requests - a[1].requests;
  });

  const topModels: BrokerTopModelItem[] = sortedModels
    .slice(0, TOP_MODELS_BROKER_LIMIT)
    .map(([mId, v]) => {
      const entry = catalogById.get(mId) ?? getDefaultModelPricing(mId);
      return {
        modelId: mId,
        displayName: entry?.displayName ?? mId,
        provider: entry?.provider ?? inferModelProvider(mId, catalogById),
        spendUsd: Number(v.spendUsd.toFixed(4)),
        totalTokens: Math.round(v.totalTokens),
        requests: Math.round(v.requests),
        spendSharePct:
          personalSpendMtd > 0 ? Number(((v.spendUsd / personalSpendMtd) * 100).toFixed(1)) : 0,
      };
    });

  const coachingTopModels = sortedModels.slice(0, 3).map(([mId, v]) => {
    const entry = catalogById.get(mId) ?? getDefaultModelPricing(mId);
    return {
      modelId: mId,
      displayName: entry?.displayName ?? mId,
      provider: entry?.provider ?? inferModelProvider(mId, catalogById),
      spendUsd: Number(v.spendUsd.toFixed(4)),
      spendSharePct:
        personalSpendMtd > 0 ? Number(((v.spendUsd / personalSpendMtd) * 100).toFixed(1)) : 0,
      requestSharePct:
        personalReqsMtd > 0 ? Number(((v.requests / personalReqsMtd) * 100).toFixed(1)) : 0,
      requests: Math.round(v.requests),
    };
  });

  const dailyBurn14d: BrokerDailyBurnPoint[] = burnDayKeys.map((dk) => {
    const c = dailyBurnMap.get(dk)!;
    return {
      date: dk,
      spendUsd: Number(c.spendUsd.toFixed(4)),
      totalTokens: Math.round(c.totalTokens),
      requests: Math.round(c.requests),
    };
  });

  const monthWindow = finalizeWindow(monthAcc);

  return {
    windows: {
      today: finalizeWindow(todayAcc),
      month: monthWindow,
      rolling14d: finalizeWindow(rolling14dAcc),
    },
    dailyBurn14d,
    topModels,
    coachingTopModels,
    personalInputTok,
    personalCachedTok,
    personalOutputCostUsd,
    personalThinkingCostUsd,
    personalReqsMtd: monthWindow.requestCount,
    personalSpendMtd,
    personalCacheHitRatePct: monthWindow.cacheHitRatePct,
    dailySpend: Array.from(spendByDay, ([date, spendUsd]) => ({ date, spendUsd })),
  };
}

function mapRecentRequest(
  ev: FinOpsEvent,
  catalogById?: Map<string, ModelCatalogEntry>,
): BrokerRecentRequestItem {
  const rawInput = Math.max(0, Math.round(ev.inputTokens || 0));
  const cachedInputTokens = Math.min(rawInput, Math.max(0, Math.round(ev.cachedInputTokens || 0)));
  const inputTokens = Math.max(0, rawInput - cachedInputTokens);
  const outputTokens = Math.max(0, Math.round(ev.outputTokens || 0));
  const thinkingTokens = Math.max(0, Math.round(ev.thinkingTokens || 0));
  const latencyMs = Math.max(0, Math.round(ev.latencyMs || 0));
  const tokensPerSec =
    latencyMs > 0 && outputTokens + thinkingTokens > 0
      ? computeThroughputRates({
          timedTokens: inputTokens + cachedInputTokens + outputTokens + thinkingTokens,
          timedOutputTokens: outputTokens + thinkingTokens,
          timedDurationMs: latencyMs,
        }).outputTokPerSec
      : 0;
  const costUsd = Number(usageCostUsd({ ...ev, hasSettledCost: true }).toFixed(6));
  const servedMeta = resolveModelDisplayMeta(
    ev.servedModel || ev.requestedModel,
    catalogById,
    ev.provider,
  );
  const requestedMeta = resolveModelDisplayMeta(
    ev.requestedModel || ev.servedModel,
    catalogById,
    ev.provider,
  );

  const budgetAction = normalizeBrokerBudgetAction(ev.budgetAction);
  const errorCode = ev.errorCode?.trim() || null;
  const triggeredScope = ev.triggeredScope?.trim() || null;
  const httpStatus =
    typeof ev.httpStatus === 'number' && Number.isFinite(ev.httpStatus) ? ev.httpStatus : 200;
  const isBlockedOrFailed =
    budgetAction === 'blocked' || Boolean(errorCode) || httpStatus >= 400;
  const formattedBlock = isBlockedOrFailed
    ? formatBlockReason({
        errorCode,
        triggeredScope,
        httpStatus,
        budgetAction: ev.budgetAction,
      })
    : null;

  return {
    requestId: ev.requestId,
    timestamp: ev.eventTs,
    requestedModel: ev.requestedModel,
    servedModel: ev.servedModel,
    servedDisplayName: servedMeta.displayName,
    requestedDisplayName: requestedMeta.displayName,
    provider: servedMeta.provider,
    budgetAction,
    errorCode,
    triggeredScope,
    httpStatus,
    blockCategory: formattedBlock?.category ?? null,
    blockReasonLabel: formattedBlock?.label ?? null,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    thinkingTokens,
    costUsd,
    latencyMs,
    tokensPerSec,
    clientSurface: ev.clientSurface || 'antigravity',
    traceId: ev.traceId || '',
  };
}

export function mapPersonalRecentRequests(
  events: readonly FinOpsEvent[],
  limit = RECENT_REQUESTS_LIMIT,
  catalogById?: Map<string, ModelCatalogEntry>,
): PersonalRecentRequestItem[] {
  return events
    .filter((ev) => !isSyntheticProbeRecord(ev))
    .sort((a, b) => Date.parse(b.eventTs) - Date.parse(a.eventTs))
    .slice(0, limit)
    .map((ev) => mapRecentRequest(ev, catalogById));
}

export interface PersonalRecentRequestsOptions {
  orgId?: string;
  buId?: string;
  teamId?: string;
  sinceIso?: string;
  now?: Date;
}

/**
 * Fetches and normalizes the last N real personal inference requests for a single user
 * (excluding synthetic `__agy_probe_*` probes), shared by `/api/v1/broker/me/usage` and `/api/v1/portal/me`.
 * Always bounds the scan to a UTC day-rounded 7-day lookback and attaches org/BU/team clustering keys
 * when available so BigQuery skips unrelated partitions and blocks.
 */
export async function fetchPersonalRecentRequests(
  services: AppServices,
  userId: string,
  limit = RECENT_REQUESTS_LIMIT,
  catalogById?: Map<string, ModelCatalogEntry>,
  options?: PersonalRecentRequestsOptions,
): Promise<PersonalRecentRequestItem[]> {
  const fetchLimit = Math.max(RECENT_REQUESTS_FETCH_LIMIT, limit * 2);
  const recentSinceIso = options?.sinceIso
    ? roundIsoToUtcDayStart(options.sinceIso)
    : getUtcDayStartDaysAgoIso(options?.now ?? new Date(), RECENT_REQUESTS_LOOKBACK_DAYS);
  const useBq = services.bqTelemetry.isFinOpsEnabled;

  let orgId = options?.orgId?.trim() || undefined;
  let buId = options?.buId?.trim() || undefined;
  let teamId = options?.teamId?.trim() || undefined;
  if (useBq && !orgId && !buId && !teamId) {
    const userRow = await services.repo.getUser(userId).catch(() => null);
    if (userRow) {
      orgId = userRow.orgId?.trim() || undefined;
      buId = userRow.buId?.trim() || undefined;
      teamId = userRow.teamId?.trim() || undefined;
    }
  }

  const sqlFilter = {
    ...(buId ? { buId } : {}),
    ...(teamId ? { teamId } : {}),
    userId,
    sinceIso: recentSinceIso,
    limit: fetchLimit,
  };
  const bqFilter = {
    ...(orgId ? { orgId } : {}),
    ...sqlFilter,
  };

  const [recentEventsRes, resolvedCatalogById] = await Promise.all([
    useBq
      ? services.bqTelemetry
          .listFinOpsEvents(bqFilter)
          .catch(() => services.repo.listFinOpsEvents(sqlFilter))
      : services.repo.listFinOpsEvents(sqlFilter),
    catalogById
      ? Promise.resolve(catalogById)
      : services.repo
          .listModels()
          .then((models) => new Map(models.map((m) => [resolveModelAlias(m.modelId), m])))
          .catch(() => new Map<string, ModelCatalogEntry>()),
  ]);
  return mapPersonalRecentRequests(recentEventsRes.events, limit, resolvedCatalogById);
}

function buildDailyLimitScope(params: {
  policy: BudgetPolicy;
  spendUsd: number;
  resetAtIso: string;
  now: Date;
}): BrokerUsageLimitScope {
  const { policy, spendUsd, resetAtIso, now } = params;
  const activeTopupUsd = computeDailyActiveTopup(policy, now.getTime()).sumUsd;
  const hasDailyCap =
    policy.dailyUsdLimit !== null &&
    policy.dailyUsdLimit !== undefined &&
    Number.isFinite(policy.dailyUsdLimit) &&
    policy.dailyUsdLimit >= 0;
  const uncapped = !hasDailyCap;
  const limitUsd = hasDailyCap
    ? Number((policy.dailyUsdLimit! + activeTopupUsd).toFixed(4))
    : 0;
  const utilizationPct = uncapped ? 0 : computeUtilizationPct(spendUsd, limitUsd, false);
  const remainingPct = uncapped
    ? 100
    : Number(Math.max(0, Math.min(100, 100 - utilizationPct)).toFixed(1));
  const status = uncapped
    ? 'healthy'
    : computeBudgetStatus(
        utilizationPct,
        {
          alertPct1: policy.alertPct1,
          downgradePct: policy.downgradePct,
          hardStopPct: policy.hardStopPct,
          monthlyUncapped: false,
        },
        null,
      );

  return {
    scope: 'user_daily',
    label: 'Daily Personal',
    spendUsd: Number(spendUsd.toFixed(6)),
    limitUsd,
    uncapped,
    utilizationPct,
    remainingPct,
    status,
    resetAtIso,
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    activeTopupUsd,
  };
}

function buildMonthlyLimitScope(params: {
  scope: 'user_monthly' | 'team_monthly' | 'bu_monthly';
  label: string;
  policy: BudgetPolicy;
  spendUsd: number;
  resetAtIso: string;
  now: Date;
}): BrokerUsageLimitScope {
  const { scope, label, policy, spendUsd, resetAtIso, now } = params;
  const activeTopupUsd = computeActiveTopupUsd(policy, now);
  const uncapped = Boolean(policy.monthlyUncapped);
  const limitUsd = uncapped ? 0 : computeEffectiveLimitUsd(policy, now);
  const utilizationPct = computeUtilizationPct(spendUsd, limitUsd, uncapped);
  const remainingPct = uncapped
    ? 100
    : Number(Math.max(0, Math.min(100, 100 - utilizationPct)).toFixed(1));
  const status = computeBudgetStatus(utilizationPct, policy, null);

  return {
    scope,
    label,
    spendUsd: Number(spendUsd.toFixed(6)),
    limitUsd,
    uncapped,
    utilizationPct,
    remainingPct,
    status,
    resetAtIso,
    downgradePct: policy.downgradePct,
    hardStopPct: policy.hardStopPct,
    activeTopupUsd,
  };
}

export function computeSharedPoolNotice(params: {
  teamStatus: BudgetStatus;
  teamName?: string;
  buStatus: BudgetStatus;
  buName?: string;
  orgStatus: BudgetStatus;
  orgName?: string;
  defaultDowngradeModelId?: string | null;
  catalogById?: Map<string, ModelCatalogEntry>;
  models?: readonly ModelCatalogEntry[];
}): SharedPoolNotice | null {
  const scopes: Array<{ scope: 'team' | 'bu' | 'org'; scopeName?: string; status: BudgetStatus }> = [
    { scope: 'team', scopeName: params.teamName, status: params.teamStatus },
    { scope: 'bu', scopeName: params.buName, status: params.buStatus },
    { scope: 'org', scopeName: params.orgName, status: params.orgStatus },
  ];

  // Blocked takes strict priority over downgraded (most specific scope first: team -> bu -> org)
  const blocked = scopes.find((s) => s.status === 'blocked');
  if (blocked) {
    return {
      scope: blocked.scope,
      ...(blocked.scopeName ? { scopeName: blocked.scopeName } : {}),
      state: 'blocked',
      downgradeModelName: null,
    };
  }

  const downgraded = scopes.find((s) => s.status === 'downgraded');
  if (downgraded) {
    let downgradeModelId = params.defaultDowngradeModelId?.trim() || null;
    if (!downgradeModelId && params.models && params.models.length > 0) {
      const enabledModels = params.models.filter(
        (m) => m.enabled && (m.lifecycleStatus ?? 'active') !== 'draft',
      );
      downgradeModelId = pickCheapestEconomyModel(enabledModels)?.modelId ?? null;
    }
    const downgradeModelName = downgradeModelId
      ? resolveModelDisplayMeta(downgradeModelId, params.catalogById).displayName || downgradeModelId
      : null;
    return {
      scope: downgraded.scope,
      ...(downgraded.scopeName ? { scopeName: downgraded.scopeName } : {}),
      state: 'downgraded',
      downgradeModelName,
    };
  }

  return null;
}

export function computePersonalAllowanceMeta(params: {
  userPolicy?: BudgetPolicy | null;
  teamPolicy?: BudgetPolicy | null;
  buPolicy?: BudgetPolicy | null;
  orgPolicy?: BudgetPolicy | null;
  opsSettings?: OpsSettings | null;
  scopeNames?: {
    orgId?: string;
    orgName?: string;
    buId?: string;
    buName?: string;
    teamId?: string;
    teamName?: string;
  };
  monthlySpendUsd: number;
  effectiveMonthlyLimitUsd: number;
  monthlyUncapped: boolean;
  now: Date;
  timeZone: string;
  billingCycleStartDay: number;
}): PersonalAllowanceMeta {
  const resolved = resolveEffectiveMemberAllowance({
    userPolicy: params.userPolicy,
    teamPolicy: params.teamPolicy,
    buPolicy: params.buPolicy,
    orgPolicy: params.orgPolicy,
    opsSettings: params.opsSettings,
    scopeNames: params.scopeNames,
  });
  const pace = computeSafeDailyPace({
    monthlySpendUsd: params.monthlySpendUsd,
    monthlyLimitUsd: params.monthlyUncapped ? null : params.effectiveMonthlyLimitUsd,
    monthlyUncapped: params.monthlyUncapped,
    now: params.now,
    timeZone: params.timeZone,
    billingCycleStartDay: params.billingCycleStartDay,
  });
  return {
    source: resolved.source,
    sourceScopeName: resolved.sourceScopeName,
    safeDailyPaceUsd: pace.safeDailyPaceUsd,
    daysRemainingInPeriod: pace.daysRemainingInPeriod,
  };
}

export interface ReadRequestedProjectTeamIdInput {
  headerValue?: string | string[] | null;
  queryValue?: string | string[] | null;
}

/**
 * Extracts and validates the requested project/team override ID from `X-AGY-Team-Id`
 * (preferred, matching Gateway attribution) or the `teamId` query parameter.
 * Returns `null` when missing or when the value fails `ProjectTeamIdSchema`.
 */
export function readRequestedProjectTeamId(
  input: ReadRequestedProjectTeamIdInput,
): string | null {
  const firstHeader = Array.isArray(input.headerValue) ? input.headerValue[0] : input.headerValue;
  const firstQuery = Array.isArray(input.queryValue) ? input.queryValue[0] : input.queryValue;
  const raw =
    typeof firstHeader === 'string' && firstHeader.trim().length > 0
      ? firstHeader
      : typeof firstQuery === 'string'
        ? firstQuery
        : '';
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = ProjectTeamIdSchema.safeParse(trimmed);
  return parsed.success ? parsed.data : null;
}

export type PersonalUsageViewer = Pick<User, 'userId' | 'role' | 'buId' | 'teamId'>;

export interface ResolvePersonalUsageTeamsOptions {
  /** Caller inspecting this profile; defaults to `user` for self-only endpoints. */
  viewer?: PersonalUsageViewer | null;
  requestedTeamId?: string | null;
  now?: Date;
  monthStartIso?: string;
  primaryTeam?: Team | null;
  primaryBu?: BusinessUnit | null;
  primaryTeamPolicy?: BudgetPolicy | null;
  primaryTeamMonthlySpendUsd?: number;
  bqMonthlyByTeam?: ReadonlyMap<string, number> | null;
  redactSharedPoolDollars?: boolean;
}

/**
 * Returns whether `viewer` may read unredacted monthly budget figures for `team`.
 * Matches `buildHierarchyTree` org-wide read roles (`org_admin`, `finops_viewer`, `security_auditor`),
 * BU-scoped visibility for `bu_admin`, and assigned-team visibility for `team_manager`.
 */
export function canViewerReadTeamBudget(
  viewer: PersonalUsageViewer,
  team: { teamId: string; buId?: string | null },
): boolean {
  if (
    viewer.role === 'org_admin' ||
    viewer.role === 'finops_viewer' ||
    viewer.role === 'security_auditor'
  ) {
    return true;
  }
  if (viewer.role === 'bu_admin') {
    return Boolean(viewer.buId && team.buId && team.buId === viewer.buId);
  }
  if (viewer.role === 'team_manager') {
    return Boolean(viewer.teamId && team.teamId === viewer.teamId);
  }
  return false;
}

/**
 * Returns whether `viewer` may read unredacted monthly budget figures for `buId`.
 * Matches `buildHierarchyTree` (`hideBuSpend` for `team_manager` and `developer`) while
 * keeping `bu_admin` strictly isolated to their own business unit.
 */
export function canViewerReadBuBudget(
  viewer: PersonalUsageViewer,
  buId: string | null | undefined,
): boolean {
  if (
    viewer.role === 'org_admin' ||
    viewer.role === 'finops_viewer' ||
    viewer.role === 'security_auditor'
  ) {
    return true;
  }
  if (viewer.role === 'bu_admin') {
    return Boolean(viewer.buId && buId && buId === viewer.buId);
  }
  return false;
}

export interface ResolvedPersonalUsageTeams {
  availableTeams: PersonalUsageTeamOption[];
  selectedTeamId: string | null;
  selectedTeamName: string | null;
  selectedTeam: Team | null;
  selectedBu: BusinessUnit | null;
  selectedTeamPolicy: BudgetPolicy | null;
  selectedTeamMonthlySpendUsd: number;
  isSecondarySelected: boolean;
}

function isTeamActiveForSelection(
  team: Team | null | undefined,
  nowMs: number,
): team is Team {
  return Boolean(team && team.active && !isCohortExpired(team.expiresAt, nowMs));
}

function buildTeamOption(params: {
  teamId: string;
  teamName: string;
  buId?: string | null;
  buName?: string | null;
  isPrimary: boolean;
  policy: BudgetPolicy;
  spendUsd: number;
  expiresAt?: string | null;
  now: Date;
  redactSharedPoolDollars: boolean;
}): PersonalUsageTeamOption {
  const uncapped = Boolean(params.policy.monthlyUncapped);
  const limitUsd = uncapped ? 0 : computeEffectiveLimitUsd(params.policy, params.now);
  const utilizationPct = computeUtilizationPct(params.spendUsd, limitUsd, uncapped);
  const base: PersonalUsageTeamOption = {
    teamId: params.teamId,
    teamName: params.teamName,
    ...(params.buId ? { buId: params.buId } : {}),
    ...(params.buName ? { buName: params.buName } : {}),
    isPrimary: params.isPrimary,
    monthlyUncapped: uncapped,
    expiresAt: params.expiresAt ?? null,
  };
  if (params.redactSharedPoolDollars) {
    return {
      ...base,
      monthlyLimitUsd: null,
      monthlySpentUsd: null,
      utilizationPct: null,
      redacted: true,
    };
  }
  return {
    ...base,
    monthlyLimitUsd: uncapped ? null : limitUsd,
    monthlySpentUsd: Number(params.spendUsd.toFixed(6)),
    utilizationPct,
  };
}

/**
 * Resolves the caller's active, non-expired primary and secondary team memberships for
 * project-budget attribution (`X-AGY-Team-Id`). Only verified memberships are returned;
 * an unknown, inactive, expired, or unauthorized `requestedTeamId` falls back to the
 * primary team without disclosing any other team's metadata.
 */
export async function resolvePersonalUsageTeams(
  services: AppServices,
  user: User,
  options?: ResolvePersonalUsageTeamsOptions,
): Promise<ResolvedPersonalUsageTeams> {
  const now = options?.now ?? new Date();
  const nowMs = now.getTime();
  const viewer: PersonalUsageViewer = options?.viewer ?? user;
  const isInspectingOther = viewer.userId !== user.userId;
  const forceRedact = options?.redactSharedPoolDollars === true;
  const shouldRedactTeam = (teamId: string, buId: string | null | undefined): boolean =>
    forceRedact || !canViewerReadTeamBudget(viewer, { teamId, buId });

  const normalizedRequested = readRequestedProjectTeamId({
    headerValue: options?.requestedTeamId,
  });

  const memberships =
    typeof services.repo.listUserMemberships === 'function'
      ? await services.repo.listUserMemberships(user.userId).catch(() => [])
      : [];

  const primaryTeam =
    options?.primaryTeam !== undefined
      ? options.primaryTeam
      : user.teamId
        ? await services.repo.getTeam(user.teamId).catch(() => null)
        : null;
  const primaryBu =
    options?.primaryBu !== undefined
      ? options.primaryBu
      : user.buId
        ? await services.repo.getBusinessUnit(user.buId).catch(() => null)
        : null;
  const primaryTeamPolicyRaw =
    options?.primaryTeamPolicy !== undefined
      ? options.primaryTeamPolicy
      : user.teamId
        ? await services.repo.getBudgetPolicy('team', user.teamId).catch(() => null)
        : null;
  const primaryTeamPolicy = primaryTeamPolicyRaw ?? makeFallbackPolicy('team', user.teamId);

  let monthStartIso = options?.monthStartIso;
  if (!monthStartIso) {
    const opsSettings = await services.repo.getOpsSettings();
    const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    monthStartIso = getPeriodKeys(now, tz, billingCycleStartDay).monthStartIso;
  }

  const primaryTeamId = primaryTeam?.teamId ?? user.teamId;
  const primaryTeamBuId = primaryTeam?.buId || user.buId;
  const primaryActive = isTeamActiveForSelection(primaryTeam, nowMs);
  const primaryCandidateVisible = primaryActive || (primaryTeam === null && Boolean(user.teamId));
  const includePrimary =
    primaryCandidateVisible &&
    (!isInspectingOther ||
      canViewerReadTeamBudget(viewer, { teamId: primaryTeamId, buId: primaryTeamBuId }));

  let primaryTeamMonthlySpendUsd = options?.primaryTeamMonthlySpendUsd;
  if (primaryTeamMonthlySpendUsd === undefined) {
    if (includePrimary && user.teamId && !shouldRedactTeam(primaryTeamId, primaryTeamBuId)) {
      const [sqlMicro, redisSnap] = await Promise.all([
        typeof services.repo.getSingleScopeSpendMicroUsd === 'function'
          ? services.repo
              .getSingleScopeSpendMicroUsd('team_monthly', user.teamId, monthStartIso)
              .catch(() => 0)
          : Promise.resolve(0),
        typeof services.budgetEngine.getLiveRedisSpendSnapshot === 'function'
          ? services.budgetEngine
              .getLiveRedisSpendSnapshot(
                { orgIds: [], buIds: [], teamIds: [user.teamId], userIds: [] },
                now,
              )
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      const redisMicro = redisSnap?.monthlyByTeam.get(user.teamId) ?? 0;
      const bqUsd = options?.bqMonthlyByTeam?.get(user.teamId) ?? 0;
      primaryTeamMonthlySpendUsd = Math.max(microUsdToUsd(sqlMicro), microUsdToUsd(redisMicro), bqUsd);
    } else {
      primaryTeamMonthlySpendUsd = 0;
    }
  }

  const seenTeamIds = new Set<string>();
  if (user.teamId) seenTeamIds.add(user.teamId);

  const secondaryMemberships = memberships.filter((m) => {
    const tid = (m.teamId ?? '').trim();
    if (!tid || seenTeamIds.has(tid)) return false;
    seenTeamIds.add(tid);
    return true;
  });

  const secondaryTeamsRaw =
    secondaryMemberships.length > 0
      ? await Promise.all(
          secondaryMemberships.map((m) => services.repo.getTeam(m.teamId).catch(() => null)),
        )
      : [];

  const activeSecondaryEntries: Array<{
    team: Team;
    membershipBuName?: string;
  }> = [];
  for (let i = 0; i < secondaryMemberships.length; i += 1) {
    const candidate = secondaryTeamsRaw[i];
    if (!isTeamActiveForSelection(candidate, nowMs)) continue;
    // When viewing someone else's profile, omit secondary teams outside the viewer's authorized scope.
    if (isInspectingOther && !canViewerReadTeamBudget(viewer, candidate)) continue;
    activeSecondaryEntries.push({
      team: candidate,
      membershipBuName: secondaryMemberships[i].buName,
    });
  }

  // Sort deterministically before picking an inactive/expired-primary fallback so it matches availableTeams[0].
  activeSecondaryEntries.sort((a, b) => {
    const nameCmp = a.team.name.localeCompare(b.team.name);
    return nameCmp !== 0 ? nameCmp : a.team.teamId.localeCompare(b.team.teamId);
  });

  const matchedSecondaryEntry = normalizedRequested
    ? (activeSecondaryEntries.find((e) => e.team.teamId === normalizedRequested) ?? null)
    : null;
  const fallbackSecondaryEntry =
    !matchedSecondaryEntry && !includePrimary && activeSecondaryEntries.length > 0
      ? activeSecondaryEntries[0]
      : null;
  const effectiveSelectedSecondaryEntry = matchedSecondaryEntry ?? fallbackSecondaryEntry;

  const extraBuIds = Array.from(
    new Set(
      activeSecondaryEntries
        .map((e) => e.team.buId)
        .filter((buId): buId is string => Boolean(buId) && buId !== user.buId),
    ),
  );
  // Fetch raw spend for any unredacted visible team and for the selected/fallback secondary team
  // (even when redacted) so callers can still compute accurate status and sharedPoolNotice.
  const spendTargetTeamIds = activeSecondaryEntries
    .filter(
      (e) =>
        !shouldRedactTeam(e.team.teamId, e.team.buId) ||
        e.team.teamId === effectiveSelectedSecondaryEntry?.team.teamId,
    )
    .map((e) => e.team.teamId);

  const [extraBusRaw, secondaryPoliciesRaw, secondaryRedisSnap, secondarySqlSpends] =
    activeSecondaryEntries.length > 0
      ? await Promise.all([
          Promise.all(
            extraBuIds.map((buId) => services.repo.getBusinessUnit(buId).catch(() => null)),
          ),
          Promise.all(
            activeSecondaryEntries.map((e) =>
              services.repo.getBudgetPolicy('team', e.team.teamId).catch(() => null),
            ),
          ),
          spendTargetTeamIds.length > 0 &&
          typeof services.budgetEngine.getLiveRedisSpendSnapshot === 'function'
            ? services.budgetEngine
                .getLiveRedisSpendSnapshot(
                  { orgIds: [], buIds: [], teamIds: spendTargetTeamIds, userIds: [] },
                  now,
                )
                .catch(() => null)
            : Promise.resolve(null),
          spendTargetTeamIds.length > 0 &&
          typeof services.repo.getSingleScopeSpendMicroUsd === 'function'
            ? Promise.all(
                spendTargetTeamIds.map((tid) =>
                  services.repo
                    .getSingleScopeSpendMicroUsd('team_monthly', tid, monthStartIso)
                    .catch(() => 0),
                ),
              )
            : Promise.resolve(spendTargetTeamIds.map(() => 0)),
        ])
      : [[], [], null, []];

  const buById = new Map<string, BusinessUnit>();
  if (primaryBu) buById.set(primaryBu.buId, primaryBu);
  for (let i = 0; i < extraBuIds.length; i += 1) {
    const buRow = extraBusRaw[i];
    if (buRow) buById.set(extraBuIds[i], buRow);
  }

  const sqlSpendByTeam = new Map<string, number>();
  for (let i = 0; i < spendTargetTeamIds.length; i += 1) {
    sqlSpendByTeam.set(spendTargetTeamIds[i], secondarySqlSpends[i] ?? 0);
  }

  const availableTeams: PersonalUsageTeamOption[] = [];
  if (includePrimary && primaryActive) {
    availableTeams.push(
      buildTeamOption({
        teamId: primaryTeam.teamId,
        teamName: primaryTeam.name,
        buId: primaryTeam.buId || user.buId,
        buName: primaryBu?.name ?? primaryTeam.buId ?? user.buId,
        isPrimary: true,
        policy: primaryTeamPolicy,
        spendUsd: primaryTeamMonthlySpendUsd,
        expiresAt: primaryTeam.expiresAt ?? null,
        now,
        redactSharedPoolDollars: shouldRedactTeam(primaryTeam.teamId, primaryTeam.buId || user.buId),
      }),
    );
  } else if (includePrimary && primaryTeam === null && user.teamId) {
    availableTeams.push(
      buildTeamOption({
        teamId: user.teamId,
        teamName: user.teamId,
        buId: user.buId,
        buName: primaryBu?.name ?? user.buId,
        isPrimary: true,
        policy: primaryTeamPolicy,
        spendUsd: primaryTeamMonthlySpendUsd,
        expiresAt: null,
        now,
        redactSharedPoolDollars: shouldRedactTeam(user.teamId, user.buId),
      }),
    );
  }

  const rawSpendByTeamId = new Map<string, number>();
  const policyByTeamId = new Map<string, BudgetPolicy>();

  for (let i = 0; i < activeSecondaryEntries.length; i += 1) {
    const { team: secTeam, membershipBuName } = activeSecondaryEntries[i];
    const secPolicy = secondaryPoliciesRaw[i] ?? makeFallbackPolicy('team', secTeam.teamId);
    const sqlMicro = sqlSpendByTeam.get(secTeam.teamId) ?? 0;
    const redisMicro = secondaryRedisSnap?.monthlyByTeam.get(secTeam.teamId) ?? 0;
    const bqUsd = options?.bqMonthlyByTeam?.get(secTeam.teamId) ?? 0;
    const secSpendUsd = Math.max(microUsdToUsd(sqlMicro), microUsdToUsd(redisMicro), bqUsd);

    rawSpendByTeamId.set(secTeam.teamId, secSpendUsd);
    policyByTeamId.set(secTeam.teamId, secPolicy);

    const secBu = buById.get(secTeam.buId);
    availableTeams.push(
      buildTeamOption({
        teamId: secTeam.teamId,
        teamName: secTeam.name,
        buId: secTeam.buId,
        buName: secBu?.name ?? membershipBuName ?? secTeam.buId,
        isPrimary: false,
        policy: secPolicy,
        spendUsd: secSpendUsd,
        expiresAt: secTeam.expiresAt ?? null,
        now,
        redactSharedPoolDollars: shouldRedactTeam(secTeam.teamId, secTeam.buId),
      }),
    );
  }

  if (effectiveSelectedSecondaryEntry) {
    const secTeam = effectiveSelectedSecondaryEntry.team;
    return {
      availableTeams,
      selectedTeamId: secTeam.teamId,
      selectedTeamName: secTeam.name,
      selectedTeam: secTeam,
      selectedBu: buById.get(secTeam.buId) ?? (secTeam.buId === user.buId ? primaryBu : null),
      selectedTeamPolicy: policyByTeamId.get(secTeam.teamId) ?? makeFallbackPolicy('team', secTeam.teamId),
      selectedTeamMonthlySpendUsd: rawSpendByTeamId.get(secTeam.teamId) ?? 0,
      isSecondarySelected: true,
    };
  }

  const primaryOption = availableTeams.find((t) => t.isPrimary) ?? null;
  if (primaryOption) {
    return {
      availableTeams,
      selectedTeamId: primaryOption.teamId,
      selectedTeamName: primaryOption.teamName,
      selectedTeam: primaryTeam,
      selectedBu: primaryBu,
      selectedTeamPolicy: primaryTeamPolicy,
      selectedTeamMonthlySpendUsd: primaryTeamMonthlySpendUsd,
      isSecondarySelected: false,
    };
  }

  return {
    availableTeams,
    selectedTeamId: null,
    selectedTeamName: null,
    selectedTeam: null,
    selectedBu: primaryBu,
    selectedTeamPolicy: primaryTeamPolicy,
    selectedTeamMonthlySpendUsd: 0,
    isSecondarySelected: false,
  };
}

export interface BuildBrokerPersonalUsageOptions {
  isRelay?: boolean;
  now?: Date;
  /** Optional `X-AGY-Team-Id` (or `teamId` query param) selecting an active primary or secondary team. */
  requestedTeamId?: string | null;
  /**
   * When `false`, skips all BigQuery queries (and SQL detail scans for buckets, tools, and recent
   * requests) and returns the Redis-backed budget snapshot with empty detail arrays and
   * `detailsLoaded: false`. Defaults to `true` for backwards compatibility.
   */
  includeDetails?: boolean;
}

export type BrokerPersonalUsageWithMetaResponse = BrokerPersonalUsageResponse & {
  detailsLoaded: boolean;
};

/**
 * Builds the strict self-only `BrokerPersonalUsageResponse` for an authenticated DPoP device.
 * Strictly O(1) scoped to `user.userId` (zero full-org user scans or cross-user data leakage).
 */
export async function buildBrokerPersonalUsage(
  services: AppServices,
  user: User,
  currentDeviceId: string | null,
  options?: BuildBrokerPersonalUsageOptions,
): Promise<BrokerPersonalUsageWithMetaResponse> {
  const now = options?.now ?? new Date();
  const includeDetails = options?.includeDetails ?? true;
  const opsSettings = await services.repo.getOpsSettings();
  const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
  const useBq = services.bqTelemetry.isFinOpsEnabled;
  const useBqTools = services.bqTelemetry.isToolUsageEnabled;

  const {
    dayKey: todayKey,
    monthKey,
    monthStartIso,
  } = getPeriodKeys(now, tz, billingCycleStartDay);
  const { startDate: monthStartDate } = getBillingMonthBounds(monthKey, billingCycleStartDay);
  const burnDayKeys = getBurnDayKeys(todayKey);
  const fourteenDaysAgoIso = getExactLocalMidnightIsoInTz(burnDayKeys[0], tz);
  const sinceIso = [monthStartIso, fourteenDaysAgoIso].sort()[0];
  const since30dDayIso = getUtcDayStartDaysAgoIso(now, PERSONAL_ROLLUP_LOOKBACK_DAYS);
  const recentSince7dIso = getUtcDayStartDaysAgoIso(now, RECENT_REQUESTS_LOOKBACK_DAYS);

  const bqUserScope = {
    ...(user.orgId ? { orgId: user.orgId } : {}),
    ...(user.buId ? { buId: user.buId } : {}),
    ...(user.teamId ? { teamId: user.teamId } : {}),
  };
  const sqlUserScope = {
    ...(user.buId ? { buId: user.buId } : {}),
    ...(user.teamId ? { teamId: user.teamId } : {}),
  };

  const loadPersonalDetails = async (): Promise<CachedPersonalDetailPayload> => {
    const fetchTools = () =>
      useBqTools
        ? services.bqTelemetry
            .listToolUsageEventsForRange({
              ...bqUserScope,
              userId: user.userId,
              sinceIso,
              eventKind: 'tool_execution',
              limit: 2000,
            })
            .catch(() =>
              services.repo
                .listToolUsageEvents({
                  ...sqlUserScope,
                  userId: user.userId,
                  sinceIso,
                  eventKind: 'tool_execution',
                  limit: 2000,
                })
                .then((r) => r.events)
                .catch(() => []),
            )
        : services.repo
            .listToolUsageEvents({
              ...sqlUserScope,
              userId: user.userId,
              sinceIso,
              eventKind: 'tool_execution',
              limit: 2000,
            })
            .then((r) => r.events)
            .catch(() => []);

    const fetchRecent = () =>
      (useBq
        ? services.bqTelemetry
            .listFinOpsEvents({
              ...bqUserScope,
              userId: user.userId,
              sinceIso: recentSince7dIso,
              limit: RECENT_REQUESTS_FETCH_LIMIT,
            })
            .catch(() =>
              services.repo.listFinOpsEvents({
                ...sqlUserScope,
                userId: user.userId,
                sinceIso: recentSince7dIso,
                limit: RECENT_REQUESTS_FETCH_LIMIT,
              }),
            )
        : services.repo.listFinOpsEvents({
            ...sqlUserScope,
            userId: user.userId,
            sinceIso: recentSince7dIso,
            limit: RECENT_REQUESTS_FETCH_LIMIT,
          })
      ).then((r) => r.events);

    const run = async (): Promise<CachedPersonalDetailPayload> => {
      const [userRawTools, recentEvents] = await Promise.all([fetchTools(), fetchRecent()]);
      return { userRawTools, recentEvents };
    };

    // Keep SQL-only mode immediately consistent; cache BigQuery-backed details per person for 5 min.
    if (!useBq && !useBqTools) {
      return run();
    }
    const bucket = getPersonalDetailCacheBucket(services.bqTelemetry);
    const cacheKey = JSON.stringify({
      userId: user.userId,
      orgId: user.orgId || null,
      buId: user.buId || null,
      teamId: user.teamId || null,
      sinceIso,
      recentSince7dIso,
      useBq,
      useBqTools,
      bqEpoch: services.bqTelemetry.cacheEpoch ?? 0,
    });
    const nowMs = now.getTime();
    const cached = bucket.cache.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return cached.value;
    }
    const existing = bucket.inflight.get(cacheKey);
    if (existing) {
      return existing;
    }
    const job = run()
      .then((value) => {
        bucket.cache.set(cacheKey, {
          expiresAtMs: nowMs + PERSONAL_DETAILS_CACHE_TTL_MS,
          value,
        });
        return value;
      })
      .finally(() => {
        bucket.inflight.delete(cacheKey);
      });
    bucket.inflight.set(cacheKey, job);
    return job;
  };

  const [
    userScopeSnaps,
    org,
    bu,
    team,
    userPolicyRaw,
    teamPolicyRaw,
    buPolicyRaw,
    orgPolicyRaw,
    models,
    activeDevices,
    sharedRollup,
    personalDetails,
  ] = await Promise.all([
    services.budgetEngine.getUserScopeSnapshots(user, undefined, now),
    services.repo.getOrganization(user.orgId),
    services.repo.getBusinessUnit(user.buId),
    services.repo.getTeam(user.teamId),
    services.repo.getBudgetPolicy('user', user.userId),
    services.repo.getBudgetPolicy('team', user.teamId),
    services.repo.getBudgetPolicy('bu', user.buId),
    services.repo.getBudgetPolicy('org', user.orgId),
    services.repo.listModels(),
    services.repo.listActiveDevicesForUser(user.userId),
    includeDetails && useBq
      ? services.bqTelemetry
          .getSharedPersonalDailyUsageRollup({
            monthStartIso,
            since30dDayIso,
            timeZone: tz,
          })
          .catch(() => null)
      : Promise.resolve(null),
    includeDetails
      ? loadPersonalDetails()
      : Promise.resolve<CachedPersonalDetailPayload>({ userRawTools: [], recentEvents: [] }),
  ]);

  const userBuckets: UsageAnalyticsBucketRow[] = !includeDetails
    ? []
    : sharedRollup !== null
      ? (sharedRollup.get(user.userId)?.buckets ?? [])
      : await services.repo
          .getUsageAnalyticsBuckets({ userId: user.userId, sinceIso }, tz)
          .catch(() => []);

  const catalogById = new Map(models.map((m) => [resolveModelAlias(m.modelId), m]));
  const aggregated = includeDetails
    ? aggregatePersonalUsageBuckets({
        buckets: userBuckets,
        catalogById,
        todayKey,
        monthStartDate,
        burnDayKeys,
      })
    : null;

  const topTools: BrokerTopToolItem[] = includeDetails
    ? computePersonalToolStats(personalDetails.userRawTools)
        .slice(0, TOP_TOOLS_BROKER_LIMIT)
        .map((t) => ({
          toolName: t.toolName,
          category: t.category,
          invocations: t.invocations,
          errorCount: t.errorCount,
        }))
    : [];

  const recentRequests: BrokerRecentRequestItem[] = includeDetails
    ? mapPersonalRecentRequests(personalDetails.recentEvents, RECENT_REQUESTS_LIMIT, catalogById)
    : [];

  const userPolicy = userPolicyRaw ?? makeFallbackPolicy('user', user.userId);
  const teamPolicy = teamPolicyRaw ?? makeFallbackPolicy('team', user.teamId);
  const buPolicy = buPolicyRaw ?? makeFallbackPolicy('bu', user.buId);
  const orgPolicy = orgPolicyRaw ?? makeFallbackPolicy('org', user.orgId);

  const userDailySnap = userScopeSnaps.find((s) => s.scope === 'user_daily');
  const userMonthlySnap = userScopeSnaps.find((s) => s.scope === 'user_monthly');
  const teamMonthlySnap = userScopeSnaps.find((s) => s.scope === 'team_monthly');
  const buMonthlySnap = userScopeSnaps.find((s) => s.scope === 'bu_monthly');
  const orgMonthlySnap = userScopeSnaps.find((s) => s.scope === 'org_monthly');

  const sharedScopeTotals =
    includeDetails && sharedRollup !== null
      ? getSharedRollupScopeTotals(sharedRollup, monthStartDate, todayKey)
      : null;

  const bqUserDailyUsd = sharedScopeTotals?.dailyByUser.get(user.userId) ?? 0;
  const bqUserMonthlyUsd = sharedScopeTotals?.monthlyByUser.get(user.userId) ?? 0;
  const bqTeamMonthlyUsd = sharedScopeTotals?.monthlyByTeam.get(user.teamId) ?? 0;
  const bqBuMonthlyUsd = sharedScopeTotals?.monthlyByBu.get(user.buId) ?? 0;
  const bqOrgMonthlyUsd = sharedScopeTotals?.monthlyByOrg.get(user.orgId) ?? 0;

  const dailySpendUsd = Math.max(
    userDailySnap?.spendAfterUsd ?? 0,
    bqUserDailyUsd,
    includeDetails && useBq && aggregated ? aggregated.windows.today.spendUsd : 0,
  );
  const monthlySpendUsd = Math.max(
    userMonthlySnap?.spendAfterUsd ?? 0,
    bqUserMonthlyUsd,
    includeDetails && useBq && aggregated ? aggregated.windows.month.spendUsd : 0,
  );
  const teamMonthlySpendUsd = Math.max(teamMonthlySnap?.spendAfterUsd ?? 0, bqTeamMonthlyUsd);
  const buMonthlySpendUsd = Math.max(buMonthlySnap?.spendAfterUsd ?? 0, bqBuMonthlyUsd);
  const orgMonthlySpendUsd = Math.max(orgMonthlySnap?.spendAfterUsd ?? 0, bqOrgMonthlyUsd);

  const dailyResetAtIso = getNextDailyResetIsoInTz(now, tz);
  const monthlyResetAtIso = getNextMonthlyResetIsoInTz(now, tz, billingCycleStartDay);

  const redactSharedPoolDollars = user.role === 'developer';
  const resolvedTeams = await resolvePersonalUsageTeams(services, user, {
    viewer: user,
    requestedTeamId: options?.requestedTeamId,
    now,
    monthStartIso,
    primaryTeam: team,
    primaryBu: bu,
    primaryTeamPolicy: teamPolicyRaw,
    primaryTeamMonthlySpendUsd: teamMonthlySpendUsd,
    bqMonthlyByTeam: sharedScopeTotals?.monthlyByTeam ?? null,
    redactSharedPoolDollars,
  });

  let activeTeam = team;
  let activeTeamPolicy = teamPolicy;
  let activeTeamMonthlySpendUsd = teamMonthlySpendUsd;
  let activeBu = bu;
  let activeBuPolicy = buPolicy;
  let activeBuMonthlySpendUsd = buMonthlySpendUsd;

  if (resolvedTeams.isSecondarySelected && resolvedTeams.selectedTeam) {
    activeTeam = resolvedTeams.selectedTeam;
    activeTeamPolicy =
      resolvedTeams.selectedTeamPolicy ?? makeFallbackPolicy('team', activeTeam.teamId);
    activeTeamMonthlySpendUsd = resolvedTeams.selectedTeamMonthlySpendUsd;
    if (activeTeam.buId && activeTeam.buId !== user.buId) {
      activeBu = resolvedTeams.selectedBu;
      const [secBuPolicyRaw, secBuSqlMicro, secBuRedisSnap] = await Promise.all([
        services.repo.getBudgetPolicy('bu', activeTeam.buId).catch(() => null),
        typeof services.repo.getSingleScopeSpendMicroUsd === 'function'
          ? services.repo
              .getSingleScopeSpendMicroUsd('bu_monthly', activeTeam.buId, monthStartIso)
              .catch(() => 0)
          : Promise.resolve(0),
        typeof services.budgetEngine.getLiveRedisSpendSnapshot === 'function'
          ? services.budgetEngine
              .getLiveRedisSpendSnapshot(
                { orgIds: [], buIds: [activeTeam.buId], teamIds: [], userIds: [] },
                now,
              )
              .catch(() => null)
          : Promise.resolve(null),
      ]);
      activeBuPolicy = secBuPolicyRaw ?? makeFallbackPolicy('bu', activeTeam.buId);
      const secBuRedisMicro = secBuRedisSnap?.monthlyByBu.get(activeTeam.buId) ?? 0;
      const secBuBqUsd = sharedScopeTotals?.monthlyByBu.get(activeTeam.buId) ?? 0;
      activeBuMonthlySpendUsd = Math.max(
        microUsdToUsd(secBuSqlMicro),
        microUsdToUsd(secBuRedisMicro),
        secBuBqUsd,
      );
    }
  }

  const dailyScope = buildDailyLimitScope({
    policy: userPolicy,
    spendUsd: dailySpendUsd,
    resetAtIso: dailyResetAtIso,
    now,
  });
  const monthlyScope = buildMonthlyLimitScope({
    scope: 'user_monthly',
    label: 'Monthly Personal',
    policy: userPolicy,
    spendUsd: monthlySpendUsd,
    resetAtIso: monthlyResetAtIso,
    now,
  });
  const rawTeamMonthlyScope = buildMonthlyLimitScope({
    scope: 'team_monthly',
    label: 'Team Pool',
    policy: activeTeamPolicy,
    spendUsd: activeTeamMonthlySpendUsd,
    resetAtIso: monthlyResetAtIso,
    now,
  });
  const rawBuMonthlyScope = buildMonthlyLimitScope({
    scope: 'bu_monthly',
    label: 'BU Pool',
    policy: activeBuPolicy,
    spendUsd: activeBuMonthlySpendUsd,
    resetAtIso: monthlyResetAtIso,
    now,
  });
  const orgLimitUsd = orgPolicy.monthlyUncapped ? 0 : computeEffectiveLimitUsd(orgPolicy, now);
  const orgUtilizationPct = computeUtilizationPct(
    orgMonthlySpendUsd,
    orgLimitUsd,
    Boolean(orgPolicy.monthlyUncapped),
  );
  const orgStatus = computeBudgetStatus(orgUtilizationPct, orgPolicy, null);

  const sharedPoolNotice = computeSharedPoolNotice({
    teamStatus: rawTeamMonthlyScope.status,
    teamName: activeTeam?.name ?? user.teamId,
    buStatus: rawBuMonthlyScope.status,
    buName: activeBu?.name ?? user.buId,
    orgStatus,
    orgName: org?.name ?? user.orgId,
    defaultDowngradeModelId: opsSettings.defaultDowngradeModelId,
    catalogById,
    models,
  });

  const allowanceMeta = computePersonalAllowanceMeta({
    userPolicy: userPolicyRaw,
    teamPolicy: teamPolicyRaw,
    buPolicy: buPolicyRaw,
    orgPolicy: orgPolicyRaw,
    opsSettings,
    scopeNames: {
      orgId: user.orgId,
      orgName: org?.name ?? user.orgId,
      buId: user.buId,
      buName: bu?.name ?? user.buId,
      teamId: user.teamId,
      teamName: team?.name ?? user.teamId,
    },
    monthlySpendUsd,
    effectiveMonthlyLimitUsd: monthlyScope.limitUsd ?? 0,
    monthlyUncapped: monthlyScope.uncapped,
    now,
    timeZone: tz,
    billingCycleStartDay,
  });

  const activeTeamId = activeTeam?.teamId ?? user.teamId;
  const activeTeamBuId = activeTeam?.buId || user.buId;
  const activeBuId = activeBu?.buId || activeTeamBuId;
  const redactTeamMonthly =
    redactSharedPoolDollars ||
    !canViewerReadTeamBudget(user, { teamId: activeTeamId, buId: activeTeamBuId });
  const redactBuMonthly = redactSharedPoolDollars || !canViewerReadBuBudget(user, activeBuId);

  const teamMonthlyScope: BrokerUsageLimitScope = redactTeamMonthly
    ? {
        ...rawTeamMonthlyScope,
        spendUsd: 0,
        limitUsd: null,
        utilizationPct: 0,
        remainingPct: 100,
        activeTopupUsd: 0,
        redacted: true,
      }
    : rawTeamMonthlyScope;
  const buMonthlyScope: BrokerUsageLimitScope = redactBuMonthly
    ? {
        ...rawBuMonthlyScope,
        spendUsd: 0,
        limitUsd: null,
        utilizationPct: 0,
        remainingPct: 100,
        activeTopupUsd: 0,
        redacted: true,
      }
    : rawBuMonthlyScope;

  const devices: BrokerUsageDeviceItem[] = activeDevices
    .map((d) => ({
      deviceId: d.deviceId,
      deviceName: d.deviceName,
      os: d.os,
      arch: d.arch,
      lastSeenAt: d.lastSeenAt,
      isCurrentDevice: currentDeviceId !== null && d.deviceId === currentDeviceId,
    }))
    .sort((a, b) => {
      if (a.isCurrentDevice !== b.isCurrentDevice) return a.isCurrentDevice ? -1 : 1;
      return Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
    });

  const endpoints = resolvePublicEndpoints(
    opsSettings,
    services.config,
    Boolean(options?.isRelay),
  );
  const portalUrl = endpoints.controlPlaneHost;
  const topUpUrl = portalUrl ? `${portalUrl}/?mode=portal&action=topup` : '/?mode=portal&action=topup';

  const windows = aggregated
    ? aggregated.windows
    : {
        today: {
          ...finalizeWindow(createWindowAccumulator()),
          spendUsd: Number(dailySpendUsd.toFixed(6)),
        },
        month: {
          ...finalizeWindow(createWindowAccumulator()),
          spendUsd: Number(monthlySpendUsd.toFixed(6)),
        },
        rolling14d: finalizeWindow(createWindowAccumulator()),
      };

  return {
    user: {
      userId: user.userId,
      email: user.email,
      displayName: user.displayName,
      teamName: team?.name ?? user.teamId,
      buName: bu?.name ?? user.buId,
      orgName: org?.name ?? user.orgId,
      role: user.role,
      cohortExpiresAt: team?.expiresAt ?? null,
    },
    currency: {
      code: opsSettings.displayCurrency ?? 'USD',
      exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
    },
    limits: {
      daily: dailyScope,
      monthly: monthlyScope,
      teamMonthly: teamMonthlyScope,
      buMonthly: buMonthlyScope,
    },
    windows,
    personalReqsMtd: windows.month.requestCount,
    dailyBurn14d: aggregated ? aggregated.dailyBurn14d : [],
    topModels: aggregated ? aggregated.topModels : [],
    topTools,
    recentRequests,
    devices,
    sharedPoolNotice,
    allowanceMeta,
    selectedTeamId: resolvedTeams.selectedTeamId,
    selectedTeamName: resolvedTeams.selectedTeamName,
    availableTeams: resolvedTeams.availableTeams,
    detailsLoaded: includeDetails,
    links: {
      portalUrl,
      topUpUrl,
    },
    syncedAt: now.toISOString(),
  };
}
