import crypto from 'node:crypto';
import {
  addDaysToDateKey,
  computeActivityHeatmapAndStreaks,
  computeThroughputRates,
  getBillingMonthBounds,
  getDefaultModelPricing,
  isCatalogModelPriced,
  resolveModelAlias,
  resolveReportingWindow,
  usageCostUsd,
  type ActivityEngagementSummary,
  type ActivityHeatmapDay,
  type AuthMethodBreakdownRow,
  type BillingPeriodClosureSnapshot,
  type ConcreteTelemetrySourceId,
  type DailyLedgerRow,
  type DirectAuthMethod,
  type HourlyDemandPoint,
  type LiteLlmNativeSyncSummary,
  type ModelCatalogEntry,
  type ModelProvider,
  type OpsSettings,
  type PeriodChargebackCostCenterRow,
  type TelemetrySourceHealth,
  type TelemetrySourceId,
  type TokenVelocityModelSpeed,
  type TokenVelocitySummary,
  type UsageTimeRange,
  type User,
  normalizeClientSurface,
} from '@agy/shared';
import type {
  EfficiencySignalRow,
  UsageAnalyticsBucketRow,
  UsageAnalyticsFilter,
} from '../db/repository.js';
import type { AppServices } from '../routes/context.js';
import {
  BoundedTtlLruCache,
  type BigQueryTelemetryService,
} from './bigqueryTelemetry.js';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthKey,
  normalizeTimeZone,
} from './budgetEngine.js';

/** Default TTL (ms) for shared analytics/FinOps finished-response caches. */
export const ANALYTICS_RESPONSE_CACHE_TTL_MS = 45_000;
/** Default max entries for bounded analytics/FinOps finished-response caches. */
export const ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES = 200;
/** Default TTL (ms) for shared raw telemetry bucket caches across concurrent endpoints. */
export const TELEMETRY_BUCKET_CACHE_TTL_MS = 45_000;
/** Safe user-facing message shown when primary usage telemetry fails to load. */
export const DEFAULT_DATA_UNAVAILABLE_REASON =
  'Usage numbers could not be loaded right now. Please try again.';

const TELEMETRY_BUCKET_CACHE_MAX_ENTRIES = 32;
const TELEMETRY_BUCKET_CACHE_MAX_TOTAL_ROWS = 300_000;

let nextObjectIdentityId = 1;
const objectIdentityIds = new WeakMap<object, number>();
function getObjectIdentityId(obj: object | null | undefined): number {
  if (!obj || typeof obj !== 'object') return 0;
  let id = objectIdentityIds.get(obj);
  if (id === undefined) {
    id = nextObjectIdentityId;
    nextObjectIdentityId += 1;
    objectIdentityIds.set(obj, id);
  }
  return id;
}

let globalFinopsCacheEpoch = 0;
const finopsCacheEpochByBq = new WeakMap<object, number>();

/**
 * Increments the FinOps/analytics cache epoch so subsequent reads bypass cached responses
 * after period closes, rebalances, rate-card updates, budget edits, or FX changes.
 */
export function bumpFinopsCacheEpoch(
  target?: Pick<AppServices, 'bqTelemetry'> | BigQueryTelemetryService | null,
): number {
  if (!target || typeof target !== 'object') {
    globalFinopsCacheEpoch += 1;
    return globalFinopsCacheEpoch;
  }
  const key = 'bqTelemetry' in target && target.bqTelemetry ? target.bqTelemetry : target;
  const next = (finopsCacheEpochByBq.get(key) ?? 0) + 1;
  finopsCacheEpochByBq.set(key, next);
  return globalFinopsCacheEpoch + next;
}

/** Returns the current FinOps/analytics cache epoch for a services instance. */
export function getFinopsCacheEpoch(
  services: Pick<AppServices, 'bqTelemetry'> | null | undefined,
): number {
  const bq = services?.bqTelemetry;
  const local = bq && typeof bq === 'object' ? (finopsCacheEpochByBq.get(bq) ?? 0) : 0;
  return globalFinopsCacheEpoch + local;
}

/** Normalizes RBAC viewer dimensions for shared analytics/FinOps cache keys. */
export function buildAnalyticsViewerKey(authUser: User | undefined): {
  role: string;
  orgId: string | null;
  buId: string | null;
  teamId: string | null;
  userId: string | null;
  viewerScope: string;
} {
  const viewerScope = !authUser
    ? 'anonymous'
    : authUser.role === 'developer'
      ? `developer:${authUser.userId}`
      : authUser.role === 'team_manager'
        ? `team_manager:${authUser.orgId}:${authUser.buId}:${authUser.teamId}`
        : authUser.role === 'bu_admin'
          ? `bu_admin:${authUser.orgId}:${authUser.buId}`
          : `${authUser.role}:${authUser.orgId}`;
  return {
    role: authUser?.role ?? 'anonymous',
    orgId: authUser?.orgId ?? null,
    buId:
      authUser?.role === 'bu_admin' || authUser?.role === 'team_manager'
        ? authUser.buId
        : null,
    teamId: authUser?.role === 'team_manager' ? authUser.teamId : null,
    userId: authUser?.role === 'developer' ? authUser.userId : null,
    viewerScope,
  };
}

export interface ScopedResponseCache<T> {
  getOrLoad(
    key: string,
    loader: () => Promise<T>,
    options?: { shouldCache?: (value: T) => boolean; ttlMs?: number },
  ): Promise<T>;
  clear(): void;
  readonly size: number;
}

/**
 * Bounded TTL LRU response cache with in-flight promise deduplication.
 * Callers sharing a cache key share one running computation; failed or rejected
 * results (and values where `shouldCache` returns false) are never stored.
 */
