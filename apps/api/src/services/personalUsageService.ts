import {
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
  type BudgetPolicy,
  type BudgetStatus,
  type FinOpsEvent,
  type ModelCatalogEntry,
  type ModelProvider,
  type OpsSettings,
  type PersonalAllowanceMeta,
  type PersonalRecentRequestItem,
  type SharedPoolNotice,
  type ToolCategory,
  type ToolUsageEvent,
  type User,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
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
  makeFallbackPolicy,
  resolvePublicEndpoints,
  type AppServices,
} from '../routes/context.js';

const RECENT_REQUESTS_LIMIT = 20;
const RECENT_REQUESTS_FETCH_LIMIT = 40;
const TOP_MODELS_BROKER_LIMIT = 6;
const TOP_TOOLS_BROKER_LIMIT = 8;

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
    (record.clientSurface || '').trim().toLowerCase() === 'ops-model-preflight'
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

function finalizeWindow(acc: WindowAccumulator): BrokerUsageWindowSummary {
  const totalPromptTokens = acc.inputTokens + acc.cachedInputTokens;
  const cacheHitRatePct =
    totalPromptTokens > 0
      ? Number(((acc.cachedInputTokens / totalPromptTokens) * 100).toFixed(1))
      : 0;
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

    const contribution = {
      billableInputTokens: cost.uncachedInputTokens,
      cachedInputTokens: cost.cachedInputTokens,
      outputTokens: cost.outputTokens,
      thinkingTokens: cost.thinkingTokens,
      totalTokens,
      spendUsd: usd,
      cacheSavedUsd: cost.cacheSavingsUsd,
      requestCount: b.requestCount,
      latencyMs,
    };

    if (b.usageDate === todayKey) {
      addBucketToWindow(todayAcc, contribution);
    }

    const dayCell = dailyBurnMap.get(b.usageDate);
    if (dayCell) {
      dayCell.spendUsd += usd;
      dayCell.totalTokens += totalTokens;
      dayCell.requests += b.requestCount;
      addBucketToWindow(rolling14dAcc, contribution);
    }

    if (b.usageDate >= monthStartDate && b.usageDate <= todayKey) {
      addBucketToWindow(monthAcc, contribution);
      personalInputTok += cost.totalInputTokens;
      personalCachedTok += cost.cachedInputTokens;
      personalOutputCostUsd += cost.outputCostUsd;
      personalThinkingCostUsd += cost.thinkingCostUsd;
      personalReqsMtd += b.requestCount;
      personalSpendMtd += usd;
      const mp = personalModelMap.get(resolved) ?? { spendUsd: 0, totalTokens: 0, requests: 0 };
      mp.spendUsd += usd;
      mp.totalTokens += totalTokens;
      mp.requests += b.requestCount;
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

  return {
    windows: {
      today: finalizeWindow(todayAcc),
      month: finalizeWindow(monthAcc),
      rolling14d: finalizeWindow(rolling14dAcc),
    },
    dailyBurn14d,
    topModels,
    coachingTopModels,
    personalInputTok,
    personalCachedTok,
    personalOutputCostUsd,
    personalThinkingCostUsd,
    personalReqsMtd,
    personalSpendMtd,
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

/**
 * Fetches and normalizes the last N real personal inference requests for a single user
 * (excluding synthetic `__agy_probe_*` probes), shared by `/api/v1/broker/me/usage` and `/api/v1/portal/me`.
 */
export async function fetchPersonalRecentRequests(
  services: AppServices,
  userId: string,
  limit = RECENT_REQUESTS_LIMIT,
  catalogById?: Map<string, ModelCatalogEntry>,
): Promise<PersonalRecentRequestItem[]> {
  const fetchLimit = Math.max(RECENT_REQUESTS_FETCH_LIMIT, limit * 2);
  const [recentEventsRes, resolvedCatalogById] = await Promise.all([
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .listFinOpsEvents({ userId, limit: fetchLimit })
          .catch(() =>
            services.repo.listFinOpsEvents({
              userId,
              limit: fetchLimit,
            }),
          )
      : services.repo.listFinOpsEvents({
          userId,
          limit: fetchLimit,
        }),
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

/**
 * Builds the strict self-only `BrokerPersonalUsageResponse` for an authenticated DPoP device.
 * Strictly O(1) scoped to `user.userId` (zero full-org user scans or cross-user data leakage).
 */
export async function buildBrokerPersonalUsage(
  services: AppServices,
  user: User,
  currentDeviceId: string | null,
  options?: { isRelay?: boolean; now?: Date },
): Promise<BrokerPersonalUsageResponse> {
  const now = options?.now ?? new Date();
  const opsSettings = await services.repo.getOpsSettings();
  const tz = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
  const useBq = services.bqTelemetry.isFinOpsEnabled;

  const {
    dayKey: todayKey,
    monthKey,
    monthStartIso,
    dayStartIso,
  } = getPeriodKeys(now, tz, billingCycleStartDay);
  const { startDate: monthStartDate } = getBillingMonthBounds(monthKey, billingCycleStartDay);
  const burnDayKeys = getBurnDayKeys(todayKey);
  const fourteenDaysAgoIso = getExactLocalMidnightIsoInTz(burnDayKeys[0], tz);
  const sinceIso = [monthStartIso, fourteenDaysAgoIso].sort()[0];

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
    userBuckets,
    userRawTools,
    recentEventsRes,
    bqScopeRollup,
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
    useBq
      ? services.bqTelemetry
          .getUsageAnalyticsBuckets({ userId: user.userId, sinceIso }, tz)
          .catch(() =>
            services.repo.getUsageAnalyticsBuckets({ userId: user.userId, sinceIso }, tz),
          )
      : services.repo.getUsageAnalyticsBuckets({ userId: user.userId, sinceIso }, tz),
    services.bqTelemetry.isToolUsageEnabled
      ? services.bqTelemetry
          .listToolUsageEventsForRange({
            userId: user.userId,
            sinceIso,
            eventKind: 'tool_execution',
            limit: 2000,
          })
          .catch(() =>
            services.repo
              .listToolUsageEvents({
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
            userId: user.userId,
            sinceIso,
            eventKind: 'tool_execution',
            limit: 2000,
          })
          .then((r) => r.events)
          .catch(() => []),
    useBq
      ? services.bqTelemetry
          .listFinOpsEvents({ userId: user.userId, limit: RECENT_REQUESTS_FETCH_LIMIT })
          .catch(() =>
            services.repo.listFinOpsEvents({
              userId: user.userId,
              limit: RECENT_REQUESTS_FETCH_LIMIT,
            }),
          )
      : services.repo.listFinOpsEvents({
          userId: user.userId,
          limit: RECENT_REQUESTS_FETCH_LIMIT,
        }),
    useBq
      ? services.bqTelemetry
          .getScopeSpendSummary({ monthStartIso, dayStartIso })
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const catalogById = new Map(models.map((m) => [resolveModelAlias(m.modelId), m]));
  const aggregated = aggregatePersonalUsageBuckets({
    buckets: userBuckets,
    catalogById,
    todayKey,
    monthStartDate,
    burnDayKeys,
  });

  const personalToolStats = computePersonalToolStats(userRawTools);
  const topTools: BrokerTopToolItem[] = personalToolStats
    .slice(0, TOP_TOOLS_BROKER_LIMIT)
    .map((t) => ({
      toolName: t.toolName,
      category: t.category,
      invocations: t.invocations,
      errorCount: t.errorCount,
    }));

  const recentRequests: BrokerRecentRequestItem[] = mapPersonalRecentRequests(
    recentEventsRes.events,
    RECENT_REQUESTS_LIMIT,
    catalogById,
  );

  const userPolicy = userPolicyRaw ?? makeFallbackPolicy('user', user.userId);
  const teamPolicy = teamPolicyRaw ?? makeFallbackPolicy('team', user.teamId);
  const buPolicy = buPolicyRaw ?? makeFallbackPolicy('bu', user.buId);
  const orgPolicy = orgPolicyRaw ?? makeFallbackPolicy('org', user.orgId);

  const userDailySnap = userScopeSnaps.find((s) => s.scope === 'user_daily');
  const userMonthlySnap = userScopeSnaps.find((s) => s.scope === 'user_monthly');
  const teamMonthlySnap = userScopeSnaps.find((s) => s.scope === 'team_monthly');
  const buMonthlySnap = userScopeSnaps.find((s) => s.scope === 'bu_monthly');
  const orgMonthlySnap = userScopeSnaps.find((s) => s.scope === 'org_monthly');

  const bqUserDailyUsd = microUsdToUsd(bqScopeRollup?.dailyByUser.get(user.userId) ?? 0);
  const bqUserMonthlyUsd = microUsdToUsd(
    bqScopeRollup?.monthlyByUser.get(user.userId)?.spendMicroUsd ?? 0,
  );
  const bqTeamMonthlyUsd = microUsdToUsd(
    bqScopeRollup?.monthlyByTeam.get(user.teamId)?.spendMicroUsd ?? 0,
  );
  const bqBuMonthlyUsd = microUsdToUsd(
    bqScopeRollup?.monthlyByBu.get(user.buId)?.spendMicroUsd ?? 0,
  );
  const bqOrgMonthlyUsd = microUsdToUsd(
    bqScopeRollup?.monthlyByOrg.get(user.orgId)?.spendMicroUsd ?? 0,
  );

  const dailySpendUsd = Math.max(
    userDailySnap?.spendAfterUsd ?? 0,
    bqUserDailyUsd,
    useBq ? aggregated.windows.today.spendUsd : 0,
  );
  const monthlySpendUsd = Math.max(
    userMonthlySnap?.spendAfterUsd ?? 0,
    bqUserMonthlyUsd,
    useBq ? aggregated.windows.month.spendUsd : 0,
  );
  const teamMonthlySpendUsd = Math.max(teamMonthlySnap?.spendAfterUsd ?? 0, bqTeamMonthlyUsd);
  const buMonthlySpendUsd = Math.max(buMonthlySnap?.spendAfterUsd ?? 0, bqBuMonthlyUsd);
  const orgMonthlySpendUsd = Math.max(orgMonthlySnap?.spendAfterUsd ?? 0, bqOrgMonthlyUsd);

  const dailyResetAtIso = getNextDailyResetIsoInTz(now, tz);
  const monthlyResetAtIso = getNextMonthlyResetIsoInTz(now, tz, billingCycleStartDay);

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
    policy: teamPolicy,
    spendUsd: teamMonthlySpendUsd,
    resetAtIso: monthlyResetAtIso,
    now,
  });
  const rawBuMonthlyScope = buildMonthlyLimitScope({
    scope: 'bu_monthly',
    label: 'BU Pool',
    policy: buPolicy,
    spendUsd: buMonthlySpendUsd,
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
    teamName: team?.name ?? user.teamId,
    buStatus: rawBuMonthlyScope.status,
    buName: bu?.name ?? user.buId,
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

  const redactSharedPoolDollars = user.role === 'developer';
  const teamMonthlyScope: BrokerUsageLimitScope = redactSharedPoolDollars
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
  const buMonthlyScope: BrokerUsageLimitScope = redactSharedPoolDollars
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
    windows: aggregated.windows,
    dailyBurn14d: aggregated.dailyBurn14d,
    topModels: aggregated.topModels,
    topTools,
    recentRequests,
    devices,
    sharedPoolNotice,
    allowanceMeta,
    links: {
      portalUrl,
      topUpUrl,
    },
    syncedAt: now.toISOString(),
  };
}