export function createScopedResponseCache<T>(
  maxEntries = ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
  defaultTtlMs = ANALYTICS_RESPONSE_CACHE_TTL_MS,
): ScopedResponseCache<T> {
  const store = new BoundedTtlLruCache<{ expiresAtMs: number; value: T }>(maxEntries);
  const inflight = new Map<string, Promise<T>>();

  return {
    get size() {
      return store.size;
    },
    clear() {
      store.clear();
      inflight.clear();
    },
    getOrLoad(key, loader, options) {
      const cached = store.get(key);
      if (cached && Date.now() < cached.expiresAtMs) {
        return Promise.resolve(cached.value);
      }
      const existing = inflight.get(key);
      if (existing) {
        return existing;
      }
      const ttlMs = options?.ttlMs ?? defaultTtlMs;
      const job = loader()
        .then((value) => {
          if (ttlMs > 0 && (!options?.shouldCache || options.shouldCache(value))) {
            store.set(key, {
              expiresAtMs: Date.now() + ttlMs,
              value,
            });
          }
          return value;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, job);
      return job;
    },
  };
}

/**
 * Resolves whether a reporting query targets a single billing month (and whether
 * that month is strictly before the current billing month).
 */
export function resolveSingleBillingMonthForWindow(params: {
  range: UsageTimeRange;
  month?: string;
  rangeStartDate: string;
  rangeEndDate: string;
  currentBillingMonth: string;
  billingCycleStartDay: number;
}): { billingMonth: string; isPastMonth: boolean } | null {
  if (params.month) {
    return {
      billingMonth: params.month,
      isPastMonth: params.month < params.currentBillingMonth,
    };
  }
  if (params.range === 'mtd') {
    return {
      billingMonth: params.currentBillingMonth,
      isPastMonth: false,
    };
  }
  if (params.range === 'last_month') {
    const [year, monthNum] = params.currentBillingMonth.split('-').map(Number);
    const prevMonth = new Date(Date.UTC(year, monthNum - 2, 1)).toISOString().slice(0, 7);
    return {
      billingMonth: prevMonth,
      isPastMonth: true,
    };
  }
  if (params.range === 'custom') {
    const candidate = getMonthKey(
      new Date(`${params.rangeStartDate}T00:00:00Z`),
      'UTC',
      params.billingCycleStartDay,
    );
    const { startDate, nextStartDate } = getBillingMonthBounds(
      candidate,
      params.billingCycleStartDay,
    );
    if (
      params.rangeStartDate === startDate &&
      params.rangeEndDate === addDaysToDateKey(nextStartDate, -1)
    ) {
      return {
        billingMonth: candidate,
        isPastMonth: candidate < params.currentBillingMonth,
      };
    }
  }
  return null;
}

/**
 * Selects rows from a closed billing-period snapshot that are strictly safe for the
 * requested scope. For `bu` scope, a shared cost center spanning multiple BUs is marked
 * ineligible so another BU's spend/budget is never disclosed.
 */
export function selectClosedSnapshotRowsForScope(
  snapshot: BillingPeriodClosureSnapshot,
  scopeType: 'org' | 'bu' | 'team' | 'user',
  scopeId: string,
): { eligible: boolean; rows: PeriodChargebackCostCenterRow[] } {
  if (scopeType === 'org') {
    return { eligible: true, rows: snapshot.costCenters };
  }
  if (scopeType === 'bu') {
    const matching = snapshot.costCenters.filter((row) => row.buIds.includes(scopeId));
    if (matching.some((row) => row.buIds.length !== 1)) {
      return { eligible: false, rows: [] };
    }
    return { eligible: true, rows: matching };
  }
  return { eligible: false, rows: [] };
}

interface CachedBucketEntry {
  scopeKey: string;
  sinceMs: number;
  untilMs: number | null;
  sinceDay: string;
  untilDay: string | null;
  exactDayAligned: boolean;
  expiresAtMs: number;
  rowCount: number;
  value: UsageAnalyticsBucketRow[];
}

interface InflightBucketEntry {
  scopeKey: string;
  sinceMs: number;
  untilMs: number | null;
  exactDayAligned: boolean;
  promise: Promise<UsageAnalyticsBucketRow[]>;
}

type DirectVertexResult = Awaited<
  ReturnType<BigQueryTelemetryService['getDirectVertexPaygBuckets']>
>;

interface TelemetryCacheBucket {
  customStore: Map<string, CachedBucketEntry>;
  customTotalRows: number;
  customInflight: Map<string, InflightBucketEntry>;
  directStore: Map<string, { expiresAtMs: number; rowCount: number; value: DirectVertexResult }>;
  directTotalRows: number;
  directInflight: Map<string, Promise<DirectVertexResult>>;
}

const telemetryCacheByBq = new WeakMap<object, TelemetryCacheBucket>();
const fallbackTelemetryCache: TelemetryCacheBucket = createEmptyTelemetryCacheBucket();

function createEmptyTelemetryCacheBucket(): TelemetryCacheBucket {
  return {
    customStore: new Map(),
    customTotalRows: 0,
    customInflight: new Map(),
    directStore: new Map(),
    directTotalRows: 0,
    directInflight: new Map(),
  };
}

function getTelemetryCacheBucket(
  services: Pick<AppServices, 'bqTelemetry'>,
): TelemetryCacheBucket {
  const bq = services.bqTelemetry;
  if (!bq || typeof bq !== 'object') return fallbackTelemetryCache;
  let bucket = telemetryCacheByBq.get(bq);
  if (!bucket) {
    bucket = createEmptyTelemetryCacheBucket();
    telemetryCacheByBq.set(bq, bucket);
  }
  return bucket;
}

function evictRowBudgeted<V extends { expiresAtMs: number; rowCount: number }>(
  store: Map<string, V>,
  currentTotalRows: number,
  incomingRows: number,
  nowMs: number,
): number {
  let total = currentTotalRows;
  for (const [k, entry] of store) {
    if (entry.expiresAtMs <= nowMs) {
      store.delete(k);
      total -= entry.rowCount;
    }
  }
  while (
    store.size > 0 &&
    (store.size >= TELEMETRY_BUCKET_CACHE_MAX_ENTRIES ||
      total + incomingRows > TELEMETRY_BUCKET_CACHE_MAX_TOTAL_ROWS)
  ) {
    const oldest = store.entries().next().value;
    if (!oldest) break;
    store.delete(oldest[0]);
    total -= oldest[1].rowCount;
  }
  return Math.max(0, total);
}

function sliceBucketsByDayRange(
  rows: readonly UsageAnalyticsBucketRow[],
  sinceDay: string,
  untilDay: string | null,
): UsageAnalyticsBucketRow[] {
  return rows.filter(
    (b) => b.usageDate >= sinceDay && (untilDay === null || b.usageDate < untilDay),
  );
}

function windowCovers(
  outerSinceMs: number,
  outerUntilMs: number | null,
  innerSinceMs: number,
  innerUntilMs: number | null,
): boolean {
  if (outerSinceMs > innerSinceMs) return false;
  if (outerUntilMs === null) return true;
  return innerUntilMs !== null && outerUntilMs >= innerUntilMs;
}

/**
 * Shared 45-second + in-flight deduplicated reader for raw `getUsageAnalyticsBuckets` rows.
 * Reuses exact or strictly covering day-aligned windows within the same normalized scope,
 * bounds retained memory by both entry count and total rows, and never caches failures.
 */
export function getCachedUsageAnalyticsBuckets(
  services: Pick<AppServices, 'bqTelemetry' | 'repo'>,
  filter: UsageAnalyticsFilter,
  timeZone?: string,
): Promise<UsageAnalyticsBucketRow[]> {
  const useBigQueryFinOps = Boolean(services.bqTelemetry.isFinOpsEnabled);
  const tz = normalizeTimeZone(timeZone);
  const sinceMs = Date.parse(filter.sinceIso);
  const untilIso = filter.untilIso ?? null;
  const untilMs = untilIso !== null ? Date.parse(untilIso) : null;
  const validBounds =
    Number.isFinite(sinceMs) && (untilMs === null || Number.isFinite(untilMs));

  const runQuery = () =>
    useBigQueryFinOps
      ? services.bqTelemetry.getUsageAnalyticsBuckets(filter, tz)
      : services.repo.getUsageAnalyticsBuckets(filter, tz);

  if (!validBounds) {
    return runQuery();
  }

  const sinceDay = getDateKeyInTz(new Date(sinceMs), tz);
  const untilDay = untilMs !== null ? getDateKeyInTz(new Date(untilMs), tz) : null;
  const exactDayAligned =
    getLocalMidnightIsoInTz(sinceDay, tz) === new Date(sinceMs).toISOString() &&
    (untilMs === null ||
      (untilDay !== null &&
        getLocalMidnightIsoInTz(untilDay, tz) === new Date(untilMs).toISOString()));

  const scopeKey = JSON.stringify({
    backend: useBigQueryFinOps ? 'bigquery' : 'sql',
    repoId: useBigQueryFinOps ? 0 : getObjectIdentityId(services.repo),
    bqEpoch: useBigQueryFinOps ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
    finopsEpoch: getFinopsCacheEpoch(services),
    orgId: filter.orgId ?? null,
    buId: filter.buId ?? null,
    teamId: filter.teamId ?? null,
    userId: filter.userId ?? null,
    modelId: filter.modelId ?? null,
    clientSurface: filter.clientSurface ?? null,
    tz,
  });
  const exactKey = `${scopeKey}|${sinceMs}|${untilMs ?? 'open'}`;
  const bucket = getTelemetryCacheBucket(services);
  const nowMs = Date.now();

  const exactCached = bucket.customStore.get(exactKey);
  if (exactCached && nowMs < exactCached.expiresAtMs) {
    bucket.customStore.delete(exactKey);
    bucket.customStore.set(exactKey, exactCached);
    return Promise.resolve(exactCached.value);
  }
  if (exactCached) {
    bucket.customStore.delete(exactKey);
    bucket.customTotalRows = Math.max(0, bucket.customTotalRows - exactCached.rowCount);
  }

  const exactInflight = bucket.customInflight.get(exactKey);
  if (exactInflight) {
    return exactInflight.promise;
  }

  if (exactDayAligned) {
    for (const [k, entry] of bucket.customStore) {
      if (nowMs >= entry.expiresAtMs) {
        bucket.customStore.delete(k);
        bucket.customTotalRows = Math.max(0, bucket.customTotalRows - entry.rowCount);
        continue;
      }
      if (
        entry.scopeKey === scopeKey &&
        entry.exactDayAligned &&
        windowCovers(entry.sinceMs, entry.untilMs, sinceMs, untilMs)
      ) {
        bucket.customStore.delete(k);
        bucket.customStore.set(k, entry);
        return Promise.resolve(sliceBucketsByDayRange(entry.value, sinceDay, untilDay));
      }
    }
    for (const entry of bucket.customInflight.values()) {
      if (
        entry.scopeKey === scopeKey &&
        entry.exactDayAligned &&
        windowCovers(entry.sinceMs, entry.untilMs, sinceMs, untilMs)
      ) {
        return entry.promise.then((rows) => sliceBucketsByDayRange(rows, sinceDay, untilDay));
      }
    }
  }

  const promise = runQuery()
    .then((rows) => {
      // Keep SQL-only mode immediately consistent across sequential writes (e.g. GET /api/v1/home
      // right after insertFinOpsEvent) while still deduplicating concurrent in-flight callers.
      if (useBigQueryFinOps && rows.length <= TELEMETRY_BUCKET_CACHE_MAX_TOTAL_ROWS) {
        const doneMs = Date.now();
        const existing = bucket.customStore.get(exactKey);
        if (existing) {
          bucket.customStore.delete(exactKey);
          bucket.customTotalRows = Math.max(0, bucket.customTotalRows - existing.rowCount);
        }
        bucket.customTotalRows = evictRowBudgeted(
          bucket.customStore,
          bucket.customTotalRows,
          rows.length,
          doneMs,
        );
        bucket.customStore.set(exactKey, {
          scopeKey,
          sinceMs,
          untilMs,
          sinceDay,
          untilDay,
          exactDayAligned,
          expiresAtMs: doneMs + TELEMETRY_BUCKET_CACHE_TTL_MS,
          rowCount: rows.length,
          value: rows,
        });
        bucket.customTotalRows += rows.length;
      }
      return rows;
    })
    .finally(() => {
      bucket.customInflight.delete(exactKey);
    });

  bucket.customInflight.set(exactKey, {
    scopeKey,
    sinceMs,
    untilMs,
    exactDayAligned,
    promise,
  });
  return promise;
}

/**
 * The selected period as local days and exact times, and the equally long period before it.
 * Every report uses this, so the same choice covers the same days everywhere.
 */
export function resolveUsageWindow(
  query: { range: UsageTimeRange; month?: string; from?: string; to?: string },
  now: Date,
  timeZone: string,
  billingCycleStartDay: number,
) {
  const todayKey = getDateKeyInTz(now, timeZone);
  const { dayKeys, previousKeys } = resolveReportingWindow({
    range: query.range,
    month: query.month,
    from: query.from,
    to: query.to,
    todayKey,
    billingMonth: getMonthKey(now, timeZone, billingCycleStartDay),
    billingCycleStartDay,
  });
  const rangeStartDate = dayKeys[0] ?? todayKey;
  const rangeEndDate = dayKeys[dayKeys.length - 1] ?? todayKey;
  return {
    todayKey,
    dayKeys,
    previousKeys,
    rangeStartDate,
    rangeEndDate,
    sinceIso: getLocalMidnightIsoInTz(rangeStartDate, timeZone),
    untilIso: getLocalMidnightIsoInTz(addDaysToDateKey(rangeEndDate, 1), timeZone),
    previousSinceIso: getLocalMidnightIsoInTz(previousKeys[0] ?? todayKey, timeZone),
  };
}

/** Requests past the prompt length from which this model charges more per token, and their cost. */
export function longContextUse(
  signals: Pick<
    EfficiencySignalRow,
    | 'over100kRequests'
    | 'over100kUsd'
    | 'over200kRequests'
    | 'over200kUsd'
    | 'over272kRequests'
    | 'over272kUsd'
  >,
  pricing: Pick<ModelCatalogEntry, 'longContextMultiplier' | 'longContextThreshold'> | undefined,
): { requests: number; costUsd: number } {
  if (!pricing || pricing.longContextMultiplier <= 1 || pricing.longContextThreshold <= 0) {
    return { requests: 0, costUsd: 0 };
  }
  if (pricing.longContextThreshold <= 100_000) {
    return { requests: signals.over100kRequests, costUsd: signals.over100kUsd };
  }
  if (pricing.longContextThreshold <= 200_000) {
    return { requests: signals.over200kRequests, costUsd: signals.over200kUsd };
  }
  return { requests: signals.over272kRequests, costUsd: signals.over272kUsd };
}

export interface UnifiedTelemetryParams {
  services: AppServices;
  opsSettings: OpsSettings;
  users: readonly User[];
  catalog: readonly ModelCatalogEntry[];
  primaryOrgId: string;
  source: TelemetrySourceId;
  windowKeys: string[];
  fetchSinceIso: string;
  /** Optional exclusive upper bound for usage bucket queries (ignored when includeHeatmap is true). */
  fetchUntilIso?: string;
  /** Set false for callers that do not use the 90-day heatmap to avoid scanning 90 days on SQLite/PG. */
  includeHeatmap?: boolean;
  /** Set false for callers that do not use the 24-hour demand series. */
  includeHourly?: boolean;
  /**
   * Set true when the caller loads custom gateway logs from a monthly BigQuery push-down rollup
   * (e.g. org/BU/team windows over 45 days) and must skip the per-person `getUsageAnalyticsBuckets` scan.
   * When true, `source === 'all'` will NOT fall back to LiteLLM buckets so gateway spend is not double-counted.
   */
  skipCustomBuckets?: boolean;
  hourlySinceIso: string;
  /** End of the hourly series, not included. */
  hourlyUntilIso?: string;
  filter: Omit<UsageAnalyticsFilter, 'sinceIso'>;
  providerFilter?: string;
  allowOrgWideLitellm: boolean;
  now: Date;
}

export interface UnifiedTelemetryResult {
  billingModel: 'vertex_payg';
  activeSource: TelemetrySourceId;
  /** Active source buckets (after anti-double-counting & provider filter) over the full fetched window */
  activeBuckets: UsageAnalyticsBucketRow[];
  /** Active source hourly series over `hourlySinceIso` */
  hourlySeries: HourlyDemandPoint[];
  /** Live health & totals for all 3 Vertex AI PAYG telemetry sources */
  sourceHealth: TelemetrySourceHealth[];
  /** Percentage drift between Source 1 (Custom Gateway Logs) and Source 2 (LiteLLM Native) */
  customVsLitellmDriftPct: number | null;
  /** LiteLLM OSS native summary preserved for backward compatibility */
  litellmNative: LiteLlmNativeSyncSummary;
  /** Additive throughput speed (`tok/s` & `TPM`) + sparkline + top-3 model speeds */
  velocity: TokenVelocitySummary;
  /** Rolling 90-day 5-level intensity calendar heatmap */
  activityHeatmap: ActivityHeatmapDay[];
  /** Engagement summary: active days, streaks, peak day, active time, favorite model, unpriced tokens */
  engagement: ActivityEngagementSummary;
  /** Per-day FinOps ledger with top model, source split, cache hit %, and day-over-day delta */
  dailyLedger: DailyLedgerRow[];
  /** Attribution across Gateway Virtual Key vs Direct Cloud Identity vs Direct BYOID WIF */
  authMethodBreakdown: AuthMethodBreakdownRow[];
  /** True when a required telemetry source failed to load. */
  degraded: boolean;
  /** True when primary usage numbers could not be loaded and zeros would be misleading. */
  dataUnavailable: boolean;
  /** Short safe user-facing reason when data could not be loaded, or null when healthy. */
  dataUnavailableReason: string | null;
}

function inferProvider(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (entry) return entry.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

function bucketTotalTokens(b: UsageAnalyticsBucketRow): number {
  return Math.max(0, b.inputTokens) + Math.max(0, b.outputTokens) + Math.max(0, b.thinkingTokens);
}

function emptyHourlySeries(): HourlyDemandPoint[] {
  return Array.from({ length: 24 }, (_, hour) => ({
    hour,
    requests: 0,
    usd: 0,
    tokens: 0,
    isOfficeHour: hour >= 9 && hour < 17,
  }));
}

function mergeHourlySeries(a: HourlyDemandPoint[], b: HourlyDemandPoint[]): HourlyDemandPoint[] {
  return Array.from({ length: 24 }, (_, hour) => {
    const ha = a[hour];
    const hb = b[hour];
    return {
      hour,
      requests: (ha?.requests ?? 0) + (hb?.requests ?? 0),
      usd: Number(((ha?.usd ?? 0) + (hb?.usd ?? 0)).toFixed(4)),
      tokens: Math.round((ha?.tokens ?? 0) + (hb?.tokens ?? 0)),
      isOfficeHour: hour >= 9 && hour < 17,
    };
  });
}

function applyPostFilters(
  rows: UsageAnalyticsBucketRow[],
  filter: Omit<UsageAnalyticsFilter, 'sinceIso'>,
  providerFilter: string | undefined,
  catalogById: Map<string, ModelCatalogEntry>,
): UsageAnalyticsBucketRow[] {
  return rows.filter((b) => {
    if (filter.modelId) {
      const target = resolveModelAlias(filter.modelId);
      if (
        resolveModelAlias(b.servedModel) !== target &&
        resolveModelAlias(b.requestedModel) !== target
      ) {
        return false;
      }
    }
    if (
      filter.clientSurface &&
      normalizeClientSurface(b.clientSurface) !== normalizeClientSurface(filter.clientSurface)
    ) {
      return false;
    }
    if (providerFilter && providerFilter !== 'all') {
      if (inferProvider(b.servedModel, catalogById) !== providerFilter) {
        return false;
      }
    }
    return true;
  });
}

function summarizeSourceWindow(
  buckets: UsageAnalyticsBucketRow[],
  windowKeySet: Set<string>,
  catalogById: Map<string, ModelCatalogEntry>,
): { requests: number; totalTokens: number; spendUsd: number; lastDate: string | null } {
  let requests = 0;
  let totalTokens = 0;
  let spendUsd = 0;
  let lastDate: string | null = null;
  for (const b of buckets) {
    if (!windowKeySet.has(b.usageDate)) continue;
    requests += b.requestCount;
    totalTokens += bucketTotalTokens(b);
    spendUsd += usageCostUsd(b, catalogById);
    if (!lastDate || b.usageDate > lastDate) lastDate = b.usageDate;
  }
  return {
    requests: Math.round(requests),
    totalTokens: Math.round(totalTokens),
    spendUsd: Number(spendUsd.toFixed(4)),
    lastDate,
  };
}

/**
 * Unified 3-Source Vertex AI Consumption Pay-As-You-Go (PAYG) Telemetry Aggregator.
 *
 * Enforces strict anti-double-counting:
 *  - Source 1 (`custom_logs`) and Source 2 (`litellm`) observe the same Gateway-routed PAYG traffic.
 *  - Source 3 (`antigravity_direct`) observes Direct Vertex AI PAYG traffic (Cloud Identity & BYOID WIF)
 *    with Gateway Service Account (`agy-gateway-sa`) traffic excluded at the SQL layer.
 *  - `source === 'all'` sums `Gateway (Custom Logs, fallback LiteLLM if empty) + Direct Vertex AI PAYG`.
 *  - Never models or queries Gemini Enterprise seat-licensed native endpoints.
 */
export async function fetchUnifiedTelemetry(
  params: UnifiedTelemetryParams,
): Promise<UnifiedTelemetryResult> {
  const {
    services,
    opsSettings,
    users,
    catalog,
    primaryOrgId,
    source,
    windowKeys,
    fetchSinceIso,
    fetchUntilIso,
    includeHeatmap = true,
    includeHourly = true,
    skipCustomBuckets = false,
    hourlySinceIso,
    hourlyUntilIso,
    filter,
    providerFilter,
    allowOrgWideLitellm,
    now,
  } = params;

  const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const todayKey = getDateKeyInTz(now, timeZone);
  const heatmapStartIso = getLocalMidnightIsoInTz(addDaysToDateKey(todayKey, -89), timeZone);
  const useBigQueryFinOps = services.bqTelemetry.isFinOpsEnabled;
  const useDedicatedBqHeatmap =
    includeHeatmap && useBigQueryFinOps && (!providerFilter || providerFilter === 'all');
  const effectiveSinceIso =
    includeHeatmap && !useDedicatedBqHeatmap
      ? [fetchSinceIso, heatmapStartIso].sort()[0]
      : fetchSinceIso;
  const effectiveUntilIso = includeHeatmap && !useDedicatedBqHeatmap ? undefined : fetchUntilIso;
  const includeServedModel =
    providerFilter && providerFilter !== 'all'
      ? (servedModel: string) => inferProvider(servedModel, catalogById) === providerFilter
      : undefined;
  const rangeStartDate = windowKeys[0] ?? todayKey;

  const vertexDirectTable = (
    opsSettings.bqAgyVertexDirectTable ||
    services.config.bqAgyVertexDirectTable ||
    ''
  ).trim();
  const vertexAuditTable = (
    opsSettings.bqAgyVertexAuditTable ||
    services.config.bqAgyVertexAuditTable ||
    ''
  ).trim();

  // Execute all 3 real data sources in parallel with strict fault isolation
  let customError: string | null = null;
  let directError: string | null = null;
  const hourlyDates = {
    from: getDateKeyInTz(new Date(hourlySinceIso), timeZone),
    to: hourlyUntilIso
      ? getDateKeyInTz(new Date(Date.parse(hourlyUntilIso) - 1), timeZone)
      : todayKey,
  };

  const loadDirectVertexBuckets = (): Promise<DirectVertexResult> => {
    const runDirect = () =>
      services.bqTelemetry.getDirectVertexPaygBuckets({
        sinceIso: effectiveSinceIso,
        untilIso: effectiveUntilIso,
        includeHourly,
        hourlyDates,
        timeZone,
        vertexDirectTable,
        vertexAuditTable,
        users,
        primaryOrgId,
        catalogById,
        filter,
        includeServedModel,
      });
    // Skip caching when no direct table is configured (fast no-op, and avoids interfering with ad-hoc spies)
    if (!vertexDirectTable && !vertexAuditTable) {
      return runDirect();
    }
    const usersDigest = crypto
      .createHash('sha256')
      .update(
        users
          .map((u) => `${u.userId}:${u.email}:${u.idpSubject ?? ''}:${u.status}:${u.orgId}:${u.buId}:${u.teamId}`)
          .join('|'),
      )
      .digest('hex')
      .slice(0, 16);
    const catalogDigest = crypto
      .createHash('sha256')
      .update(
        catalog
          .map(
            (m) =>
              `${m.modelId}:${m.inputUsdPer1m}:${m.outputUsdPer1m}:${m.cachedInputUsdPer1m}:${m.thinkingOutputUsdPer1m}:${m.longContextThreshold}:${m.longContextMultiplier}:${m.updatedAt ?? ''}`,
          )
          .join('|'),
      )
      .digest('hex')
      .slice(0, 16);
    const directKey = JSON.stringify({
      bqEpoch: services.bqTelemetry.cacheEpoch ?? 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      sinceIso: effectiveSinceIso,
      untilIso: effectiveUntilIso ?? null,
      includeHourly,
      hourlyFrom: includeHourly ? hourlyDates.from : null,
      hourlyTo: includeHourly ? hourlyDates.to : null,
      tz: timeZone,
      vertexDirectTable,
      vertexAuditTable,
      primaryOrgId,
      orgId: filter.orgId ?? null,
      buId: filter.buId ?? null,
      teamId: filter.teamId ?? null,
      userId: filter.userId ?? null,
      modelId: filter.modelId ?? null,
      clientSurface: filter.clientSurface ?? null,
      providerFilter: providerFilter ?? 'all',
      usersDigest,
      catalogDigest,
    });
    const cacheBucket = getTelemetryCacheBucket(services);
    const nowMs = Date.now();
    const cached = cacheBucket.directStore.get(directKey);
    if (cached && nowMs < cached.expiresAtMs) {
      cacheBucket.directStore.delete(directKey);
      cacheBucket.directStore.set(directKey, cached);
      return Promise.resolve(cached.value);
    }
    if (cached) {
      cacheBucket.directStore.delete(directKey);
      cacheBucket.directTotalRows = Math.max(0, cacheBucket.directTotalRows - cached.rowCount);
    }
    const inflight = cacheBucket.directInflight.get(directKey);
    if (inflight) return inflight;
    const job = runDirect()
      .then((res) => {
        const rowCount = res.buckets.length;
        if (rowCount <= TELEMETRY_BUCKET_CACHE_MAX_TOTAL_ROWS) {
          const doneMs = Date.now();
          cacheBucket.directTotalRows = evictRowBudgeted(
            cacheBucket.directStore,
            cacheBucket.directTotalRows,
            rowCount,
            doneMs,
          );
          cacheBucket.directStore.set(directKey, {
            expiresAtMs: doneMs + TELEMETRY_BUCKET_CACHE_TTL_MS,
            rowCount,
            value: res,
          });
          cacheBucket.directTotalRows += rowCount;
        }
        return res;
      })
      .finally(() => {
        cacheBucket.directInflight.delete(directKey);
      });
    cacheBucket.directInflight.set(directKey, job);
    return job;
  };

  const [customBucketsRaw, customHeatmapRows, customHourly, litellmRes, directRes] = await Promise.all([
    skipCustomBuckets
      ? Promise.resolve([] as UsageAnalyticsBucketRow[])
      : getCachedUsageAnalyticsBuckets(
          services,
          { ...filter, sinceIso: effectiveSinceIso, untilIso: effectiveUntilIso },
          timeZone,
        ).catch((err) => {
          customError = err instanceof Error ? err.message : 'Custom gateway logs query failed';
          return [] as UsageAnalyticsBucketRow[];
        }),
    useDedicatedBqHeatmap
      ? services.bqTelemetry
          .getDailyHeatmapSummary({ ...filter, sinceIso: heatmapStartIso }, timeZone)
          .catch(() => [] as Array<{ date: string; tokens: number; costUsd: number; requests: number; activeTimeMs: number }>)
      : Promise.resolve(
          [] as Array<{ date: string; tokens: number; costUsd: number; requests: number; activeTimeMs: number }>,
        ),
    includeHourly
      ? (useBigQueryFinOps
          ? services.bqTelemetry.getHourlyDemandSeries(
              { ...filter, sinceIso: hourlySinceIso, untilIso: hourlyUntilIso },
              timeZone,
              includeServedModel,
            )
          : services.repo.getHourlyDemandSeries(
              { ...filter, sinceIso: hourlySinceIso, untilIso: hourlyUntilIso },
              timeZone,
              includeServedModel,
            )
        ).catch(() => emptyHourlySeries())
      : Promise.resolve(emptyHourlySeries()),
    allowOrgWideLitellm && services.litellmClient.isRemote
      ? services.litellmClient.getNativeDailyActivityBuckets({
          startDate: rangeStartDate,
          endDate: todayKey,
          primaryOrgId,
        })
      : Promise.resolve({
          summary: {
            connected: services.litellmClient.isRemote,
            syncedTeamsCount: 0,
            litellmSpendUsd: null,
            litellmPromptTokens: null,
            litellmCompletionTokens: null,
            litellmCacheReadTokens: null,
            litellmCacheSavingsUsd: null,
            litellmRequests: null,
          } as LiteLlmNativeSyncSummary,
          buckets: [] as UsageAnalyticsBucketRow[],
          lastDate: null as string | null,
          error: null as string | null,
        }),
    loadDirectVertexBuckets().catch((err) => {
      directError =
        err instanceof Error ? err.message : 'Direct Vertex AI PAYG BigQuery query failed';
      return {
        configured: Boolean(vertexDirectTable || vertexAuditTable),
        mode: 'none' as const,
        targetTable: vertexDirectTable || vertexAuditTable || null,
        buckets: [] as UsageAnalyticsBucketRow[],
        hourly: emptyHourlySeries(),
        lastEventAt: null as string | null,
      };
    }),
  ]);

  const customBuckets = applyPostFilters(
    customBucketsRaw.map((b) => ({
      ...b,
      telemetrySource: 'custom_logs' as const,
      authMethod: 'gateway_key' as const,
    })),
    filter,
    providerFilter,
    catalogById,
  );
  // LiteLLM reports zero for a model it has no price for, so its zero is not a recorded cost.
  const litellmBuckets = applyPostFilters(
    litellmRes.buckets.map((b) => ({
      ...b,
      hasSettledCost: b.hasSettledCost ?? b.estimatedUsd > 0,
    })),
    filter,
    providerFilter,
    catalogById,
  );
  const directBuckets = applyPostFilters(directRes.buckets, filter, providerFilter, catalogById);

  const windowKeySet = new Set(windowKeys);
  const customWin = summarizeSourceWindow(customBuckets, windowKeySet, catalogById);
  const litellmWin = summarizeSourceWindow(litellmBuckets, windowKeySet, catalogById);
  const directWin = summarizeSourceWindow(directBuckets, windowKeySet, catalogById);

  // Source health cards (strictly Vertex AI PAYG)
  const sourceHealth: TelemetrySourceHealth[] = [
    {
      source: 'custom_logs',
      label: 'Custom Gateway Logs',
      shortLabel: 'Custom Logs',
      billingModel: 'vertex_payg',
      status: customError ? 'degraded' : 'live',
      requests: customWin.requests,
      totalTokens: customWin.totalTokens,
      spendUsd: customWin.spendUsd,
      lastEventAt: customWin.lastDate ? `${customWin.lastDate}T00:00:00.000Z` : null,
      note:
        customError ??
        (useBigQueryFinOps
          ? `BigQuery Plane A (${services.bqTelemetry.finopsTableFqn}) · Vertex AI PAYG`
          : 'Control Plane SQL FinOps log · Vertex AI PAYG'),
    },
    {
      source: 'litellm',
      label: 'LiteLLM Gateway Native',
      shortLabel: 'LiteLLM',
      billingModel: 'vertex_payg',
      status: !services.litellmClient.isRemote
        ? 'not_configured'
        : litellmRes.error
          ? 'degraded'
          : 'live',
      requests: litellmWin.requests,
      totalTokens: litellmWin.totalTokens,
      spendUsd: litellmWin.spendUsd,
      lastEventAt: litellmRes.lastDate ? `${litellmRes.lastDate}T00:00:00.000Z` : null,
      note: !services.litellmClient.isRemote
        ? 'Connect LITELLM_INTERNAL_URL to pull native LiteLLM OSS daily activity.'
        : !allowOrgWideLitellm
          ? 'LiteLLM native daily rollup is org-scoped; cross-check available in Org view.'
          : litellmRes.error ??
            `Synced ${litellmRes.summary.syncedTeamsCount} native team(s) · cross-checked against Custom Logs`,
    },
    {
      source: 'antigravity_direct',
      label: 'Direct Vertex AI PAYG (Cloud Identity / WIF)',
      shortLabel: 'Direct WIF / Cloud ID',
      billingModel: 'vertex_payg',
      status: directError
        ? 'degraded'
        : directRes.configured
          ? 'live'
          : 'not_configured',
      requests: directWin.requests,
      totalTokens: directWin.totalTokens,
      spendUsd: directWin.spendUsd,
      lastEventAt:
        directRes.lastEventAt ??
        (directWin.lastDate ? `${directWin.lastDate}T00:00:00.000Z` : null),
      note:
        directError ??
        (directRes.configured
          ? `${directRes.mode === 'vertex_req_resp' ? 'Vertex AI Request-Response BQ' : 'Vertex AI Audit Sink BQ'} (${directRes.targetTable}) · Gateway SA excluded`
          : 'Configure BQ_AGY_VERTEX_DIRECT_TABLE or BQ_AGY_VERTEX_AUDIT_TABLE in Gateway → Guardrails & MDM (Consumption PAYG only).'),
    },
  ];

  // Continuous reconciliation drift between Source 1 (Custom Gateway Logs) & Source 2 (LiteLLM Native)
  let customVsLitellmDriftPct: number | null = null;
  if (!skipCustomBuckets && allowOrgWideLitellm && services.litellmClient.isRemote && !litellmRes.error) {
    const base = Math.max(customWin.spendUsd, litellmWin.spendUsd);
    if (base > 0) {
      customVsLitellmDriftPct = Number(
        (((customWin.spendUsd - litellmWin.spendUsd) / base) * 100).toFixed(2),
      );
    } else if (customWin.requests === 0 && litellmWin.requests === 0) {
      customVsLitellmDriftPct = 0;
    }
  }

  // Anti-Double-Counting Gate:
  // `all` = Gateway (Custom Logs, falling back to LiteLLM only if Custom Logs is empty) + Direct Vertex AI PAYG
  let activeBuckets: UsageAnalyticsBucketRow[];
  let hourlySeries: HourlyDemandPoint[];
  if (source === 'custom_logs') {
    activeBuckets = customBuckets;
    hourlySeries = customHourly;
  } else if (source === 'litellm') {
    activeBuckets = litellmBuckets;
    hourlySeries = emptyHourlySeries();
  } else if (source === 'antigravity_direct') {
    activeBuckets = directBuckets;
    hourlySeries = directRes.hourly;
  } else {
    const gatewayBuckets = skipCustomBuckets
      ? []
      : customBuckets.length > 0
        ? customBuckets
        : litellmBuckets;
    activeBuckets = [...gatewayBuckets, ...directBuckets];
    hourlySeries = mergeHourlySeries(customHourly, directRes.hourly);
  }

  // 1. Velocity engine (strict additive counters — never averages ratios)
  let timedRequests = 0;
  let timedOutputTokens = 0;
  let timedTokens = 0;
  let timedDurationMs = 0;
  const sparkByDate = new Map<
    string,
    { timedTokens: number; timedOutputTokens: number; timedDurationMs: number; totalTokens: number }
  >();
  for (const dk of windowKeys) {
    sparkByDate.set(dk, { timedTokens: 0, timedOutputTokens: 0, timedDurationMs: 0, totalTokens: 0 });
  }
  const modelSpeedMap = new Map<
    string,
    {
      modelId: string;
      displayName: string;
      provider: ModelProvider;
      timedOutputTokens: number;
      timedTokens: number;
      timedDurationMs: number;
      requests: number;
    }
  >();

  // 2. Heatmap 90d daily totals + favorite model + unpriced token audit
  const heatmapDailyMap = new Map<
    string,
    { date: string; tokens: number; costUsd: number; requests: number; activeTimeMs: number }
  >();
  // Pre-seed 90-day heatmap from dedicated SQL day-only aggregate when BigQuery is active
  if (
    customHeatmapRows.length > 0 &&
    (source === 'all' || source === 'custom_logs')
  ) {
    for (const hr of customHeatmapRows) {
      if (!hr.date) continue;
      heatmapDailyMap.set(hr.date, {
        date: hr.date,
        tokens: hr.tokens,
        costUsd: hr.costUsd,
        requests: hr.requests,
        activeTimeMs: hr.activeTimeMs,
      });
    }
  }
  const favoriteModelTokens = new Map<string, number>();
  let unpricedTokens = 0;
  let windowActiveTimeMs = 0;

  // 3. Daily Breakdown Ledger (within windowKeys)
  interface LedgerAcc {
    tokens: number;
    costUsd: number;
    requests: number;
    totalInputTokens: number;
    cachedInputTokens: number;
    modelTokens: Map<string, number>;
    bySourceUsd: Record<ConcreteTelemetrySourceId, number>;
    bySourceTokens: Record<ConcreteTelemetrySourceId, number>;
  }
  const ledgerByDate = new Map<string, LedgerAcc>();
  for (const dk of windowKeys) {
    ledgerByDate.set(dk, {
      tokens: 0,
      costUsd: 0,
      requests: 0,
      totalInputTokens: 0,
      cachedInputTokens: 0,
      modelTokens: new Map(),
      bySourceUsd: { custom_logs: 0, litellm: 0, antigravity_direct: 0 },
      bySourceTokens: { custom_logs: 0, litellm: 0, antigravity_direct: 0 },
    });
  }

  // 4. Auth Method Breakdown (Gateway Key vs Direct Cloud Identity vs Direct BYOID WIF)
  const authAgg = new Map<
    DirectAuthMethod,
    { users: Set<string>; requests: number; totalTokens: number; totalUsd: number }
  >([
    ['gateway_key', { users: new Set(), requests: 0, totalTokens: 0, totalUsd: 0 }],
    ['cloud_identity', { users: new Set(), requests: 0, totalTokens: 0, totalUsd: 0 }],
    ['wif', { users: new Set(), requests: 0, totalTokens: 0, totalUsd: 0 }],
  ]);

  for (const b of activeBuckets) {
    const resolvedModel = resolveModelAlias(b.servedModel);
    const catalogEntry = catalogById.get(resolvedModel) ?? getDefaultModelPricing(resolvedModel);
    const provider = inferProvider(resolvedModel, catalogById);
    const displayName = catalogEntry?.displayName ?? resolvedModel;
    const toks = bucketTotalTokens(b);
    const usd = usageCostUsd(b, catalogById);
    const latMs = Math.max(0, Math.round(b.totalLatencyMs ?? 0));
    const bucketSource: ConcreteTelemetrySourceId = b.telemetrySource ?? 'custom_logs';
    const authMethod: DirectAuthMethod = b.authMethod ?? 'gateway_key';

    // 90-day heatmap rollup (skip custom_logs if already seeded by dedicated BQ day-only query to avoid double counting)
    const alreadySeededByBqHeatmap =
      customHeatmapRows.length > 0 &&
      (source === 'all' || source === 'custom_logs') &&
      bucketSource === 'custom_logs';
    if (!alreadySeededByBqHeatmap) {
      const hm = heatmapDailyMap.get(b.usageDate) ?? {
        date: b.usageDate,
        tokens: 0,
        costUsd: 0,
        requests: 0,
        activeTimeMs: 0,
      };
      hm.tokens += toks;
      hm.costUsd += usd;
      hm.requests += b.requestCount;
      hm.activeTimeMs += latMs;
      heatmapDailyMap.set(b.usageDate, hm);
    }

    if (!windowKeySet.has(b.usageDate)) continue;
    windowActiveTimeMs += latMs;

    // Favorite model & unpriced token check within selected window
    favoriteModelTokens.set(resolvedModel, (favoriteModelTokens.get(resolvedModel) ?? 0) + toks);
    if (!isCatalogModelPriced(resolvedModel, catalogById)) {
      unpricedTokens += toks;
    }

    // Velocity additive counters
    const sp = sparkByDate.get(b.usageDate);
    if (sp) {
      sp.totalTokens += toks;
    }
    if (latMs > 0) {
      const outPlusThink = Math.max(0, b.outputTokens) + Math.max(0, b.thinkingTokens);
      timedRequests += b.requestCount;
      timedOutputTokens += outPlusThink;
      timedTokens += toks;
      timedDurationMs += latMs;
      if (sp) {
        sp.timedTokens += toks;
        sp.timedOutputTokens += outPlusThink;
        sp.timedDurationMs += latMs;
      }
      const ms = modelSpeedMap.get(resolvedModel) ?? {
        modelId: resolvedModel,
        displayName,
        provider,
        timedOutputTokens: 0,
        timedTokens: 0,
        timedDurationMs: 0,
        requests: 0,
      };
      ms.timedOutputTokens += outPlusThink;
      ms.timedTokens += toks;
      ms.timedDurationMs += latMs;
      ms.requests += b.requestCount;
      modelSpeedMap.set(resolvedModel, ms);
    }

    // Daily Ledger
    const ld = ledgerByDate.get(b.usageDate);
    if (ld) {
      ld.tokens += toks;
      ld.costUsd += usd;
      ld.requests += b.requestCount;
      ld.totalInputTokens += Math.max(0, b.inputTokens);
      ld.cachedInputTokens += Math.min(Math.max(0, b.inputTokens), Math.max(0, b.cachedInputTokens));
      ld.modelTokens.set(resolvedModel, (ld.modelTokens.get(resolvedModel) ?? 0) + toks);
      ld.bySourceUsd[bucketSource] += usd;
      ld.bySourceTokens[bucketSource] += toks;
    }

    // Auth Method
    const am = authAgg.get(authMethod);
    if (am) {
      if (b.userId) am.users.add(b.userId);
      am.requests += b.requestCount;
      am.totalTokens += toks;
      am.totalUsd += usd;
    }
  }

  const overallRates = computeThroughputRates({
    timedTokens,
    timedOutputTokens,
    timedDurationMs,
  });
  const topModels: TokenVelocityModelSpeed[] = Array.from(modelSpeedMap.values())
    .sort((a, b) => b.timedTokens - a.timedTokens)
    .slice(0, 3)
    .map((m) => {
      const r = computeThroughputRates({
        timedTokens: m.timedTokens,
        timedOutputTokens: m.timedOutputTokens,
        timedDurationMs: m.timedDurationMs,
      });
      return {
        modelId: m.modelId,
        displayName: m.displayName,
        provider: m.provider,
        outputTokPerSec: r.outputTokPerSec,
        totalTokPerMin: r.totalTokPerMin,
        requests: Math.round(m.requests),
        timedTokens: Math.round(m.timedTokens),
      };
    });

  const sparkline = windowKeys.map((dk) => {
    const sp = sparkByDate.get(dk);
    const rates = computeThroughputRates({
      timedTokens: sp?.timedTokens ?? 0,
      timedOutputTokens: sp?.timedOutputTokens ?? 0,
      timedDurationMs: sp?.timedDurationMs ?? 0,
    });
    return {
      label: dk.slice(5),
      outputTokPerSec: rates.outputTokPerSec,
      totalTokPerMin: rates.totalTokPerMin,
      tokens: Math.round(sp?.totalTokens ?? 0),
    };
  });

  const velocity: TokenVelocitySummary = {
    outputTokPerSec: overallRates.outputTokPerSec,
    totalTokPerMin: overallRates.totalTokPerMin,
    timedRequests: Math.round(timedRequests),
    timedOutputTokens: Math.round(timedOutputTokens),
    timedTokens: Math.round(timedTokens),
    timedDurationMs: Math.round(timedDurationMs),
    sparkline,
    topModels,
  };

  // Favorite model in active window
  let favoriteModelId: string | null = null;
  let favoriteModelTokMax = 0;
  for (const [mId, tokCount] of favoriteModelTokens.entries()) {
    if (tokCount > favoriteModelTokMax) {
      favoriteModelTokMax = tokCount;
      favoriteModelId = mId;
    }
  }
  const favoriteModelName = favoriteModelId
    ? (catalogById.get(favoriteModelId)?.displayName ??
        getDefaultModelPricing(favoriteModelId)?.displayName ??
        favoriteModelId)
    : null;

  const { days: activityHeatmap, engagement: rawEngagement } = computeActivityHeatmapAndStreaks(
    Array.from(heatmapDailyMap.values()),
    {
      todayKey,
      windowDays: 90,
      favoriteModelId,
      favoriteModelName,
      unpricedTokens,
    },
  );
  // Scope activeTimeMs strictly to the selected date window (never leaked from 90d heatmap)
  const engagement: ActivityEngagementSummary = {
    ...rawEngagement,
    activeTimeMs: Math.round(windowActiveTimeMs),
  };

  // Build chronological Daily Breakdown Ledger with DoD % delta
  let prevDayTokens: number | null = null;
  const dailyLedger: DailyLedgerRow[] = windowKeys.map((dk) => {
    const ld = ledgerByDate.get(dk)!;
    let topModelId: string | null = null;
    let topModelTok = 0;
    for (const [mId, tCount] of ld.modelTokens.entries()) {
      if (tCount > topModelTok) {
        topModelTok = tCount;
        topModelId = mId;
      }
    }
    const topModelEntry = topModelId
      ? (catalogById.get(topModelId) ?? getDefaultModelPricing(topModelId))
      : undefined;
    const topSource: ConcreteTelemetrySourceId =
      ld.bySourceTokens.antigravity_direct > ld.bySourceTokens.custom_logs &&
      ld.bySourceTokens.antigravity_direct > ld.bySourceTokens.litellm
        ? 'antigravity_direct'
        : ld.bySourceTokens.litellm > ld.bySourceTokens.custom_logs
          ? 'litellm'
          : 'custom_logs';

    const deltaPct =
      prevDayTokens !== null && prevDayTokens > 0
        ? Number((((ld.tokens - prevDayTokens) / prevDayTokens) * 100).toFixed(1))
        : null;
    prevDayTokens = ld.tokens;

    return {
      date: dk,
      topModelId,
      topModelName: topModelEntry?.displayName ?? topModelId,
      topModelProvider: topModelId ? inferProvider(topModelId, catalogById) : null,
      topSource,
      tokens: Math.round(ld.tokens),
      costUsd: Number(ld.costUsd.toFixed(4)),
      requests: Math.round(ld.requests),
      cacheHitRatePct:
        ld.totalInputTokens > 0
          ? Number(((ld.cachedInputTokens / ld.totalInputTokens) * 100).toFixed(1))
          : 0,
      deltaPct,
      bySourceUsd: {
        custom_logs: Number(ld.bySourceUsd.custom_logs.toFixed(4)),
        litellm: Number(ld.bySourceUsd.litellm.toFixed(4)),
        antigravity_direct: Number(ld.bySourceUsd.antigravity_direct.toFixed(4)),
      },
      bySourceTokens: {
        custom_logs: Math.round(ld.bySourceTokens.custom_logs),
        litellm: Math.round(ld.bySourceTokens.litellm),
        antigravity_direct: Math.round(ld.bySourceTokens.antigravity_direct),
      },
    };
  });

  const totalAuthUsd = Array.from(authAgg.values()).reduce((s, v) => s + v.totalUsd, 0);
  const totalAuthToks = Array.from(authAgg.values()).reduce((s, v) => s + v.totalTokens, 0);
  const AUTH_LABELS: Record<DirectAuthMethod, string> = {
    gateway_key: 'Gateway Virtual Key / SSO Broker (PAYG)',
    cloud_identity: 'Direct Google Cloud Identity (Vertex PAYG)',
    wif: 'Direct BYOID / WIF (Vertex PAYG)',
  };
  const authMethodBreakdown: AuthMethodBreakdownRow[] = (
    ['gateway_key', 'cloud_identity', 'wif'] as DirectAuthMethod[]
  ).map((method) => {
    const v = authAgg.get(method)!;
    const sharePct =
      totalAuthUsd > 0
        ? Number(((v.totalUsd / totalAuthUsd) * 100).toFixed(1))
        : totalAuthToks > 0
          ? Number(((v.totalTokens / totalAuthToks) * 100).toFixed(1))
          : 0;
    return {
      authMethod: method,
      label: AUTH_LABELS[method],
      users: v.users.size,
      requests: Math.round(v.requests),
      totalTokens: Math.round(v.totalTokens),
      totalUsd: Number(v.totalUsd.toFixed(4)),
      sharePct,
    };
  });

  const customFailed = !skipCustomBuckets && customError !== null;
  const directFailed = directError !== null;
  const litellmFailed = Boolean(litellmRes.error);
  const dataUnavailable =
    source === 'custom_logs'
      ? customFailed
      : source === 'litellm'
        ? litellmFailed
        : source === 'antigravity_direct'
          ? directFailed
          : customFailed || directFailed;
  const degraded = dataUnavailable;
  const dataUnavailableReason = dataUnavailable ? DEFAULT_DATA_UNAVAILABLE_REASON : null;

  return {
    billingModel: 'vertex_payg',
    activeSource: source,
    activeBuckets,
    hourlySeries,
    sourceHealth,
    customVsLitellmDriftPct,
    litellmNative: litellmRes.summary,
    velocity,
    activityHeatmap,
    engagement,
    dailyLedger,
    authMethodBreakdown,
    degraded,
    dataUnavailable,
    dataUnavailableReason,
  };
}
