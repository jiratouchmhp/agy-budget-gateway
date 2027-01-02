import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TopSpendersQuerySchema,
  FORECAST_HISTORY_DAYS,
  UsageAnalyticsQuerySchema,
  addDaysToDateKey,
  compareWithSeats,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUsageCost,
  computeUtilizationPct,
  forecastMonthEnd,
  getBillingMonthBounds,
  getDefaultModelPricing,
  getMonthFraction,
  isEvalClientSurface,
  isFirstPartyModel,
  microUsdToUsd,
  normalizeClientSurface,
  resolveModelAlias,
  resolvePersonBudgetStatus,
  type AdoptionFunnelStage,
  type BillingReconciliationRow,
  type DailyUsagePoint,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelUsageRow,
  type PreviousPeriodDailyPoint,
  type ReconciliationStatus,
  type RoiSummary,
  type ScopeBreadcrumbItem,
  type ScopeType,
  type ScopeUsageRow,
  type SpendDistributionBucket,
  type SpendForecast,
  type StatisticalForecast,
  type SurfaceUsageRow,
  type TelemetrySourceHealth,
  type TokenCostBreakdown,
  type TokenUsageAnalyticsResponse,
  type TopSpenderRow,
  type TopSpendersResponse,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import type {
  AiCoeOutcomesSummary,
  UsageAnalyticsBucketRow,
  UsageAttributionSummary,
} from '../db/repository.js';
import type { MonthlyUsageRollupRow } from '../services/bigqueryTelemetry.js';
import {
  getLocalMidnightIsoInTz,
  getMonthKey,
  getPeriodKeys,
  getUtcDateKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
  ANALYTICS_RESPONSE_CACHE_TTL_MS,
  DEFAULT_DATA_UNAVAILABLE_REASON,
  buildAnalyticsViewerKey,
  createScopedResponseCache,
  fetchUnifiedTelemetry,
  getCachedUsageAnalyticsBuckets,
  getFinopsCacheEpoch,
  resolveSingleBillingMonthForWindow,
  resolveUsageWindow,
  selectClosedSnapshotRowsForScope,
} from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  buildMetrics,
  computeEffectiveUserStatus,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  resolveReportScope,
  type AppServices,
} from './context.js';
import { listMergedBudgetAlerts } from './logs.js';

export function isInternalPreFlightProbe(
  bucket: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  const served = (bucket.servedModel || '').trim().toLowerCase();
  const requested = (bucket.requestedModel || '').trim().toLowerCase();
  return (
    served.startsWith('__agy_probe_') ||
    requested.startsWith('__agy_probe_') ||
    isEvalClientSurface(bucket.clientSurface)
  );
}

export function inferProvider(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const fromCatalog = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (fromCatalog) return fromCatalog.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

/**
 * Clients write their name in more than one way (`vscode`, `vscode-ext`). Returns a function that
 * gives every spelling of an app the one used most, so the app has a single row in each report.
 */
function groupAppSpellings(
  buckets: ReadonlyArray<Pick<UsageAnalyticsBucketRow, 'clientSurface' | 'requestCount'>>,
): (clientSurface: string) => string {
  const requests = new Map<string, number>();
  for (const b of buckets) {
    const spelling = b.clientSurface || 'antigravity';
    requests.set(spelling, (requests.get(spelling) ?? 0) + b.requestCount);
  }
  const mostUsed = new Map<string, string>();
  for (const [spelling] of [...requests].sort((a, b) => b[1] - a[1])) {
    const app = normalizeClientSurface(spelling);
    if (!mostUsed.has(app)) mostUsed.set(app, spelling);
  }
  return (clientSurface) => {
    const spelling = clientSurface || 'antigravity';
    return mostUsed.get(normalizeClientSurface(spelling)) ?? spelling;
  };
}

function isGcpBillingReconciledModel(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): boolean {
  const resolved = resolveModelAlias(modelId);
  const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (!entry) return true;
  if (entry.billingReconciliation === 'gateway_estimated_only') return false;
  if (
    entry.deploymentBackend === 'external_provider_key' ||
    entry.deploymentBackend === 'openai_compatible_custom'
  ) {
    return false;
  }
  if (entry.provider === 'azure_openai' || entry.provider === 'custom_openai') {
    return false;
  }
  return true;
}

const SPEND_BUCKET_DEFS: Array<{ id: string; label: string; minUsd: number; maxUsd: number | null }> = [
  { id: 'zero', label: '$0', minUsd: 0, maxUsd: 0 },
  { id: '1_10', label: 'Under $10', minUsd: 0.000001, maxUsd: 10 },
  { id: '10_25', label: '$10–25', minUsd: 10, maxUsd: 25 },
  { id: '25_50', label: '$25–50', minUsd: 25, maxUsd: 50 },
  { id: '50_100', label: '$50–100', minUsd: 50, maxUsd: 100 },
  { id: '100_250', label: '$100–250', minUsd: 100, maxUsd: 250 },
  { id: '250_plus', label: '$250+', minUsd: 250, maxUsd: null },
];

function escapeCsvCell(raw: string | number | null | undefined): string {
  const str = raw === null || raw === undefined ? '' : String(raw);
  // Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab/CR leading)
  const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

interface MutableBreakdown {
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
  totalUsd: number;
  cacheSavingsUsd: number;
  downgradeSavingsUsd: number;
}

function emptyBreakdown(): MutableBreakdown {
  return {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    totalInputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    inputCostUsd: 0,
    cachedInputCostUsd: 0,
    outputCostUsd: 0,
    thinkingCostUsd: 0,
    totalUsd: 0,
    cacheSavingsUsd: 0,
    downgradeSavingsUsd: 0,
  };
}

function addComputed(target: MutableBreakdown, src: MutableBreakdown): void {
  target.uncachedInputTokens += src.uncachedInputTokens;
  target.cachedInputTokens += src.cachedInputTokens;
  target.totalInputTokens += src.totalInputTokens;
  target.outputTokens += src.outputTokens;
  target.thinkingTokens += src.thinkingTokens;
  target.totalTokens += src.totalTokens;
  target.inputCostUsd += src.inputCostUsd;
  target.cachedInputCostUsd += src.cachedInputCostUsd;
  target.outputCostUsd += src.outputCostUsd;
  target.thinkingCostUsd += src.thinkingCostUsd;
  target.totalUsd += src.totalUsd;
  target.cacheSavingsUsd += src.cacheSavingsUsd;
  target.downgradeSavingsUsd += src.downgradeSavingsUsd;
}

function finalizeBreakdown(m: MutableBreakdown): TokenCostBreakdown {
  const round6 = (n: number) => Number(n.toFixed(6));
  return {
    uncachedInputTokens: Math.round(m.uncachedInputTokens),
    cachedInputTokens: Math.round(m.cachedInputTokens),
    totalInputTokens: Math.round(m.totalInputTokens),
    outputTokens: Math.round(m.outputTokens),
    thinkingTokens: Math.round(m.thinkingTokens),
    totalTokens: Math.round(m.totalTokens),
    inputCostUsd: round6(m.inputCostUsd),
    cachedInputCostUsd: round6(m.cachedInputCostUsd),
    outputCostUsd: round6(m.outputCostUsd),
    thinkingCostUsd: round6(m.thinkingCostUsd),
    totalUsd: round6(m.totalUsd),
    cacheHitRatePct:
      m.totalInputTokens > 0
        ? Number(((m.cachedInputTokens / m.totalInputTokens) * 100).toFixed(1))
        : 0,
    cacheSavingsUsd: round6(m.cacheSavingsUsd),
    downgradeSavingsUsd: round6(m.downgradeSavingsUsd),
  };
}

type ExtendedReconciliation = NonNullable<TokenUsageAnalyticsResponse['reconciliation']> & {
  note?: string | null;
  excludedExternalUsd?: number;
};

type AnalyticsUsageMonthlyPoint = DailyUsagePoint & {
  month: string;
  activeUsersCount?: number;
  activeDaysCount?: number;
};

type AnalyticsUsageResponsePayload = TokenUsageAnalyticsResponse & {
  cacheTargetPct: number;
  from: string;
  to: string;
  granularity: 'day' | 'month';
  monthlySeries: AnalyticsUsageMonthlyPoint[];
  attribution: UsageAttributionSummary;
  aiCoeOutcomes: AiCoeOutcomesSummary;
  forecast: SpendForecast & { statisticalForecast: StatisticalForecast };
  scope: TokenUsageAnalyticsResponse['scope'] & { uncapped: boolean };
  summary: TokenUsageAnalyticsResponse['summary'] & { uncapped: boolean };
  reconciliation?: ExtendedReconciliation;
  totalsOnly?: boolean;
};

interface CachedAnalyticsUsageEntry {
  response: AnalyticsUsageResponsePayload;
  /** Role/BU/team eligibility per pending top-up requestId; self-approval is applied per viewer. */
  roleCanDecideByTopUpId: ReadonlyMap<string, boolean>;
}

type AnalyticsUsageRouteOutcome =
  | { status: 200; entry: CachedAnalyticsUsageEntry }
  | { status: 403 | 404; error: string; code: string };

function materializeAnalyticsUsageForViewer(
  entry: CachedAnalyticsUsageEntry,
  authUser: User | undefined,
): AnalyticsUsageResponsePayload {
  const pending = entry.response.pendingTopups;
  if (!pending || pending.length === 0) {
    return entry.response;
  }
  const isSelfTopUp = (t: TopUpRequest): boolean => {
    if (!authUser) return false;
    if (authUser.userId === t.requesterUserId) return true;
    if (
      (authUser.role === 'bu_admin' || authUser.role === 'team_manager') &&
      t.scopeType === 'user' &&
      t.scopeId === authUser.userId
    ) {
      return true;
    }
    return false;
  };
  return {
    ...entry.response,
    pendingTopups: pending.map((t) => ({
      ...t,
      canDecide: Boolean(entry.roleCanDecideByTopUpId.get(t.requestId)) && !isSelfTopUp(t),
    })),
  };
}

export function registerAnalyticsRoutes(app: FastifyInstance, services: AppServices): void {
  const usageResponseCache = createScopedResponseCache<AnalyticsUsageRouteOutcome>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );

  app.get('/api/v1/analytics/usage', async (req, reply) => {
    const query = parseOrReply(UsageAnalyticsQuerySchema, req.query ?? {}, reply);
    if (!query) return;
    const rawTotalsOnly = (req.query as Record<string, unknown> | undefined)?.totalsOnly;
    const totalsOnly =
      rawTotalsOnly === true || rawTotalsOnly === 'true' || rawTotalsOnly === '1';

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const billingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const {
      todayKey: todayDate,
      dayKeys,
      previousKeys,
      rangeStartDate,
      rangeEndDate,
      sinceIso,
      untilIso,
      previousSinceIso,
    } = resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const billingExportTable = (
      opsSettings.bqBillingExportTable ||
      services.config.bqBillingExportTable ||
      ''
    ).trim();

    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(authUser),
      totalsOnly,
      scope: {
        scopeType: query.scopeType ?? null,
        scopeId: query.scopeId ?? null,
      },
      period: {
        range: query.range,
        month: query.month ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayDate,
      provider: query.provider,
      source: query.source,
      filters: {
        modelId: query.modelId || null,
        clientSurface: query.clientSurface || null,
        childSearch: totalsOnly ? '' : (query.childSearch?.trim().toLowerCase() ?? ''),
        childSort: totalsOnly ? 'spend_desc' : query.childSort,
        childPage: totalsOnly ? 1 : query.childPage,
        childPageSize: totalsOnly ? 1 : query.childPageSize,
      },
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        seatBenchmarkUsdPerUser: opsSettings.seatBenchmarkUsdPerUser ?? 30,
        seatPriceConfirmed: Boolean(opsSettings.seatPriceConfirmed),
        cacheTargetPct: opsSettings.cacheTargetPct ?? 70,
        billingExportTable,
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    const computeUsageOutcome = async (): Promise<AnalyticsUsageRouteOutcome> => {
    const {
      startDate: monthStartDate,
      nextStartDate: nextMonthStartDate,
      days: daysInMonth,
    } = getBillingMonthBounds(billingMonth, billingCycleStartDay);
    const forecastSinceIso = getLocalMidnightIsoInTz(
      addDaysToDateKey(todayDate, -FORECAST_HISTORY_DAYS),
      timeZone,
    );

    const isHistorical = rangeEndDate < todayDate;
    const sevenDaysAgoDate = addDaysToDateKey(todayDate, -6);
    const twentyEightDaysAgoDate = addDaysToDateKey(todayDate, -27);
    const twentyEightDaysSinceIso = getLocalMidnightIsoInTz(twentyEightDaysAgoDate, timeZone);

    // Exact UTC 7-day window for GCP Cloud Billing export reconciliation (independent of org local timezone)
    const utcTodayKey = getUtcDateKey(now);
    const [uy, um, ud] = utcTodayKey.split('-').map(Number);
    const utcYesterdayKey = getUtcDateKey(new Date(Date.UTC(uy, um - 1, ud - 1)));
    const utc7DayKeys: string[] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      utc7DayKeys.push(getUtcDateKey(new Date(Date.UTC(uy, um - 1, ud - offset))));
    }
    const utc7StartDate = utc7DayKeys[0];
    const utc7SinceIso = `${utc7StartDate}T00:00:00.000Z`;

    const fetchSinceIso = totalsOnly
      ? sinceIso
      : isHistorical
        ? [sinceIso, previousSinceIso].sort()[0]
        : [
            sinceIso,
            previousSinceIso,
            monthStartIso,
            forecastSinceIso,
            utc7SinceIso,
            twentyEightDaysSinceIso,
          ].sort()[0];
    const fetchUntilIso = totalsOnly || isHistorical ? untilIso : undefined;

    const needsUsersInTree =
      query.scopeType === 'team' ||
      query.scopeType === 'user' ||
      authUser?.role === 'developer' ||
      authUser?.role === 'team_manager';

    const [tree, catalog, allOrgUsers] = await Promise.all([
      buildHierarchyTree(services, {
        includeUsers: needsUsersInTree,
        authUser,
      }),
      services.repo.listModels(),
      services.repo.listUsers(),
    ]);
    const allActiveOrgUsers = allOrgUsers.filter((u) => u.status === 'active');

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];

    // Index hierarchy nodes for fast scope validation, RBAC checks, and child-scope leaderboards
    const orgById = new Map(tree.organizations.map((o) => [o.orgId, o]));
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );
    const userById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) =>
          b.teams.flatMap((t) => t.users.map((u) => [u.userId, u] as const)),
        ),
      ),
    );

    const firstUnit = primaryOrg?.businessUnits[0];
    const scope = resolveReportScope(query, authUser, {
      teamBuId: (teamId) => teamById.get(teamId)?.buId,
      person: (userId) => userById.get(userId),
      defaultScopeId: (type) =>
        type === 'org'
          ? (primaryOrg?.orgId ?? 'org-enterprise')
          : type === 'bu'
            ? (firstUnit?.buId ?? '')
            : type === 'team'
              ? (firstUnit?.teams[0]?.teamId ?? '')
              : (firstUnit?.teams[0]?.users[0]?.userId ?? ''),
    });
    if (!scope.allowed) {
      return { status: 403, error: scope.error, code: scope.code };
    }
    const { scopeType } = scope;
    let { scopeId } = scope;

    // Resolve selected scope metadata (name, budget cap, LiteLLM rate limits)
    let scopeName = scopeId;
    let costCenter: string | null = null;
    let effectiveLimitUsd: number | null = null;
    let scopeMonthlyUncapped = false;
    let utilizationPct: number | null = null;
    let tpmLimit: number | null = null;
    let rpmLimit: number | null = null;
    let maxParallelRequests: number | null = null;
    let downgradePctThreshold = 90;
    let hardStopPctThreshold = 100;

    if (scopeType === 'org') {
      const node = orgById.get(scopeId) ?? primaryOrg;
      if (node) {
        scopeId = node.orgId;
        scopeName = node.name;
        costCenter = node.costCenter;
        effectiveLimitUsd = node.effectiveLimitUsd;
        scopeMonthlyUncapped = Boolean(node.policy.monthlyUncapped);
        utilizationPct = node.utilizationPct;
        downgradePctThreshold = node.policy.downgradePct;
        hardStopPctThreshold = node.policy.hardStopPct;
      }
    } else if (scopeType === 'bu') {
      const node = buById.get(scopeId);
      if (!node) {
        return { status: 404, error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = node.name;
      costCenter = node.costCenter;
      effectiveLimitUsd = node.effectiveLimitUsd;
      scopeMonthlyUncapped = Boolean(node.policy.monthlyUncapped);
      utilizationPct = node.utilizationPct;
      downgradePctThreshold = node.policy.downgradePct;
      hardStopPctThreshold = node.policy.hardStopPct;
    } else if (scopeType === 'team') {
      const node = teamById.get(scopeId);
      if (!node) {
        return { status: 404, error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = node.name;
      costCenter = buById.get(node.buId)?.costCenter ?? null;
      effectiveLimitUsd = node.effectiveLimitUsd;
      scopeMonthlyUncapped = Boolean(node.policy.monthlyUncapped);
      utilizationPct = node.utilizationPct;
      tpmLimit = node.policy.tpmLimit ?? null;
      rpmLimit = node.policy.rpmLimit ?? null;
      maxParallelRequests = node.policy.maxParallelRequests ?? null;
      downgradePctThreshold = node.policy.downgradePct;
      hardStopPctThreshold = node.policy.hardStopPct;
    } else {
      const node = userById.get(scopeId);
      if (!node) {
        return { status: 404, error: `User '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = `${node.displayName} (${node.email})`;
      costCenter = buById.get(node.buId)?.costCenter ?? null;
      effectiveLimitUsd = node.effectiveLimitUsd;
      scopeMonthlyUncapped = Boolean(node.policy.monthlyUncapped);
      utilizationPct = node.utilizationPct;
      tpmLimit = node.policy.tpmLimit ?? null;
      rpmLimit = node.policy.rpmLimit ?? null;
      maxParallelRequests = node.policy.maxParallelRequests ?? null;
      downgradePctThreshold = node.policy.downgradePct;
      hardStopPctThreshold = node.policy.hardStopPct;
    }

    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
      modelId: query.modelId || undefined,
      clientSurface: query.clientSurface || undefined,
    };

    const scopedAllUsers = allOrgUsers.filter((u) => {
      if (scopeType === 'user') return u.userId === scopeId;
      if (scopeType === 'team') return u.teamId === scopeId;
      if (scopeType === 'bu') return u.buId === scopeId;
      return true;
    });
    const scopedActiveUsers = scopedAllUsers.filter((u) => u.status === 'active');

    let billingQueryError: string | null = null;

    const isHistoricalOutsideUtc7d = rangeEndDate < utc7StartDate;
    const isFilteredNonGcpProvider = (() => {
      if (query.modelId) {
        return !isGcpBillingReconciledModel(query.modelId, catalogById);
      }
      if (query.provider !== 'all') {
        if (query.provider === 'azure_openai' || query.provider === 'custom_openai') {
          return true;
        }
        const matchingModels = catalog.filter(
          (m) => inferProvider(m.modelId, catalogById) === query.provider,
        );
        if (
          matchingModels.length > 0 &&
          !matchingModels.some((m) => isGcpBillingReconciledModel(m.modelId, catalogById))
        ) {
          return true;
        }
      }
      return false;
    })();
    const shouldQueryGcpBilling =
      !totalsOnly &&
      Boolean(billingExportTable) &&
      scopeType === 'org' &&
      !isFilteredNonGcpProvider &&
      !isHistoricalOutsideUtc7d;
    const useMonthlyRollup = dayKeys.length > 45;
    const skipPerPersonBuckets =
      useBigQuery &&
      useMonthlyRollup &&
      scopeType !== 'user' &&
      query.provider === 'all' &&
      (query.source === 'all' || query.source === 'custom_logs');
    const canReuseUnifiedForRecon =
      !skipPerPersonBuckets &&
      timeZone === 'UTC' &&
      !query.modelId &&
      !query.clientSurface &&
      query.provider === 'all' &&
      (query.source === 'all' || query.source === 'custom_logs');

    const allowOrgWideLitellm =
      scopeType === 'org' &&
      (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager'));

    // Runs in the database over every request in the period, so there is no limit on their number.
    const attributionFilter = { ...bucketFilter, sinceIso, untilIso };
    const attributionModels =
      query.provider === 'all'
        ? undefined
        : (servedModel: string) => inferProvider(servedModel, catalogById) === query.provider;
    const loadAttributionFromSql = () =>
      services.repo.getAttributionAndOutcomes(attributionFilter, attributionModels);

    let monthlyRollupError: string | null = null;

    const emptyRollup = {
      monthlyByUser: new Map(),
      dailyByUser: new Map(),
      monthlyByTeam: new Map(),
      monthlyByBu: new Map(),
      monthlyByOrg: new Map(),
    };
    const emptyAttributionAndOutcomes = {
      attribution: { byRepo: [], byProject: [], byWorkflow: [] } as UsageAttributionSummary,
      aiCoeOutcomes: {
        completedRequests: 0,
        erroredRequests: 0,
        errorLoopWasteUsd: 0,
        costPerCompletedRequestUsd: 0,
        successRatePct: 0,
      } as AiCoeOutcomesSummary,
    };

    const [
      unified,
      allPendingTopups,
      alertsRes,
      sqlRollup,
      bqRollup,
      userPolicies,
      billingMap,
      reconUnfilteredUtcBuckets,
      bqMonthlyRollup,
      bqPrevMonthlyRollup,
      attributionAndOutcomes,
    ] = await Promise.all([
      fetchUnifiedTelemetry({
        services,
        opsSettings,
        users: scopedAllUsers,
        catalog,
        primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        source: query.source,
        windowKeys: dayKeys,
        fetchSinceIso,
        fetchUntilIso,
        includeHeatmap: !totalsOnly,
        includeHourly: !totalsOnly,
        skipCustomBuckets: skipPerPersonBuckets,
        hourlySinceIso: sinceIso,
        hourlyUntilIso: untilIso,
        filter: bucketFilter,
        providerFilter: query.provider,
        allowOrgWideLitellm,
        now,
      }),
      totalsOnly ? Promise.resolve([] as TopUpRequest[]) : services.repo.listTopUpRequests({ status: 'pending' }),
      totalsOnly ? Promise.resolve({ alerts: [] }) : listMergedBudgetAlerts(services, { limit: 20, authUser }),
      totalsOnly ? Promise.resolve(emptyRollup) : services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      totalsOnly
        ? Promise.resolve(emptyRollup)
        : useBigQuery
          ? services.bqTelemetry
              .getScopeSpendSummary({ monthStartIso, dayStartIso })
              .catch(() => emptyRollup)
          : Promise.resolve(emptyRollup),
      totalsOnly
        ? Promise.resolve([])
        : services.repo
            .listBudgetPolicies()
            .then((all) => all.filter((p) => p.scopeType === 'user')),
      shouldQueryGcpBilling
        ? services.bqTelemetry
            .getBillingReconciliation(utc7StartDate, billingExportTable, {
              projectIds: Array.from(
                new Set(
                  catalog
                    .map((m) => (m.vertexProject ?? '').trim())
                    .filter((p) => p.length > 0),
                ),
              ),
            })
            .catch((err) => {
              billingQueryError =
                err instanceof Error ? err.message : 'BigQuery Cloud Billing reconciliation failed';
              return null;
            })
        : Promise.resolve(null),
      shouldQueryGcpBilling && !canReuseUnifiedForRecon
        ? useBigQuery
          ? skipPerPersonBuckets
            ? services.bqTelemetry
                .getSpendByModelDay({ orgId: scopeId, sinceIso: utc7SinceIso }, utc7DayKeys, 'UTC', {
                  catalogById,
                })
                .then((series) => {
                  const rows: UsageAnalyticsBucketRow[] = [];
                  for (const model of series.models) {
                    series.days.forEach((dk, idx) => {
                      const usd = model.dailyUsd[idx] ?? 0;
                      if (usd <= 0) return;
                      rows.push({
                        usageDate: dk,
                        orgId: scopeId,
                        buId: '',
                        teamId: '',
                        userId: '',
                        userEmail: '',
                        clientSurface: 'antigravity',
                        requestedModel: model.modelId,
                        servedModel: model.modelId,
                        budgetAction: 'ALLOW',
                        requestCount: 0,
                        inputTokens: 0,
                        cachedInputTokens: 0,
                        outputTokens: 0,
                        thinkingTokens: 0,
                        estimatedUsd: usd,
                        hasSettledCost: true,
                      });
                    });
                  }
                  return rows;
                })
                .catch(() => [])
            : getCachedUsageAnalyticsBuckets(
                services,
                { orgId: scopeId, sinceIso: utc7SinceIso },
                'UTC',
              ).catch(() => [])
          : getCachedUsageAnalyticsBuckets(
              services,
              { orgId: scopeId, sinceIso: utc7SinceIso },
              'UTC',
            )
        : Promise.resolve(null),
      useBigQuery &&
      useMonthlyRollup &&
      query.provider === 'all' &&
      (query.source === 'all' || query.source === 'custom_logs')
        ? services.bqTelemetry
            .getMonthlyUsageRollup(
              { ...bucketFilter, sinceIso, untilIso },
              timeZone,
              billingCycleStartDay,
            )
            .catch((err) => {
              monthlyRollupError =
                err instanceof Error ? err.message : 'BigQuery monthly usage rollup failed';
              return null;
            })
        : Promise.resolve(null),
      !totalsOnly && skipPerPersonBuckets
        ? services.bqTelemetry
            .getMonthlyUsageRollup(
              { ...bucketFilter, sinceIso: previousSinceIso, untilIso: sinceIso },
              timeZone,
              billingCycleStartDay,
            )
            .catch(() => null)
        : Promise.resolve(null),
      totalsOnly
        ? Promise.resolve(emptyAttributionAndOutcomes)
        : useBigQuery
          ? services.bqTelemetry
              .getAttributionAndOutcomes(
                { ...attributionFilter, provider: query.provider },
                attributionModels,
              )
              .catch(loadAttributionFromSql)
          : loadAttributionFromSql(),
    ]);

    const filteredBuckets = unified.activeBuckets.filter((b) => !isInternalPreFlightProbe(b));
    const hourlySeries = unified.hourlySeries;
    const syncedTeamsCountFallback = tree.organizations.reduce(
      (acc, o) =>
        acc +
        o.businessUnits.reduce(
          (bAcc, b) => bAcc + b.teams.filter((t) => Boolean(t.litellmTeamId)).length,
          0,
        ),
      0,
    );
    const litellmNative = allowOrgWideLitellm
      ? unified.litellmNative
      : {
          ...unified.litellmNative,
          syncedTeamsCount: syncedTeamsCountFallback,
        };

    // Aggregate selected range + previous comparison window + MTD forecast + 7d anomaly rolling window in one pass
    const summaryTotals = emptyBreakdown();
    let requestCount = 0;
    let allowCount = 0;
    let downgradedCount = 0;
    let blockedCount = 0;
    let frontierSpendUsd = 0;
    const activeUsers = new Set<string>();
    const activeUsers7d = new Set<string>();
    const activeUsers28d = new Set<string>();
    const activeUsersByBu = new Map<string, Set<string>>();
    const activeUsersByTeam = new Map<string, Set<string>>();
    const userWindowSpend = new Map<string, number>();
    const userCacheHitIds = new Set<string>();
    const userGuardrailedIds = new Set<string>();

    const dailyMap = new Map<string, MutableBreakdown & { requestCount: number }>();
    for (const dk of dayKeys) {
      dailyMap.set(dk, { ...emptyBreakdown(), requestCount: 0 });
    }

    const previousKeySet = new Set(previousKeys);
    const prevDailyMap = new Map<
      string,
      { totalUsd: number; requestCount: number; totalTokens: number }
    >();
    for (const pk of previousKeys) {
      prevDailyMap.set(pk, { totalUsd: 0, requestCount: 0, totalTokens: 0 });
    }
    let prevSpendUsd = 0;
    let prevRequestCount = 0;
    let prevCacheSavingsUsd = 0;
    const prevActiveUsers = new Set<string>();

    const modelMap = new Map<string, MutableBreakdown & { requestCount: number }>();
    const surfaceMap = new Map<string, { requestCount: number; totalTokens: number; totalUsd: number }>();
    const childMap = new Map<
      string,
      MutableBreakdown & {
        requestCount: number;
        downgradedCount: number;
        blockedCount: number;
        label?: string;
      }
    >();

    // Month to date, and spend per day for the month-end forecast and the unusual-day check
    let mtdSpendUsd = 0;
    const spendByDay = new Map<string, number>();

    const childScopeType: ScopeType | 'surface' =
      scopeType === 'org'
        ? 'bu'
        : scopeType === 'bu'
          ? 'team'
          : scopeType === 'team'
            ? 'user'
            : 'surface';

    const activeUsersByMonthFromBuckets = new Map<string, Set<string>>();
    const activeDaysByMonthFromBuckets = new Map<string, Set<string>>();
    const appSpelling = groupAppSpellings(filteredBuckets);
    let hasFallbackPricing = false;

    for (const b of filteredBuckets) {
      const calc = computeUsageCost(b, catalogById);
      if (calc.hasFallbackPricing) {
        hasFallbackPricing = true;
      }

      if (b.usageDate >= monthStartDate && b.usageDate <= todayDate) {
        mtdSpendUsd += calc.totalUsd;
      }
      if (!isHistorical && b.userId) {
        if (b.usageDate >= sevenDaysAgoDate && b.usageDate <= todayDate) {
          activeUsers7d.add(b.userId);
        }
        if (b.usageDate >= twentyEightDaysAgoDate && b.usageDate <= todayDate) {
          activeUsers28d.add(b.userId);
        }
      }
      spendByDay.set(b.usageDate, (spendByDay.get(b.usageDate) ?? 0) + calc.totalUsd);

      if (previousKeySet.has(b.usageDate)) {
        prevSpendUsd += calc.totalUsd;
        prevRequestCount += b.requestCount;
        prevCacheSavingsUsd += calc.cacheSavingsUsd;
        if (b.userId) prevActiveUsers.add(b.userId);
        const pDay = prevDailyMap.get(b.usageDate);
        if (pDay) {
          pDay.totalUsd += calc.totalUsd;
          pDay.requestCount += b.requestCount;
          pDay.totalTokens += calc.totalTokens;
        }
      }

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) {
        continue;
      }

      addComputed(summaryTotals, calc);
      requestCount += b.requestCount;
      if (b.budgetAction === 'BLOCK') blockedCount += b.requestCount;
      else if (b.budgetAction === 'DOWNGRADE') downgradedCount += b.requestCount;
      else allowCount += b.requestCount;
      if (b.userId) {
        const bMonthKey = getMonthKey(new Date(`${b.usageDate}T00:00:00Z`), 'UTC', billingCycleStartDay);
        let mUsers = activeUsersByMonthFromBuckets.get(bMonthKey);
        if (!mUsers) {
          mUsers = new Set<string>();
          activeUsersByMonthFromBuckets.set(bMonthKey, mUsers);
        }
        mUsers.add(b.userId);
        activeUsers.add(b.userId);
        userWindowSpend.set(b.userId, (userWindowSpend.get(b.userId) ?? 0) + calc.totalUsd);
        if (b.cachedInputTokens > 0) userCacheHitIds.add(b.userId);
        if (b.budgetAction === 'DOWNGRADE' || b.budgetAction === 'BLOCK') {
          userGuardrailedIds.add(b.userId);
        }
        if (b.buId) {
          let s = activeUsersByBu.get(b.buId);
          if (!s) {
            s = new Set<string>();
            activeUsersByBu.set(b.buId, s);
          }
          s.add(b.userId);
        }
        if (b.teamId) {
          let s = activeUsersByTeam.get(b.teamId);
          if (!s) {
            s = new Set<string>();
            activeUsersByTeam.set(b.teamId, s);
          }
          s.add(b.userId);
        }
      }

      const resolvedModel = resolveModelAlias(b.servedModel);
      const modelEntry = catalogById.get(resolvedModel) ?? getDefaultModelPricing(resolvedModel);
      if (modelEntry && (modelEntry.tier === 'frontier' || modelEntry.tier === 'pro')) {
        frontierSpendUsd += calc.totalUsd;
      }

      if (b.requestCount > 0 || calc.totalUsd > 0) {
        const bMonthKey = getMonthKey(new Date(`${b.usageDate}T00:00:00Z`), 'UTC', billingCycleStartDay);
        let mDays = activeDaysByMonthFromBuckets.get(bMonthKey);
        if (!mDays) {
          mDays = new Set<string>();
          activeDaysByMonthFromBuckets.set(bMonthKey, mDays);
        }
        mDays.add(b.usageDate);
      }

      const dayEntry = dailyMap.get(b.usageDate);
      if (dayEntry) {
        addComputed(dayEntry, calc);
        dayEntry.requestCount += b.requestCount;
      }

      const mEntry = modelMap.get(resolvedModel) ?? { ...emptyBreakdown(), requestCount: 0 };
      addComputed(mEntry, calc);
      mEntry.requestCount += b.requestCount;
      modelMap.set(resolvedModel, mEntry);

      const surfKey = appSpelling(b.clientSurface);
      const sEntry = surfaceMap.get(surfKey) ?? { requestCount: 0, totalTokens: 0, totalUsd: 0 };
      sEntry.requestCount += b.requestCount;
      sEntry.totalTokens += calc.totalTokens;
      sEntry.totalUsd += calc.totalUsd;
      surfaceMap.set(surfKey, sEntry);

      const childKey =
        childScopeType === 'bu'
          ? b.buId
          : childScopeType === 'team'
            ? b.teamId
            : childScopeType === 'user'
              ? b.userId
              : surfKey;
      const cEntry = childMap.get(childKey) ?? {
        ...emptyBreakdown(),
        requestCount: 0,
        downgradedCount: 0,
        blockedCount: 0,
        label: childScopeType === 'user' ? b.userEmail : undefined,
      };
      addComputed(cEntry, calc);
      cEntry.requestCount += b.requestCount;
      if (b.budgetAction === 'DOWNGRADE') cEntry.downgradedCount += b.requestCount;
      if (b.budgetAction === 'BLOCK') cEntry.blockedCount += b.requestCount;
      childMap.set(childKey, cEntry);
    }

    let rollupMaxMonthlyActiveUsers = 0;
    let prevRollupMaxMonthlyActiveUsers = 0;
    let customRollupRequests = 0;
    let customRollupTokens = 0;
    let customRollupSpendUsd = 0;
    if (skipPerPersonBuckets && bqMonthlyRollup) {
      // `filteredBuckets` intentionally excluded custom_logs (leaving only optional Direct Vertex buckets).
      // Add the monthly push-down gateway rollup directly so summary totals include gateway + direct spend.
      for (const row of bqMonthlyRollup) {
        summaryTotals.uncachedInputTokens += row.uncachedInputTokens;
        summaryTotals.cachedInputTokens += row.cachedInputTokens;
        summaryTotals.totalInputTokens += row.uncachedInputTokens + row.cachedInputTokens;
        summaryTotals.outputTokens += row.outputTokens;
        summaryTotals.thinkingTokens += row.thinkingTokens;
        summaryTotals.totalTokens += row.totalTokens;
        summaryTotals.totalUsd += row.totalUsd;
        requestCount += row.requestCount;
        downgradedCount += row.downgradedCount;
        blockedCount += row.blockedCount;
        allowCount += Math.max(0, row.requestCount - row.downgradedCount - row.blockedCount);
        rollupMaxMonthlyActiveUsers = Math.max(rollupMaxMonthlyActiveUsers, row.activeUsersCount);
        customRollupRequests += row.requestCount;
        customRollupTokens += row.totalTokens;
        customRollupSpendUsd += row.totalUsd;
        if (row.month === billingMonth && !isHistorical) {
          mtdSpendUsd += row.totalUsd;
        }
      }
    }
    if (skipPerPersonBuckets && bqPrevMonthlyRollup) {
      for (const row of bqPrevMonthlyRollup) {
        prevSpendUsd += row.totalUsd;
        prevRequestCount += row.requestCount;
        prevRollupMaxMonthlyActiveUsers = Math.max(
          prevRollupMaxMonthlyActiveUsers,
          row.activeUsersCount,
        );
      }
    }

    const sourceHealth = skipPerPersonBuckets
      ? unified.sourceHealth.map((sh) => {
          if (sh.source !== 'custom_logs') return sh;
          if (monthlyRollupError) {
            return { ...sh, status: 'degraded' as const, note: monthlyRollupError };
          }
          return {
            ...sh,
            requests: Math.round(customRollupRequests),
            totalTokens: Math.round(customRollupTokens),
            spendUsd: Number(customRollupSpendUsd.toFixed(4)),
          };
        })
      : unified.sourceHealth;

    const summaryFinal = finalizeBreakdown(summaryTotals);
    const activeUsersCount = Math.max(activeUsers.size, rollupMaxMonthlyActiveUsers);

    const dailySeries: DailyUsagePoint[] = dayKeys.map((dk) => {
      const m = dailyMap.get(dk)!;
      const f = finalizeBreakdown(m);
      return {
        date: dk,
        uncachedInputTokens: f.uncachedInputTokens,
        cachedInputTokens: f.cachedInputTokens,
        outputTokens: f.outputTokens,
        thinkingTokens: f.thinkingTokens,
        totalTokens: f.totalTokens,
        inputCostUsd: f.inputCostUsd,
        cachedInputCostUsd: f.cachedInputCostUsd,
        outputCostUsd: f.outputCostUsd,
        thinkingCostUsd: f.thinkingCostUsd,
        totalUsd: f.totalUsd,
        cacheSavingsUsd: f.cacheSavingsUsd,
        downgradeSavingsUsd: f.downgradeSavingsUsd,
        requestCount: m.requestCount,
      };
    });

    // Build chronological monthly rollup series (backed by BigQuery monthly push-down when span > 45 days)
    const monthlySeries: AnalyticsUsageMonthlyPoint[] = (() => {
      const monthOrder: string[] = [];
      const monthAcc = new Map<string, MutableBreakdown & { requestCount: number }>();
      for (const dk of dayKeys) {
        const mk = getMonthKey(new Date(`${dk}T00:00:00Z`), 'UTC', billingCycleStartDay);
        if (!monthAcc.has(mk)) {
          monthOrder.push(mk);
          monthAcc.set(mk, { ...emptyBreakdown(), requestCount: 0 });
        }
        const mDay = dailyMap.get(dk);
        const mTarget = monthAcc.get(mk)!;
        if (mDay) {
          mTarget.uncachedInputTokens += mDay.uncachedInputTokens;
          mTarget.cachedInputTokens += mDay.cachedInputTokens;
          mTarget.totalInputTokens += mDay.totalInputTokens;
          mTarget.outputTokens += mDay.outputTokens;
          mTarget.thinkingTokens += mDay.thinkingTokens;
          mTarget.totalTokens += mDay.totalTokens;
          mTarget.inputCostUsd += mDay.inputCostUsd;
          mTarget.cachedInputCostUsd += mDay.cachedInputCostUsd;
          mTarget.outputCostUsd += mDay.outputCostUsd;
          mTarget.thinkingCostUsd += mDay.thinkingCostUsd;
          mTarget.totalUsd += mDay.totalUsd;
          mTarget.cacheSavingsUsd += mDay.cacheSavingsUsd;
          mTarget.downgradeSavingsUsd += mDay.downgradeSavingsUsd;
          mTarget.requestCount += mDay.requestCount;
        }
      }
      const bqMonthByKey = new Map<string, MonthlyUsageRollupRow>(
        (bqMonthlyRollup ?? []).map((row) => [row.month, row]),
      );
      return monthOrder.map((mk) => {
        const { startDate: date } = getBillingMonthBounds(mk, billingCycleStartDay);
        const acc = monthAcc.get(mk)!;
        const f = finalizeBreakdown(acc);
        const bqRow = bqMonthByKey.get(mk);
        const bucketActiveUsers = activeUsersByMonthFromBuckets.get(mk)?.size ?? 0;
        const bucketActiveDays = activeDaysByMonthFromBuckets.get(mk)?.size ?? 0;
        if (bqRow && skipPerPersonBuckets) {
          // `f` holds only non-gateway buckets (such as Direct Vertex AI PAYG); add them on top of the
          // monthly gateway rollup instead of skipping the rollup when a month has direct traffic.
          return {
            month: mk,
            date,
            uncachedInputTokens: bqRow.uncachedInputTokens + f.uncachedInputTokens,
            cachedInputTokens: bqRow.cachedInputTokens + f.cachedInputTokens,
            outputTokens: bqRow.outputTokens + f.outputTokens,
            thinkingTokens: bqRow.thinkingTokens + f.thinkingTokens,
            totalTokens: bqRow.totalTokens + f.totalTokens,
            inputCostUsd: f.inputCostUsd,
            cachedInputCostUsd: f.cachedInputCostUsd,
            outputCostUsd: f.outputCostUsd,
            thinkingCostUsd: f.thinkingCostUsd,
            totalUsd: Number((bqRow.totalUsd + f.totalUsd).toFixed(6)),
            cacheSavingsUsd: f.cacheSavingsUsd,
            downgradeSavingsUsd: f.downgradeSavingsUsd,
            requestCount: bqRow.requestCount + acc.requestCount,
            activeUsersCount: Math.max(bqRow.activeUsersCount, bucketActiveUsers),
            ...(typeof bqRow.activeDaysCount === 'number'
              ? { activeDaysCount: Math.max(bqRow.activeDaysCount, bucketActiveDays) }
              : {}),
          };
        }
        if (bqRow && f.totalUsd === 0 && acc.requestCount === 0) {
          return {
            month: mk,
            date,
            uncachedInputTokens: bqRow.uncachedInputTokens,
            cachedInputTokens: bqRow.cachedInputTokens,
            outputTokens: bqRow.outputTokens,
            thinkingTokens: bqRow.thinkingTokens,
            totalTokens: bqRow.totalTokens,
            inputCostUsd: 0,
            cachedInputCostUsd: 0,
            outputCostUsd: 0,
            thinkingCostUsd: 0,
            totalUsd: bqRow.totalUsd,
            cacheSavingsUsd: 0,
            downgradeSavingsUsd: 0,
            requestCount: bqRow.requestCount,
            activeUsersCount: bqRow.activeUsersCount,
            ...(typeof bqRow.activeDaysCount === 'number'
              ? { activeDaysCount: bqRow.activeDaysCount }
              : {}),
          };
        }
        return {
          month: mk,
          date,
          uncachedInputTokens: f.uncachedInputTokens,
          cachedInputTokens: f.cachedInputTokens,
          outputTokens: f.outputTokens,
          thinkingTokens: f.thinkingTokens,
          totalTokens: f.totalTokens,
          inputCostUsd: f.inputCostUsd,
          cachedInputCostUsd: f.cachedInputCostUsd,
          outputCostUsd: f.outputCostUsd,
          thinkingCostUsd: f.thinkingCostUsd,
          totalUsd: f.totalUsd,
          cacheSavingsUsd: f.cacheSavingsUsd,
          downgradeSavingsUsd: f.downgradeSavingsUsd,
          requestCount: acc.requestCount,
          ...(bqRow ? { activeUsersCount: bqRow.activeUsersCount } : {}),
          ...(bqRow && typeof bqRow.activeDaysCount === 'number'
            ? { activeDaysCount: bqRow.activeDaysCount }
            : {}),
        };
      });
    })();

    const byModel: ModelUsageRow[] = Array.from(modelMap.entries())
      .map(([modelId, m]) => {
        const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
        const provider = inferProvider(modelId, catalogById);
        const f = finalizeBreakdown(m);
        return {
          modelId,
          displayName: entry?.displayName ?? modelId,
          provider,
          tier: entry?.tier ?? 'pro',
          isFirstParty: isFirstPartyModel(provider),
          requestCount: m.requestCount,
          ...f,
          sharePct:
            summaryFinal.totalUsd > 0
              ? Number(((f.totalUsd / summaryFinal.totalUsd) * 100).toFixed(1))
              : 0,
        };
      })
      .sort((a, b) => b.totalUsd - a.totalUsd || b.totalTokens - a.totalTokens);

    const bySurface: SurfaceUsageRow[] = Array.from(surfaceMap.entries())
      .map(([clientSurface, s]) => ({
        clientSurface,
        requestCount: s.requestCount,
        totalTokens: Math.round(s.totalTokens),
        totalUsd: Number(s.totalUsd.toFixed(6)),
        sharePct:
          summaryFinal.totalUsd > 0
            ? Number(((s.totalUsd / summaryFinal.totalUsd) * 100).toFixed(1))
            : requestCount > 0
              ? Number(((s.requestCount / requestCount) * 100).toFixed(1))
              : 0,
      }))
      .sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount);

    const periodProrationFactor = getMonthFraction({
      range: query.range,
      month: query.month,
      dayCount: dayKeys.length,
      billingMonth,
      billingCycleStartDay,
    });
    const seatBenchmarkUsdPerUser = opsSettings.seatBenchmarkUsdPerUser ?? 30;
    const compareSpendWithSeats = (activePeople: number, spendUsd: number) =>
      compareWithSeats({
        seatPriceConfirmed: opsSettings.seatPriceConfirmed,
        seatPriceUsd: seatBenchmarkUsdPerUser,
        activePeople,
        monthFraction: periodProrationFactor,
        spendUsd,
      });

    // Provisioned active user counts & active ID sets per BU and Team for bounded (0-100%) adoption
    const provisionedByBu = new Map<string, number>();
    const provisionedByTeam = new Map<string, number>();
    const activeProvisionedIdsByBu = new Map<string, Set<string>>();
    const activeProvisionedIdsByTeam = new Map<string, Set<string>>();
    for (const u of allActiveOrgUsers) {
      provisionedByBu.set(u.buId, (provisionedByBu.get(u.buId) ?? 0) + 1);
      provisionedByTeam.set(u.teamId, (provisionedByTeam.get(u.teamId) ?? 0) + 1);
      let bSet = activeProvisionedIdsByBu.get(u.buId);
      if (!bSet) {
        bSet = new Set<string>();
        activeProvisionedIdsByBu.set(u.buId, bSet);
      }
      bSet.add(u.userId);
      let tSet = activeProvisionedIdsByTeam.get(u.teamId);
      if (!tSet) {
        tSet = new Set<string>();
        activeProvisionedIdsByTeam.set(u.teamId, tSet);
      }
      tSet.add(u.userId);
    }
    const countProvisionedActive = (
      observed: Set<string> | undefined,
      provisioned: Set<string> | undefined,
    ): number => {
      if (!observed || !provisioned) return 0;
      let n = 0;
      for (const uid of observed) {
        if (provisioned.has(uid)) n += 1;
      }
      return n;
    };

    // Build complete Child-Scope Chargeback / Showback Leaderboard (including $0 scopes for full org coverage)
    const byChildScope: ScopeUsageRow[] = [];
    const pushChildRow = (
      id: string,
      name: string,
      opts: {
        subtitle?: string | null;
        costCenter?: string | null;
        effectiveLimitUsd: number | null;
        monthlyUncapped?: boolean;
        utilizationPct: number | null;
        tpmLimit?: number | null;
        rpmLimit?: number | null;
        maxParallelRequests?: number | null;
        provisionedUsersCount?: number;
        activeUsersCount?: number;
      },
    ) => {
      const m = childMap.get(id);
      const f = finalizeBreakdown(m ?? emptyBreakdown());
      const reqs = m?.requestCount ?? 0;
      const prov = opts.provisionedUsersCount;
      const act = opts.activeUsersCount;
      const adoptionRatePct =
        prov !== undefined && prov > 0 && act !== undefined
          ? Number((Math.min(100, (act / prov) * 100)).toFixed(1))
          : prov !== undefined
            ? 0
            : undefined;
      const avgSpendPerActiveUserUsd =
        act !== undefined && act > 0
          ? Number((f.totalUsd / act).toFixed(2))
          : act !== undefined
            ? 0
            : undefined;
      const paygVsSeatsSavingsUsd =
        prov !== undefined ? compareSpendWithSeats(act ?? 0, f.totalUsd).savingsUsd : undefined;

      byChildScope.push({
        scopeType: childScopeType,
        scopeId: id,
        scopeName: name,
        subtitle: opts.subtitle ?? null,
        costCenter: opts.costCenter ?? null,
        requestCount: reqs,
        downgradedCount: m?.downgradedCount ?? 0,
        blockedCount: m?.blockedCount ?? 0,
        effectiveLimitUsd: opts.effectiveLimitUsd,
        ...(opts.monthlyUncapped !== undefined ? { monthlyUncapped: opts.monthlyUncapped } : {}),
        utilizationPct: opts.utilizationPct,
        avgCostPerRequestUsd: reqs > 0 ? Number((f.totalUsd / reqs).toFixed(6)) : 0,
        tpmLimit: opts.tpmLimit ?? null,
        rpmLimit: opts.rpmLimit ?? null,
        maxParallelRequests: opts.maxParallelRequests ?? null,
        ...(prov !== undefined ? { provisionedUsersCount: prov } : {}),
        ...(act !== undefined ? { activeUsersCount: act } : {}),
        ...(adoptionRatePct !== undefined ? { adoptionRatePct } : {}),
        ...(avgSpendPerActiveUserUsd !== undefined ? { avgSpendPerActiveUserUsd } : {}),
        ...(paygVsSeatsSavingsUsd !== undefined ? { paygVsSeatsSavingsUsd } : {}),
        ...f,
      });
    };

    if (childScopeType === 'bu') {
      const org = orgById.get(scopeId) ?? primaryOrg;
      for (const bu of org?.businessUnits ?? []) {
        const prov = provisionedByBu.get(bu.buId) ?? bu.userCount;
        const act = countProvisionedActive(
          activeUsersByBu.get(bu.buId),
          activeProvisionedIdsByBu.get(bu.buId),
        );
        pushChildRow(bu.buId, bu.name, {
          subtitle: `${bu.teamCount} team${bu.teamCount === 1 ? '' : 's'} · ${prov} provisioned`,
          costCenter: bu.costCenter,
          effectiveLimitUsd: bu.effectiveLimitUsd,
          monthlyUncapped: Boolean(bu.policy.monthlyUncapped),
          utilizationPct: bu.utilizationPct,
          provisionedUsersCount: prov,
          activeUsersCount: act,
        });
      }
    } else if (childScopeType === 'team') {
      const bu = buById.get(scopeId);
      for (const team of bu?.teams ?? []) {
        const prov = provisionedByTeam.get(team.teamId) ?? team.userCount;
        const act = countProvisionedActive(
          activeUsersByTeam.get(team.teamId),
          activeProvisionedIdsByTeam.get(team.teamId),
        );
        pushChildRow(team.teamId, team.name, {
          subtitle: `${prov} member${prov === 1 ? '' : 's'} · ${team.managerEmail}`,
          costCenter: bu?.costCenter ?? null,
          effectiveLimitUsd: team.effectiveLimitUsd,
          monthlyUncapped: Boolean(team.policy.monthlyUncapped),
          utilizationPct: team.utilizationPct,
          tpmLimit: team.policy.tpmLimit ?? null,
          rpmLimit: team.policy.rpmLimit ?? null,
          maxParallelRequests: team.policy.maxParallelRequests ?? null,
          provisionedUsersCount: prov,
          activeUsersCount: act,
        });
      }
    } else if (childScopeType === 'user') {
      const team = teamById.get(scopeId);
      const buCc = team ? (buById.get(team.buId)?.costCenter ?? null) : null;
      for (const u of team?.users ?? []) {
        pushChildRow(u.userId, u.displayName, {
          subtitle: u.email,
          costCenter: buCc,
          effectiveLimitUsd: u.effectiveLimitUsd,
          monthlyUncapped: Boolean(u.policy.monthlyUncapped),
          utilizationPct: u.utilizationPct,
          tpmLimit: u.policy.tpmLimit ?? null,
          rpmLimit: u.policy.rpmLimit ?? null,
          maxParallelRequests: u.policy.maxParallelRequests ?? null,
        });
      }
    } else {
      for (const [surfKey] of childMap.entries()) {
        pushChildRow(surfKey, surfKey, {
          subtitle: 'Client surface',
          effectiveLimitUsd: null,
          utilizationPct: null,
        });
      }
    }

    // Optional search + sort + server-side pagination on child-scope rows (scales to 1,000+ users)
    const childSearchLower = query.childSearch?.trim().toLowerCase() ?? '';
    const filteredChildRows = childSearchLower
      ? byChildScope.filter(
          (r) =>
            r.scopeName.toLowerCase().includes(childSearchLower) ||
            (r.subtitle ?? '').toLowerCase().includes(childSearchLower) ||
            (r.costCenter ?? '').toLowerCase().includes(childSearchLower) ||
            r.scopeId.toLowerCase().includes(childSearchLower),
        )
      : byChildScope;

    filteredChildRows.sort((a, b) => {
      switch (query.childSort) {
        case 'tokens_desc':
          return b.totalTokens - a.totalTokens || b.totalUsd - a.totalUsd;
        case 'requests_desc':
          return b.requestCount - a.requestCount || b.totalUsd - a.totalUsd;
        case 'name_asc':
          return a.scopeName.localeCompare(b.scopeName);
        case 'spend_desc':
        default:
          return b.totalUsd - a.totalUsd || b.totalTokens - a.totalTokens;
      }
    });

    const childTotal = filteredChildRows.length;
    const childTotalPages = Math.max(1, Math.ceil(childTotal / query.childPageSize));
    const safeChildPage = Math.min(Math.max(1, query.childPage), childTotalPages);
    const childStart = (safeChildPage - 1) * query.childPageSize;
    const pagedChildRows = filteredChildRows.slice(childStart, childStart + query.childPageSize);

    // Month-end forecast. The digest, executive report and developer portal use the same function.
    const daysElapsed =
      Math.round((Date.parse(todayDate) - Date.parse(monthStartDate)) / 86_400_000) + 1;
    const monthEnd = forecastMonthEnd({
      dailySpend: Array.from(spendByDay, ([date, spendUsd]) => ({ date, spendUsd })),
      todayKey: todayDate,
      monthStartDate,
      nextMonthStartDate,
      monthToDateUsd: mtdSpendUsd,
      monthlyCapUsd: scopeMonthlyUncapped ? null : effectiveLimitUsd,
      downgradePct: downgradePctThreshold,
      hardStopPct: hardStopPctThreshold,
    });
    const statisticalForecast: StatisticalForecast = {
      p10EomUsd: monthEnd.p10EomUsd,
      p50EomUsd: monthEnd.p50EomUsd,
      p90EomUsd: monthEnd.p90EomUsd,
      exhaustionProbabilityPct: monthEnd.exhaustionProbabilityPct,
      weekdayAvgUsd: monthEnd.weekdayAvgUsd,
      weekendAvgUsd: monthEnd.weekendAvgUsd,
    };

    // Today against the average of the last 7 days
    const todaySpendUsd = spendByDay.get(todayDate) ?? 0;
    let prevDaysSum = 0;
    let prevDaysActive = 0;
    for (let d = 1; d <= 7; d += 1) {
      const v = spendByDay.get(addDaysToDateKey(todayDate, -d)) ?? 0;
      if (v > 0) {
        prevDaysSum += v;
        prevDaysActive += 1;
      }
    }
    const rolling7dAvgUsd = prevDaysActive > 0 ? prevDaysSum / prevDaysActive : 0;
    const anomalyRatio =
      rolling7dAvgUsd > 0 ? Number((todaySpendUsd / rolling7dAvgUsd).toFixed(2)) : 0;
    const anomalyDetected =
      prevDaysActive >= 3 && rolling7dAvgUsd > 0 && todaySpendUsd >= 1.0 && anomalyRatio >= 2.0;

    const forecast: SpendForecast & { statisticalForecast: StatisticalForecast } = {
      billingMonth,
      daysElapsed,
      daysInMonth,
      mtdSpendUsd: Number(mtdSpendUsd.toFixed(4)),
      effectiveBudgetUsd: effectiveLimitUsd,
      monthlyUncapped: scopeMonthlyUncapped,
      avgDailyBurnUsd: monthEnd.avgDailyBurnUsd,
      projectedEomUsd: monthEnd.projectedEomUsd,
      projectedEomPct: monthEnd.projectedEomPct,
      projectedDowngradeDate: monthEnd.projectedDowngradeDate,
      projectedHardStopDate: monthEnd.projectedHardStopDate,
      todaySpendUsd: Number(todaySpendUsd.toFixed(4)),
      rolling7dAvgUsd: Number(rolling7dAvgUsd.toFixed(4)),
      anomalyRatio,
      anomalyDetected,
      ...statisticalForecast,
      statisticalForecast,
    };

    // Consolidated Management ROI, Adoption Funnel, Guardrails, Previous Period & Reconciliation
    // Intersect observed BigQuery/SQL users with currently active provisioned accounts so historical
    // offboarded/test users never push adoption > 100% or corrupt idle-seat counts.
    const scopedActiveUserIds = new Set(scopedActiveUsers.map((u) => u.userId));
    const provisionedUsersCount = scopedActiveUsers.length;
    const activeProvisionedUsersFromBuckets = countProvisionedActive(
      activeUsers,
      scopedActiveUserIds,
    );
    const activeProvisionedUsersCount =
      skipPerPersonBuckets && rollupMaxMonthlyActiveUsers > 0
        ? Math.min(
            provisionedUsersCount,
            Math.max(activeProvisionedUsersFromBuckets, rollupMaxMonthlyActiveUsers),
          )
        : activeProvisionedUsersFromBuckets;
    const activeProvisionedUsers7dCount = countProvisionedActive(activeUsers7d, scopedActiveUserIds);
    const activeProvisionedUsers28dCount = countProvisionedActive(activeUsers28d, scopedActiveUserIds);
    const adoptionRatePct =
      provisionedUsersCount > 0
        ? Number((Math.min(100, (activeProvisionedUsersCount / provisionedUsersCount) * 100)).toFixed(1))
        : 0;
    const avgSpendPerActiveUserUsd =
      activeProvisionedUsersCount > 0
        ? Number((summaryFinal.totalUsd / activeProvisionedUsersCount).toFixed(4))
        : activeUsersCount > 0
          ? Number((summaryFinal.totalUsd / activeUsersCount).toFixed(4))
          : 0;

    const activeSpendsSorted = scopedActiveUsers
      .map((u) => userWindowSpend.get(u.userId) ?? 0)
      .filter((v) => v > 0)
      .sort((a, b) => a - b);
    const medianSpendPerActiveUserUsd =
      activeSpendsSorted.length === 0
        ? 0
        : activeSpendsSorted.length % 2 === 1
          ? Number(activeSpendsSorted[Math.floor(activeSpendsSorted.length / 2)].toFixed(2))
          : Number(
              (
                (activeSpendsSorted[activeSpendsSorted.length / 2 - 1] +
                  activeSpendsSorted[activeSpendsSorted.length / 2]) /
                2
              ).toFixed(2),
            );

    // People per budget status, by the same rule as the People directory: blocked and downgraded
    // include the effect of a team, unit or organization cap. Separately, everyone past the first
    // alert level of their own cap, which includes people whom that cap has already stopped.
    const userPolicyById = new Map(userPolicies.map((p) => [p.scopeId, p]));
    const liveRedisUserSnap = totalsOnly
      ? {
          monthlyByUser: new Map<string, number>(),
          dailyByUser: new Map<string, number>(),
          inflightMonthlyByUser: new Map<string, number>(),
        }
      : await services.budgetEngine.getLiveRedisSpendSnapshot(
          {
            orgIds: [],
            buIds: [],
            teamIds: [],
            userIds: scopedActiveUsers.map((u) => u.userId),
          },
          now,
        );
    let activeUsersBlockedCount = 0;
    let activeUsersDowngradedCount = 0;
    let nearCapPeopleCount = 0;
    for (const u of totalsOnly ? [] : scopedActiveUsers) {
      const pol = userPolicyById.get(u.userId) ?? makeFallbackPolicy('user', u.userId);
      const sqlAgg = sqlRollup.monthlyByUser.get(u.userId);
      const bqAgg = bqRollup.monthlyByUser.get(u.userId);
      const spendMicroUsd = Math.max(
        sqlAgg?.spendMicroUsd ?? 0,
        bqAgg?.spendMicroUsd ?? 0,
        liveRedisUserSnap.monthlyByUser.get(u.userId) ?? 0,
      );
      const dailyMicroUsd = Math.max(
        sqlRollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup.dailyByUser.get(u.userId) ?? 0,
        liveRedisUserSnap.dailyByUser.get(u.userId) ?? 0,
      );
      const userMetrics = buildMetrics({
        policy: pol,
        agg:
          sqlAgg || bqAgg || spendMicroUsd > 0
            ? {
                spendMicroUsd,
                requestCount: Math.max(sqlAgg?.requestCount ?? 0, bqAgg?.requestCount ?? 0),
                downgradedCount: Math.max(sqlAgg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0),
                blockedCount: Math.max(sqlAgg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0),
              }
            : undefined,
        dailyMicroUsd,
        inflightMicroUsd: Math.max(
          liveRedisUserSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
          services.budgetEngine.getLocalInflightMicroUsd(
            'user_monthly',
            u.userId,
            now,
            billingCycleStartDay,
            timeZone,
          ),
        ),
        now,
      });
      const { effectiveStatus } = computeEffectiveUserStatus({
        userMetrics,
        teamMetrics: teamById.get(u.teamId),
        buMetrics: buById.get(u.buId),
        orgMetrics: orgById.get(u.orgId),
      });
      if (userMetrics.status !== 'healthy') nearCapPeopleCount += 1;
      const status = resolvePersonBudgetStatus(effectiveStatus, userMetrics.status);
      if (status === 'blocked') {
        activeUsersBlockedCount += 1;
        userGuardrailedIds.add(u.userId);
      } else if (status === 'downgraded') {
        activeUsersDowngradedCount += 1;
        userGuardrailedIds.add(u.userId);
      }
    }
    const teamsInScope =
      scopeType === 'org'
        ? (orgById.get(scopeId)?.businessUnits.flatMap((b) => b.teams) ?? [])
        : scopeType === 'bu'
          ? (buById.get(scopeId)?.teams ?? [])
          : [teamById.get(scopeType === 'team' ? scopeId : '')].filter((t) => t !== undefined);
    const isUserOnlyScope = scopeType === 'user' || authUser?.role === 'developer';
    const nearCapTeamsCount = isUserOnlyScope
      ? 0
      : teamsInScope.filter((t) => t.active && t.status !== 'healthy').length;

    const cachedProvisionedCount = countProvisionedActive(userCacheHitIds, scopedActiveUserIds);
    const guardrailedProvisionedCount = countProvisionedActive(
      userGuardrailedIds,
      scopedActiveUserIds,
    );
    const adoptionFunnel: AdoptionFunnelStage[] = [
      {
        id: 'provisioned',
        label: 'Provisioned',
        count: provisionedUsersCount,
        sharePct: 100,
      },
      {
        id: 'active',
        label: 'Active',
        count: activeProvisionedUsersCount,
        sharePct: adoptionRatePct,
      },
      {
        id: 'cached',
        label: 'Cache-Hit',
        count: cachedProvisionedCount,
        sharePct:
          provisionedUsersCount > 0
            ? Number(((cachedProvisionedCount / provisionedUsersCount) * 100).toFixed(1))
            : 0,
      },
      {
        id: 'guardrailed',
        label: 'Guardrailed',
        count: guardrailedProvisionedCount,
        sharePct:
          provisionedUsersCount > 0
            ? Number(((guardrailedProvisionedCount / provisionedUsersCount) * 100).toFixed(1))
            : 0,
      },
    ];

    const rawDistribution = SPEND_BUCKET_DEFS.map((def) => {
      let count = 0;
      for (const u of scopedActiveUsers) {
        const isActiveInPeriod = activeUsers.has(u.userId);
        const sp = userWindowSpend.get(u.userId) ?? 0;
        if (def.maxUsd === 0) {
          if (!isActiveInPeriod) count += 1;
        } else if (def.id === '1_10') {
          if (isActiveInPeriod && sp < (def.maxUsd ?? 10)) count += 1;
        } else if (def.maxUsd === null) {
          if (isActiveInPeriod && sp >= def.minUsd) count += 1;
        } else if (isActiveInPeriod && sp >= def.minUsd && sp < def.maxUsd) {
          count += 1;
        }
      }
      return {
        id: def.id,
        label: def.label,
        minUsd: def.minUsd,
        maxUsd: def.maxUsd,
        userCount: count,
        sharePct:
          provisionedUsersCount > 0
            ? Number(((count / provisionedUsersCount) * 100).toFixed(1))
            : 0,
      };
    });
    const peakBucketCount = Math.max(0, ...rawDistribution.map((b) => b.userCount));
    let peakAssigned = false;
    const spendDistribution: SpendDistributionBucket[] = rawDistribution.map((b) => {
      const isPeak = peakBucketCount > 0 && !peakAssigned && b.userCount === peakBucketCount;
      if (isPeak) peakAssigned = true;
      return { ...b, isPeak };
    });

    const totalOptimizationSavingsUsd = Number(
      (summaryFinal.cacheSavingsUsd + summaryFinal.downgradeSavingsUsd).toFixed(4),
    );
    const grossBaselineUsd = summaryFinal.totalUsd + totalOptimizationSavingsUsd;
    const effectiveDiscountPct =
      grossBaselineUsd > 0
        ? Number(((totalOptimizationSavingsUsd / grossBaselineUsd) * 100).toFixed(1))
        : 0;
    const idleProvisionedUsersCount = Math.max(
      0,
      provisionedUsersCount - activeProvisionedUsersCount,
    );
    const {
      equivalentSeatCostUsd,
      savingsUsd: paygVsSeatsSavingsUsd,
      savingsPct: paygVsSeatsSavingsPct,
    } = compareSpendWithSeats(activeProvisionedUsersCount, summaryFinal.totalUsd);
    // The comparison buys seats for active people only, so it never includes an unused seat.
    const idleSeatWasteAvoidedUsd = equivalentSeatCostUsd === null ? null : 0;

    const roi: RoiSummary = {
      cacheSavingsUsd: summaryFinal.cacheSavingsUsd,
      downgradeSavingsUsd: summaryFinal.downgradeSavingsUsd,
      totalOptimizationSavingsUsd,
      effectiveDiscountPct,
      seatBenchmarkUsdPerUser,
      equivalentSeatCostUsd,
      paygVsSeatsSavingsUsd,
      paygVsSeatsSavingsPct,
      idleProvisionedUsersCount,
      idleSeatWasteAvoidedUsd,
      periodProrationFactor: Number(periodProrationFactor.toFixed(4)),
    };

    const previousDailySeries: PreviousPeriodDailyPoint[] = previousKeys.map((pk) => {
      const p = prevDailyMap.get(pk) ?? { totalUsd: 0, requestCount: 0, totalTokens: 0 };
      return {
        date: pk,
        totalUsd: Number(p.totalUsd.toFixed(4)),
        requestCount: p.requestCount,
        totalTokens: p.totalTokens,
      };
    });

    // Scope-filtered pending top-ups & recent alerts for Governance Action card
    const scopedUserIdSet =
      authUser?.role === 'developer'
        ? new Set([authUser.userId])
        : new Set(scopedActiveUsers.map((u) => u.userId));
    const scopedTeamIdSet = new Set(
      isUserOnlyScope
        ? []
        : scopeType === 'team'
          ? [scopeId]
          : scopeType === 'bu'
            ? (buById.get(scopeId)?.teams.map((t) => t.teamId) ?? [])
            : Array.from(teamById.keys()),
    );
    const scopedBuIdSet = new Set(
      isUserOnlyScope
        ? []
        : scopeType === 'bu'
          ? [scopeId]
          : scopeType === 'team'
            ? [teamById.get(scopeId)?.buId ?? '']
            : Array.from(buById.keys()),
    );

    const roleCanDecideTopUp = (t: TopUpRequest): boolean => {
      if (t.status !== 'pending') return false;
      if (!authUser) return true;
      if (authUser.role === 'org_admin') return true;
      if (authUser.role === 'bu_admin') {
        if (t.scopeType === 'bu') return false;
        if (t.scopeType === 'team') return teamById.get(t.scopeId)?.buId === authUser.buId;
        return allActiveOrgUsers.find((u) => u.userId === t.scopeId)?.buId === authUser.buId;
      }
      if (authUser.role === 'team_manager') {
        if (t.scopeType === 'bu' || t.scopeType === 'team') return false;
        return allActiveOrgUsers.find((u) => u.userId === t.scopeId)?.teamId === authUser.teamId;
      }
      return false;
    };

    const roleCanDecideByTopUpId = new Map<string, boolean>();
    const allScopedPendingTopups = allPendingTopups.filter((t) => {
      if (isUserOnlyScope) return t.scopeType === 'user' && scopedUserIdSet.has(t.scopeId);
      if (scopeType === 'org') return true;
      if (t.scopeType === 'bu') return scopedBuIdSet.has(t.scopeId) && scopeType === 'bu';
      if (t.scopeType === 'team') return scopedTeamIdSet.has(t.scopeId);
      return scopedUserIdSet.has(t.scopeId);
    });
    const scopedPendingTopupsCount = allScopedPendingTopups.length;
    const scopedPendingTopups: TopUpRequest[] = allScopedPendingTopups
      .slice(0, 10)
      .map((t) => {
        roleCanDecideByTopUpId.set(t.requestId, roleCanDecideTopUp(t));
        return { ...t, canDecide: false };
      });

    const scopedRecentAlerts = alertsRes.alerts.filter((a) => {
      if (isUserOnlyScope) {
        return (
          (a.scopeType === 'user_monthly' || a.scopeType === 'user_daily') &&
          scopedUserIdSet.has(a.scopeId)
        );
      }
      if (scopeType === 'org') return true;
      if (a.scopeType === 'org_monthly') return false;
      if (a.scopeType === 'bu_monthly') return scopeType === 'bu' && scopedBuIdSet.has(a.scopeId);
      if (a.scopeType === 'team_monthly') return scopedTeamIdSet.has(a.scopeId);
      return scopedUserIdSet.has(a.scopeId);
    });

    // Org-wide Cloud Billing reconciliation (exact UTC 7-day window, unfiltered org-wide GCP-reconciled models only,
    // excluding gateway_estimated_only external models so they never trigger false RATE_DRIFT_REVIEW)
    let reconciliation: ExtendedReconciliation | undefined;
    if (scopeType === 'org') {
      let reconStatus: ReconciliationStatus = 'NOT_CONFIGURED';
      let avgAbsDriftPct = 0;
      let avgSignedDriftPct: number | null = null;
      let reconRows: BillingReconciliationRow[] = [];
      let reconNote: string | null = null;
      let excludedExternalUsd = 0;

      if (!billingExportTable) {
        reconStatus = 'NOT_CONFIGURED';
      } else if (isFilteredNonGcpProvider) {
        reconStatus = 'NOT_CONFIGURED';
        reconNote =
          'GCP Cloud Billing reconciliation applies only to GCP/Vertex AI models (current filter selects non-GCP gateway_estimated_only models).';
      } else if (isHistoricalOutsideUtc7d) {
        reconStatus = 'PENDING_BILLING_EXPORT';
        reconNote = `GCP Cloud Billing reconciliation compares the rolling UTC 7-day window (${utc7StartDate} to ${utcTodayKey}); the selected period (${rangeStartDate} to ${rangeEndDate}) falls outside this window.`;
      } else if (billingQueryError) {
        reconStatus = 'QUERY_FAILED';
      } else if (billingMap) {
        const sourceReconBuckets = (
          reconUnfilteredUtcBuckets ?? filteredBuckets
        ).filter((b) => !isInternalPreFlightProbe(b));
        const gcpDailyEstMap = new Map<string, number>();
        for (const dk of utc7DayKeys) {
          gcpDailyEstMap.set(dk, 0);
        }
        for (const b of sourceReconBuckets) {
          if (b.usageDate < utc7StartDate || b.usageDate > utcTodayKey) continue;
          const calc = computeUsageCost(b, catalogById);
          if (isGcpBillingReconciledModel(b.servedModel, catalogById)) {
            gcpDailyEstMap.set(b.usageDate, (gcpDailyEstMap.get(b.usageDate) ?? 0) + calc.totalUsd);
          } else {
            excludedExternalUsd += calc.totalUsd;
          }
        }

        reconRows = utc7DayKeys.map((dk) => {
          const estimated = gcpDailyEstMap.get(dk) ?? 0;
          const billedRaw = billingMap.get(dk);
          if (billedRaw === undefined) {
            const isRecentLag = dk === utcTodayKey || dk === utcYesterdayKey;
            return {
              usageDate: dk,
              gatewayEstimatedUsd: Number(estimated.toFixed(2)),
              gcpBilledNetUsd: null,
              varianceUsd: null,
              variancePct: null,
              status:
                isRecentLag || estimated === 0
                  ? 'PENDING_BILLING_EXPORT'
                  : 'MISSING_BILLING_DATA',
            };
          }
          const billed = Number(billedRaw.toFixed(2));
          const estRounded = Number(estimated.toFixed(2));
          const varianceUsd = Number((billed - estRounded).toFixed(2));
          const variancePct =
            estRounded > 0
              ? Number(((varianceUsd / estRounded) * 100).toFixed(2))
              : billed > 0
                ? 100
                : 0;
          const rowStatus: ReconciliationStatus =
            Math.abs(variancePct) > 2.0 ? 'RATE_DRIFT_REVIEW' : 'RECONCILED';
          return {
            usageDate: dk,
            gatewayEstimatedUsd: estRounded,
            gcpBilledNetUsd: billed,
            varianceUsd,
            variancePct,
            status: rowStatus,
          };
        });
        const settled = reconRows.filter((r) => r.variancePct !== null);
        avgAbsDriftPct =
          settled.length > 0
            ? Number(
                (
                  settled.reduce((sum, r) => sum + Math.abs(r.variancePct ?? 0), 0) /
                  settled.length
                ).toFixed(2),
              )
            : 0;
        avgSignedDriftPct =
          settled.length > 0
            ? Number(
                (settled.reduce((sum, r) => sum + (r.variancePct ?? 0), 0) / settled.length).toFixed(
                  2,
                ),
              )
            : null;
        reconStatus =
          settled.length === 0
            ? 'PENDING_BILLING_EXPORT'
            : settled.some((r) => r.status === 'RATE_DRIFT_REVIEW') || avgAbsDriftPct > 2.0
              ? 'RATE_DRIFT_REVIEW'
              : 'RECONCILED';

        const notes: string[] = [];
        if (excludedExternalUsd > 0) {
          notes.push(
            `Excluded $${excludedExternalUsd.toFixed(2)} from gateway_estimated_only external models.`,
          );
        }
        if (!canReuseUnifiedForRecon) {
          notes.push(
            `Compared unfiltered org-wide GCP-billed models over the UTC 7-day window (${utc7StartDate} to ${utcTodayKey}).`,
          );
        }
        reconNote = notes.length > 0 ? notes.join(' ') : null;
      }

      reconciliation = {
        status: reconStatus,
        driftPct: avgAbsDriftPct,
        driftPctSigned: avgSignedDriftPct,
        error: billingQueryError,
        note: reconNote,
        ...(excludedExternalUsd > 0
          ? { excludedExternalUsd: Number(excludedExternalUsd.toFixed(4)) }
          : {}),
        rows: reconRows,
      };
    }

    // Build role-safe interactive scope breadcrumbs (Org -> BU -> Team -> User)
    const breadcrumbs: ScopeBreadcrumbItem[] = [];
    const allowOrgCrumb = !authUser || authUser.role === 'org_admin' || authUser.role === 'finops_viewer';
    const allowBuCrumb = allowOrgCrumb || authUser?.role === 'bu_admin';
    const allowTeamCrumb = allowBuCrumb || authUser?.role === 'team_manager';

    if (primaryOrg && allowOrgCrumb) {
      breadcrumbs.push({
        scopeType: 'org',
        scopeId: primaryOrg.orgId,
        scopeName: primaryOrg.name,
      });
    }
    if (scopeType === 'bu') {
      const buNode = buById.get(scopeId);
      if (buNode && allowBuCrumb) {
        breadcrumbs.push({ scopeType: 'bu', scopeId: buNode.buId, scopeName: buNode.name });
      }
    } else if (scopeType === 'team') {
      const teamNode = teamById.get(scopeId);
      const buNode = teamNode ? buById.get(teamNode.buId) : undefined;
      if (buNode && allowBuCrumb) {
        breadcrumbs.push({ scopeType: 'bu', scopeId: buNode.buId, scopeName: buNode.name });
      }
      if (teamNode && allowTeamCrumb) {
        breadcrumbs.push({ scopeType: 'team', scopeId: teamNode.teamId, scopeName: teamNode.name });
      }
    } else if (scopeType === 'user') {
      const uNode = userById.get(scopeId) ?? allActiveOrgUsers.find((u) => u.userId === scopeId);
      const teamNode = uNode ? teamById.get(uNode.teamId) : undefined;
      const buNode = uNode ? buById.get(uNode.buId) : undefined;
      if (buNode && allowBuCrumb) {
        breadcrumbs.push({ scopeType: 'bu', scopeId: buNode.buId, scopeName: buNode.name });
      }
      if (teamNode && allowTeamCrumb) {
        breadcrumbs.push({ scopeType: 'team', scopeId: teamNode.teamId, scopeName: teamNode.name });
      }
      if (uNode) {
        breadcrumbs.push({
          scopeType: 'user',
          scopeId: uNode.userId,
          scopeName: uNode.displayName,
        });
      }
    }

    const clampedByRole =
      (authUser?.role === 'bu_admin' && (query.scopeType === 'org' || !query.scopeType)) ||
      (authUser?.role === 'team_manager' && !query.scopeType) ||
      (authUser?.role === 'developer' && !query.scopeType);

    const prevActiveFromBuckets = countProvisionedActive(prevActiveUsers, scopedActiveUserIds);
    const prevActiveProvisionedUsersCount =
      skipPerPersonBuckets && prevRollupMaxMonthlyActiveUsers > 0
        ? Math.min(
            provisionedUsersCount,
            Math.max(prevActiveFromBuckets, prevRollupMaxMonthlyActiveUsers),
          )
        : prevActiveFromBuckets;

    const usageDataUnavailable =
      unified.dataUnavailable || (skipPerPersonBuckets && Boolean(monthlyRollupError));
    const usageDegraded =
      unified.degraded || (skipPerPersonBuckets && Boolean(monthlyRollupError));
    const usageDataUnavailableReason = usageDataUnavailable
      ? (unified.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON)
      : null;

    const response: AnalyticsUsageResponsePayload = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      cacheTargetPct: opsSettings.cacheTargetPct ?? 70,
      source: useBigQuery ? 'bigquery' : 'sql',
      billingModel: unified.billingModel,
      activeSource: unified.activeSource,
      sourceHealth,
      degraded: usageDegraded,
      dataUnavailable: usageDataUnavailable,
      dataUnavailableReason: usageDataUnavailableReason,
      customVsLitellmDriftPct: unified.customVsLitellmDriftPct,
      range: query.range,
      month: query.month ?? null,
      from: rangeStartDate,
      to: rangeEndDate,
      granularity: useMonthlyRollup ? 'month' : 'day',
      sinceIso,
      scope: {
        scopeType,
        scopeId,
        scopeName,
        costCenter,
        effectiveLimitUsd,
        monthlyUncapped: scopeMonthlyUncapped,
        uncapped: scopeMonthlyUncapped,
        utilizationPct,
        tpmLimit,
        rpmLimit,
        maxParallelRequests,
        clamped: clampedByRole,
        breadcrumbs,
      },
      filters: {
        provider: query.provider,
        modelId: query.modelId || null,
        clientSurface: query.clientSurface || null,
        telemetrySource: query.source,
      },
      summary: {
        ...summaryFinal,
        uncapped: scopeMonthlyUncapped,
        requestCount,
        allowCount,
        downgradedCount,
        blockedCount,
        activeUsersCount: activeProvisionedUsersCount,
        avgCostPerRequestUsd:
          requestCount > 0 ? Number((summaryFinal.totalUsd / requestCount).toFixed(6)) : 0,
        avgTokensPerRequest:
          requestCount > 0 ? Math.round(summaryFinal.totalTokens / requestCount) : 0,
        avgCostPerActiveUserUsd: Number(avgSpendPerActiveUserUsd.toFixed(2)),
        frontierSharePct:
          summaryFinal.totalUsd > 0
            ? Number(((frontierSpendUsd / summaryFinal.totalUsd) * 100).toFixed(1))
            : 0,
      },
      roi,
      adoption: {
        provisionedUsersCount,
        activeUsersCount: activeProvisionedUsersCount,
        ...(isHistorical
          ? {}
          : {
              activeUsers7dCount: activeProvisionedUsers7dCount,
              activeUsers28dCount: activeProvisionedUsers28dCount,
            }),
        adoptionRatePct,
        medianSpendPerActiveUserUsd,
        avgSpendPerActiveUserUsd: Number(avgSpendPerActiveUserUsd.toFixed(2)),
        funnel: adoptionFunnel,
        spendDistribution,
      },
      guardrails: {
        blockedCount: activeUsersBlockedCount,
        downgradedCount: activeUsersDowngradedCount,
        nearCapCount: nearCapPeopleCount,
        nearCapPeopleCount,
        nearCapTeamsCount,
        pendingTopupsCount: scopedPendingTopupsCount,
      },
      previousPeriod: {
        spendUsd: Number(prevSpendUsd.toFixed(2)),
        requestCount: prevRequestCount,
        cacheSavingsUsd: Number(prevCacheSavingsUsd.toFixed(2)),
        activeUsers: prevActiveProvisionedUsersCount,
        dailySeries: totalsOnly ? [] : previousDailySeries,
      },
      previousDailySeries: totalsOnly ? [] : previousDailySeries,
      pendingTopups: totalsOnly ? [] : scopedPendingTopups.slice(0, 10),
      recentAlerts: totalsOnly ? [] : scopedRecentAlerts.slice(0, 10),
      ...(reconciliation ? { reconciliation } : {}),
      forecast,
      dailySeries: totalsOnly ? [] : dailySeries,
      monthlySeries: totalsOnly ? [] : monthlySeries,
      attribution: attributionAndOutcomes.attribution,
      aiCoeOutcomes: attributionAndOutcomes.aiCoeOutcomes,
      byModel,
      childScopeType,
      byChildScope: totalsOnly ? [] : pagedChildRows,
      childPagination: totalsOnly
        ? { page: 1, pageSize: query.childPageSize, total: 0, totalPages: 1 }
        : {
            page: safeChildPage,
            pageSize: query.childPageSize,
            total: childTotal,
            totalPages: childTotalPages,
          },
      hourlySeries: totalsOnly ? [] : hourlySeries,
      bySurface: totalsOnly ? [] : bySurface,
      litellmNative,
      velocity: unified.velocity,
      activityHeatmap: totalsOnly ? [] : unified.activityHeatmap,
      engagement: unified.engagement,
      dailyLedger: totalsOnly ? [] : unified.dailyLedger,
      authMethodBreakdown: totalsOnly ? [] : unified.authMethodBreakdown,
      ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
      ...(totalsOnly ? { totalsOnly: true } : {}),
    };

      return { status: 200, entry: { response, roleCanDecideByTopUpId } };
    };

    const outcome = await usageResponseCache.getOrLoad(cacheKey, computeUsageOutcome, {
      shouldCache: (res) =>
        res.status === 200 &&
        !res.entry.response.degraded &&
        !res.entry.response.dataUnavailable,
    });
    if (outcome.status !== 200) {
      return reply.code(outcome.status).send({ error: outcome.error, code: outcome.code });
    }
    return materializeAnalyticsUsageForViewer(outcome.entry, authUser);
  });

  // Streaming / Full Chargeback CSV Export (zero 1,000-row cap, respects exact filters & RBAC)
  app.get('/api/v1/analytics/usage/export.csv', async (req, reply) => {
    const query = parseOrReply(UsageAnalyticsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    // Fetch via internal inject with maximum page size per pass or directly reuse /api/v1/analytics/usage logic
    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { sinceIso, untilIso, dayKeys, rangeStartDate, rangeEndDate } = resolveUsageWindow(
      query,
      now,
      timeZone,
      billingCycleStartDay,
    );

    const [tree, catalog, allUsers] = await Promise.all([
      buildHierarchyTree(services, { includeUsers: false, authUser }),
      services.repo.listModels(),
      services.repo.listUsers(),
    ]);
    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const primaryOrg = tree.organizations[0];
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );
    const userById = new Map(allUsers.map((u) => [u.userId, u] as const));

    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId: string = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    if (authUser?.role === 'developer') {
      scopeType = 'user';
      scopeId = authUser.userId;
    } else if (authUser?.role === 'team_manager') {
      if (scopeType === 'user' && query.scopeId && userById.get(query.scopeId)?.teamId === authUser.teamId) {
        scopeId = query.scopeId;
      } else {
        scopeType = 'team';
        scopeId = authUser.teamId;
      }
    } else if (authUser?.role === 'bu_admin') {
      if (scopeType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (scopeType === 'bu') {
        scopeId = authUser.buId;
      } else if (scopeType === 'team' && teamById.get(scopeId)?.buId !== authUser.buId) {
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (scopeType === 'user' && userById.get(scopeId)?.buId !== authUser.buId) {
        scopeType = 'bu';
        scopeId = authUser.buId;
      }
    }

    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
      modelId: query.modelId || undefined,
      clientSurface: query.clientSurface || undefined,
    };

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: allUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: dayKeys,
      fetchSinceIso: sinceIso,
      fetchUntilIso: untilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      filter: bucketFilter,
      providerFilter: query.provider,
      allowOrgWideLitellm:
        scopeType === 'org' &&
        (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager')),
      now,
    });

    const csvHeader = [
      'scope_type',
      'scope_id',
      'scope_name',
      'cost_center',
      'period_start',
      'period_end',
      'timezone',
      'telemetry_source',
      'provisioned_users',
      'active_users',
      'adoption_pct',
      'requests',
      'uncached_input_tokens',
      'cached_input_tokens',
      'output_tokens',
      'thinking_tokens',
      'total_tokens',
      'input_usd',
      'cached_input_usd',
      'output_usd',
      'thinking_usd',
      'total_usd',
      'avg_usd_per_active_user',
      'cache_savings_usd',
      'downgrade_savings_usd',
      'payg_vs_seats_usd',
      'downgraded_count',
      'blocked_count',
    ].join(',');

    if (unified.dataUnavailable) {
      const currentBillingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
      const singleMonth = resolveSingleBillingMonthForWindow({
        range: query.range,
        month: query.month,
        rangeStartDate,
        rangeEndDate,
        currentBillingMonth,
        billingCycleStartDay,
      });
      const canUseSnapshot =
        Boolean(singleMonth) &&
        query.source === 'all' &&
        query.provider === 'all' &&
        !query.modelId &&
        !query.clientSurface;
      const closure =
        canUseSnapshot && singleMonth
          ? await services.repo.getBillingPeriodClosure(singleMonth.billingMonth)
          : null;
      const selectedSnapshot =
        closure?.status === 'locked' && closure.snapshot
          ? selectClosedSnapshotRowsForScope(closure.snapshot, scopeType, scopeId)
          : null;
      if (closure?.status === 'locked' && closure.snapshot && selectedSnapshot?.eligible) {
        const snapshotLines: string[] = [csvHeader];
        for (const row of selectedSnapshot.rows) {
          const prov = row.provisionedUsers;
          const act = row.activeUsers ?? 0;
          const adoptPct =
            prov !== undefined && prov > 0
              ? ((act / prov) * 100).toFixed(1)
              : prov !== undefined
                ? '0.0'
                : '';
          const avgPerActive = act > 0 ? (row.actualSpendUsd / act).toFixed(4) : '';
          const paygVsSeats =
            row.paygVsSeatsSavingsUsd !== undefined && row.paygVsSeatsSavingsUsd !== null
              ? row.paygVsSeatsSavingsUsd.toFixed(2)
              : '';
          snapshotLines.push(
            [
              row.buIds.length === 1 ? 'bu' : 'cost_center',
              row.buIds.length === 1 ? row.buIds[0] : row.costCenter,
              row.buNames.join(', ') || row.costCenter,
              row.costCenter,
              closure.snapshot.periodStart ?? rangeStartDate,
              closure.snapshot.periodEnd ?? rangeEndDate,
              timeZone,
              'snapshot',
              prov ?? '',
              act,
              adoptPct,
              0,
              0,
              0,
              0,
              0,
              0,
              '0.000000',
              '0.000000',
              '0.000000',
              '0.000000',
              row.actualSpendUsd.toFixed(6),
              avgPerActive,
              (row.cacheSavingsUsd ?? 0).toFixed(6),
              (row.downgradeSavingsUsd ?? 0).toFixed(6),
              paygVsSeats,
              0,
              0,
            ]
              .map(escapeCsvCell)
              .join(','),
          );
        }
        const unattributed = scopeType === 'org' ? (closure.snapshot.unattributedSpendUsd ?? 0) : 0;
        if (unattributed > 0) {
          snapshotLines.push(
            [
              'cost_center',
              'UNASSIGNED',
              'Unattributed Spend',
              'UNASSIGNED',
              closure.snapshot.periodStart ?? rangeStartDate,
              closure.snapshot.periodEnd ?? rangeEndDate,
              timeZone,
              'snapshot',
              '',
              0,
              '',
              0,
              0,
              0,
              0,
              0,
              0,
              '0.000000',
              '0.000000',
              '0.000000',
              '0.000000',
              unattributed.toFixed(6),
              '',
              '0.000000',
              '0.000000',
              '',
              0,
              0,
            ]
              .map(escapeCsvCell)
              .join(','),
          );
        }
        const safeFilename = `agy-finops-${scopeType}-${rangeStartDate}_to_${rangeEndDate}.csv`;
        await recordAdminAudit(services, req, {
          action: 'logs.export',
          targetType: 'analytics_usage_csv',
          targetId: `${scopeType}:${scopeId}`,
          summary: `Exported closed-period snapshot usage CSV (${rangeStartDate} to ${rangeEndDate}, ${snapshotLines.length - 1} rows)`,
          after: {
            scopeType,
            scopeId,
            range: query.range,
            rows: snapshotLines.length - 1,
            snapshotUsed: true,
          },
        });
        reply.header('Content-Type', 'text/csv; charset=utf-8');
        reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
        reply.header('X-Agy-Snapshot-Used', 'true');
        return reply.send(snapshotLines.join('\n') + '\n');
      }
      return reply.code(503).send({
        error: unified.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
        code: 'DATA_UNAVAILABLE',
      });
    }

    const childScopeType: ScopeType | 'surface' =
      scopeType === 'org'
        ? 'bu'
        : scopeType === 'bu'
          ? 'team'
          : scopeType === 'team'
            ? 'user'
            : 'surface';

    const childMap = new Map<
      string,
      MutableBreakdown & {
        requestCount: number;
        downgradedCount: number;
        blockedCount: number;
        activeUsers: Set<string>;
        label?: string;
      }
    >();

    const activeUsersOnly = allUsers.filter((u) => u.status === 'active');
    const activeUserIdsCsv = new Set(activeUsersOnly.map((u) => u.userId));
    const provByBu = new Map<string, number>();
    const provByTeam = new Map<string, number>();
    for (const u of activeUsersOnly) {
      provByBu.set(u.buId, (provByBu.get(u.buId) ?? 0) + 1);
      provByTeam.set(u.teamId, (provByTeam.get(u.teamId) ?? 0) + 1);
    }

    for (const b of unified.activeBuckets) {
      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;
      if (isInternalPreFlightProbe(b)) continue;
      const calc = computeUsageCost(b, catalogById);
      const childKey =
        childScopeType === 'bu'
          ? b.buId
          : childScopeType === 'team'
            ? b.teamId
            : childScopeType === 'user'
              ? b.userId
              : b.clientSurface || 'antigravity';
      const cEntry = childMap.get(childKey) ?? {
        ...emptyBreakdown(),
        requestCount: 0,
        downgradedCount: 0,
        blockedCount: 0,
        activeUsers: new Set<string>(),
        label: childScopeType === 'user' ? b.userEmail : undefined,
      };
      addComputed(cEntry, calc);
      cEntry.requestCount += b.requestCount;
      if (
        b.userId &&
        (childScopeType === 'user' || childScopeType === 'surface' || activeUserIdsCsv.has(b.userId))
      ) {
        cEntry.activeUsers.add(b.userId);
      }
      if (b.budgetAction === 'DOWNGRADE') cEntry.downgradedCount += b.requestCount;
      if (b.budgetAction === 'BLOCK') cEntry.blockedCount += b.requestCount;
      childMap.set(childKey, cEntry);
    }
    const monthFraction = getMonthFraction({
      range: query.range,
      month: query.month,
      dayCount: dayKeys.length,
      billingMonth: getMonthKey(now, timeZone, billingCycleStartDay),
      billingCycleStartDay,
    });

    const csvLines: string[] = [csvHeader];
    const emitRow = (
      id: string,
      name: string,
      costCenter: string | null,
      provisionedCount?: number,
    ) => {
      const m = childMap.get(id);
      const f = finalizeBreakdown(m ?? emptyBreakdown());
      const actCount = m?.activeUsers.size ?? 0;
      const adoptPct =
        provisionedCount !== undefined && provisionedCount > 0
          ? ((actCount / provisionedCount) * 100).toFixed(1)
          : provisionedCount !== undefined
            ? '0.0'
            : '';
      const avgPerActive = actCount > 0 ? (f.totalUsd / actCount).toFixed(4) : '';
      const { savingsUsd: paygVsSeatsUsd } = compareWithSeats({
        seatPriceConfirmed: opsSettings.seatPriceConfirmed,
        seatPriceUsd: opsSettings.seatBenchmarkUsdPerUser,
        activePeople: actCount,
        monthFraction,
        spendUsd: f.totalUsd,
      });
      const paygVsSeats =
        provisionedCount !== undefined && paygVsSeatsUsd !== null ? paygVsSeatsUsd.toFixed(2) : '';
      csvLines.push(
        [
          childScopeType,
          id,
          name,
          costCenter ?? '',
          rangeStartDate,
          rangeEndDate,
          timeZone,
          query.source,
          provisionedCount ?? '',
          actCount,
          adoptPct,
          m?.requestCount ?? 0,
          f.uncachedInputTokens,
          f.cachedInputTokens,
          f.outputTokens,
          f.thinkingTokens,
          f.totalTokens,
          f.inputCostUsd.toFixed(6),
          f.cachedInputCostUsd.toFixed(6),
          f.outputCostUsd.toFixed(6),
          f.thinkingCostUsd.toFixed(6),
          f.totalUsd.toFixed(6),
          avgPerActive,
          f.cacheSavingsUsd.toFixed(6),
          f.downgradeSavingsUsd.toFixed(6),
          paygVsSeats,
          m?.downgradedCount ?? 0,
          m?.blockedCount ?? 0,
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    };

    const emittedIds = new Set<string>();
    if (childScopeType === 'bu') {
      for (const bu of primaryOrg?.businessUnits ?? []) {
        emittedIds.add(bu.buId);
        emitRow(bu.buId, bu.name, bu.costCenter, provByBu.get(bu.buId) ?? bu.userCount);
      }
    } else if (childScopeType === 'team') {
      const bu = buById.get(scopeId);
      for (const team of bu?.teams ?? []) {
        emittedIds.add(team.teamId);
        emitRow(
          team.teamId,
          team.name,
          bu?.costCenter ?? null,
          provByTeam.get(team.teamId) ?? team.userCount,
        );
      }
    } else if (childScopeType === 'user') {
      const team = teamById.get(scopeId);
      const buCc = team ? (buById.get(team.buId)?.costCenter ?? null) : null;
      for (const u of allUsers.filter((usr) => usr.teamId === scopeId)) {
        emittedIds.add(u.userId);
        emitRow(u.userId, `${u.displayName} (${u.email})`, buCc);
      }
    }
    for (const [id, m] of childMap.entries()) {
      if (!emittedIds.has(id)) {
        emitRow(id, m.label ?? id, null);
      }
    }

    const safeFilename = `agy-finops-${scopeType}-${rangeStartDate}_to_${rangeEndDate}.csv`;
    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'analytics_usage_csv',
      targetId: `${scopeType}:${scopeId}`,
      summary: `Exported usage analytics CSV (${rangeStartDate} to ${rangeEndDate}, ${csvLines.length - 1} rows)`,
      after: { scopeType, scopeId, range: query.range, rows: csvLines.length - 1 },
    });
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
    return reply.send(csvLines.join('\n') + '\n');
  });

  // -------------------------------------------------------------------------
  // Org-Wide Top Spenders Leaderboard (Workstream 6B) — JSON + CSV Export
  // -------------------------------------------------------------------------
  type ExtendedTopSpenderRow = TopSpenderRow & {
    userEmail: string;
    costCenter: string | null;
    monthlyLimitUsd: number;
  };
  type ExtendedTopSpendersResponse = Omit<TopSpendersResponse, 'items'> & {
    items: ExtendedTopSpenderRow[];
    degraded: boolean;
    dataUnavailable: boolean;
    dataUnavailableReason: string | null;
    sourceHealth: TelemetrySourceHealth[];
  };
  interface TopSpendersBuilt {
    rows: ExtendedTopSpenderRow[];
    response: ExtendedTopSpendersResponse;
    rangeStartDate: string;
    rangeEndDate: string;
  }
  type TopSpendersOutcome =
    | { status: 200; built: TopSpendersBuilt }
    | { status: 403 | 404; error: string; code: string };

  const topSpendersCache = createScopedResponseCache<TopSpendersOutcome>(
    ANALYTICS_RESPONSE_CACHE_MAX_ENTRIES,
    ANALYTICS_RESPONSE_CACHE_TTL_MS,
  );

  async function computeTopSpenders(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<TopSpendersBuilt | null> {
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      reply.code(403).send({
        error: 'Developers cannot view the organization top spenders leaderboard',
        code: 'FORBIDDEN_ROLE',
      });
      return null;
    }

    const query = parseOrReply(TopSpendersQuerySchema, req.query ?? {}, reply);
    if (!query) return null;

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const { todayKey, sinceIso, untilIso, dayKeys, rangeStartDate, rangeEndDate } =
      resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;

    const cacheKey = JSON.stringify({
      ...buildAnalyticsViewerKey(authUser),
      scope: { scopeType: query.scopeType ?? null, scopeId: query.scopeId ?? null },
      period: {
        range: query.range,
        month: query.month ?? null,
        from: query.from ?? null,
        to: query.to ?? null,
      },
      since: sinceIso,
      until: untilIso,
      todayKey,
      source: query.source,
      search: query.search?.trim().toLowerCase() ?? '',
      sortBy: query.sortBy,
      page: query.page,
      pageSize: query.pageSize,
      backend: useBigQuery ? 'bigquery' : 'sql',
      bqEpoch: useBigQuery ? (services.bqTelemetry.cacheEpoch ?? 0) : 0,
      finopsEpoch: getFinopsCacheEpoch(services),
      ops: {
        updatedAt: opsSettings.updatedAt ?? null,
        timeZone,
        billingCycleStartDay,
        vertexDirectTable: (
          opsSettings.bqAgyVertexDirectTable ||
          services.config.bqAgyVertexDirectTable ||
          ''
        ).trim(),
        vertexAuditTable: (
          opsSettings.bqAgyVertexAuditTable ||
          services.config.bqAgyVertexAuditTable ||
          ''
        ).trim(),
      },
    });

    const outcome = await topSpendersCache.getOrLoad(
      cacheKey,
      async (): Promise<TopSpendersOutcome> => {

    const [orgs, bus, teams, allUsers, allPolicies, catalog, sqlRollup, bqRollup] =
      await Promise.all([
        services.repo.listOrganizations(),
        services.repo.listBusinessUnits(),
        services.repo.listTeams(),
        services.repo.listUsers(),
        services.repo.listBudgetPolicies(),
        services.repo.listModels(),
        services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
        useBigQuery
          ? services.bqTelemetry
              .getScopeSpendSummary({ monthStartIso, dayStartIso })
              .catch(() => ({
                monthlyByUser: new Map(),
                dailyByUser: new Map(),
                monthlyByTeam: new Map(),
                monthlyByBu: new Map(),
                monthlyByOrg: new Map(),
              }))
          : Promise.resolve({
              monthlyByUser: new Map(),
              dailyByUser: new Map(),
              monthlyByTeam: new Map(),
              monthlyByBu: new Map(),
              monthlyByOrg: new Map(),
            }),
      ]);

    const primaryOrg = orgs[0];
    const orgById = new Map(orgs.map((o) => [o.orgId, o]));
    const buById = new Map(bus.map((b) => [b.buId, b]));
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const userById = new Map(allUsers.map((u) => [u.userId, u]));
    const userByEmailLower = new Map<string, User>();
    for (const u of allUsers) {
      const emailKey = u.email?.trim().toLowerCase();
      if (!emailKey) continue;
      const existing = userByEmailLower.get(emailKey);
      if (!existing || (existing.status !== 'active' && u.status === 'active')) {
        userByEmailLower.set(emailKey, u);
      }
    }
    const aliasIdsByCanonicalUid = new Map<string, Set<string>>();
    for (const u of allUsers) {
      const emailKey = u.email?.trim().toLowerCase();
      const canonical = emailKey ? userByEmailLower.get(emailKey) : u;
      const targetUid = canonical?.userId ?? u.userId;
      let set = aliasIdsByCanonicalUid.get(targetUid);
      if (!set) {
        set = new Set<string>();
        aliasIdsByCanonicalUid.set(targetUid, set);
      }
      set.add(u.userId);
    }
    const policyByKey = new Map(allPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));

    const scope = resolveReportScope(
      query,
      authUser,
      {
        teamBuId: (teamId) => teamById.get(teamId)?.buId,
        person: (userId) => userById.get(userId),
        defaultScopeId: (type) =>
          type === 'org'
            ? (primaryOrg?.orgId ?? 'org-enterprise')
            : type === 'bu'
              ? (bus[0]?.buId ?? '')
              : type === 'team'
                ? (teams[0]?.teamId ?? '')
                : (allUsers[0]?.userId ?? ''),
      },
      {
        widerThanTeam: 'narrow',
        messages: {
          otherTeam: 'Team managers can only view top spenders for their own team',
          personOutsideTeam: 'Team managers can only inspect users within their own team',
          otherUnit: 'BU admins can only view top spenders for their own business unit',
          teamOutsideUnit: 'BU admins can only inspect teams within their own business unit',
          personOutsideUnit: 'BU admins can only inspect users within their own business unit',
        },
      },
    );
    if (!scope.allowed) {
      return { status: 403, error: scope.error, code: scope.code };
    }
    const { scopeType, scopeId, narrowed: clamped } = scope;

    let scopeName = scopeId;
    if (scopeType === 'org') {
      scopeName = orgById.get(scopeId)?.name ?? primaryOrg?.name ?? scopeId;
    } else if (scopeType === 'bu') {
      const b = buById.get(scopeId);
      if (!b) {
        return { status: 404, error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = b.name;
    } else if (scopeType === 'team') {
      const t = teamById.get(scopeId);
      if (!t) {
        return { status: 404, error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = t.name;
    } else {
      const u = userById.get(scopeId);
      if (!u) {
        return { status: 404, error: `User '${scopeId}' not found`, code: 'NOT_FOUND' };
      }
      scopeName = `${u.displayName} (${u.email})`;
    }

    const inScope = (buId: string, teamId: string, userId: string): boolean => {
      if (scopeType === 'user') return userId === scopeId;
      if (scopeType === 'team') return teamId === scopeId;
      if (scopeType === 'bu') return buId === scopeId;
      return true;
    };

    const seenScopedEmails = new Set<string>();
    const scopedActiveUsers = allUsers.filter((u) => {
      if (u.status !== 'active' || !inScope(u.buId, u.teamId, u.userId)) return false;
      const emailKey = u.email?.trim().toLowerCase();
      if (emailKey) {
        const canonical = userByEmailLower.get(emailKey);
        if (canonical && canonical.userId !== u.userId) return false;
        if (seenScopedEmails.has(emailKey)) return false;
        seenScopedEmails.add(emailKey);
      }
      return true;
    });
    const scopedAllUsers = allUsers.filter((u) => {
      if (!inScope(u.buId, u.teamId, u.userId)) return false;
      const emailKey = u.email?.trim().toLowerCase();
      if (emailKey) {
        const canonical = userByEmailLower.get(emailKey);
        if (canonical && canonical.userId !== u.userId) return false;
      }
      return true;
    });

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedAllUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: dayKeys,
      fetchSinceIso: sinceIso,
      fetchUntilIso: untilIso,
      includeHeatmap: false,
      includeHourly: false,
      hourlySinceIso: sinceIso,
      filter: {
        orgId: scopeType === 'org' ? scopeId : undefined,
        buId: scopeType === 'bu' ? scopeId : undefined,
        teamId: scopeType === 'team' ? scopeId : undefined,
        userId: scopeType === 'user' ? scopeId : undefined,
      },
      providerFilter: 'all',
      allowOrgWideLitellm: false,
      now,
    });

    interface UserAgg {
      spendUsd: number;
      requestCount: number;
      totalTokens: number;
      totalInputTokens: number;
      cachedInputTokens: number;
      cacheSavingsUsd: number;
      modelSpend: Map<string, number>;
      aliasUserIds: Set<string>;
      fallbackEmail: string;
      fallbackBuId: string;
      fallbackTeamId: string;
    }

    const aggByUser = new Map<string, UserAgg>();
    const unknownEmailCanonicalUid = new Map<string, string>();
    for (const b of unified.activeBuckets) {
      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;
      if (isInternalPreFlightProbe(b)) continue;
      if (!b.userId && !b.userEmail) continue;
      const byId = b.userId ? userById.get(b.userId) : undefined;
      const emailKey = (b.userEmail || byId?.email || '').trim().toLowerCase();
      const canonicalByEmail = emailKey ? userByEmailLower.get(emailKey) : undefined;
      const canonicalUser =
        byId && byId.status === 'active' ? byId : (canonicalByEmail ?? byId);
      let canonicalUid = canonicalUser?.userId ?? b.userId;
      if (!canonicalUser && emailKey) {
        const existingFallback = unknownEmailCanonicalUid.get(emailKey);
        if (existingFallback) {
          canonicalUid = existingFallback;
        } else if (canonicalUid) {
          unknownEmailCanonicalUid.set(emailKey, canonicalUid);
        }
      }
      if (!canonicalUid) continue;
      const resolvedBuId = canonicalUser?.buId ?? b.buId;
      const resolvedTeamId = canonicalUser?.teamId ?? b.teamId;
      if (!inScope(resolvedBuId, resolvedTeamId, canonicalUid)) continue;
      const calc = computeUsageCost(b, catalogById);
      const cur = aggByUser.get(canonicalUid) ?? {
        spendUsd: 0,
        requestCount: 0,
        totalTokens: 0,
        totalInputTokens: 0,
        cachedInputTokens: 0,
        cacheSavingsUsd: 0,
        modelSpend: new Map<string, number>(),
        aliasUserIds: new Set<string>([canonicalUid]),
        fallbackEmail: canonicalUser?.email || b.userEmail || canonicalUid,
        fallbackBuId: resolvedBuId,
        fallbackTeamId: resolvedTeamId,
      };
      if (b.userId) cur.aliasUserIds.add(b.userId);
      cur.spendUsd += calc.totalUsd;
      cur.requestCount += b.requestCount;
      cur.totalTokens += calc.totalTokens;
      cur.totalInputTokens += calc.totalInputTokens;
      cur.cachedInputTokens += calc.cachedInputTokens;
      cur.cacheSavingsUsd += calc.cacheSavingsUsd;
      const resolvedModel = resolveModelAlias(b.servedModel);
      cur.modelSpend.set(resolvedModel, (cur.modelSpend.get(resolvedModel) ?? 0) + calc.totalUsd);
      aggByUser.set(canonicalUid, cur);
    }

    const candidateUserIds = new Set<string>([
      ...scopedAllUsers.map((u) => u.userId),
      ...aggByUser.keys(),
    ]);

    const searchLower = query.search?.trim().toLowerCase() ?? '';
    const isDefaultMtdAll =
      query.range === 'mtd' && !query.month && query.source === 'all';

    const unsortedRows: ExtendedTopSpenderRow[] = [];
    let unroundedSpendUsd = 0;
    for (const uid of candidateUserIds) {
      const user = userById.get(uid);
      const agg = aggByUser.get(uid);
      const buId = user?.buId ?? agg?.fallbackBuId ?? '';
      const teamId = user?.teamId ?? agg?.fallbackTeamId ?? '';
      if (!inScope(buId, teamId, uid)) continue;

      const email = user?.email ?? agg?.fallbackEmail ?? uid;
      const displayName = user?.displayName ?? email;
      const bu = buById.get(buId);
      const team = teamById.get(teamId);
      const buName = bu?.name ?? buId;
      const teamName = team?.name ?? teamId;
      const costCenter = bu?.costCenter ?? null;

      if (searchLower) {
        const hay = `${displayName} ${email} ${uid} ${buName} ${teamName} ${costCenter ?? ''}`.toLowerCase();
        if (!hay.includes(searchLower)) continue;
      }

      const policy = policyByKey.get(`user:${uid}`) ?? makeFallbackPolicy('user', uid);
      const monthlyUncapped = Boolean(policy.monthlyUncapped);
      const effectiveLimitUsd = computeEffectiveLimitUsd(policy, now);
      const mergedAliasIds = new Set<string>([uid]);
      for (const knownId of aliasIdsByCanonicalUid.get(uid) ?? []) {
        mergedAliasIds.add(knownId);
      }
      for (const aliasId of agg?.aliasUserIds ?? []) {
        mergedAliasIds.add(aliasId);
      }
      let sqlMtdMicro = 0;
      let bqMtdMicro = 0;
      let sqlDailyMicro = 0;
      let bqDailyMicro = 0;
      for (const aliasId of mergedAliasIds) {
        sqlMtdMicro += sqlRollup.monthlyByUser.get(aliasId)?.spendMicroUsd ?? 0;
        bqMtdMicro += bqRollup.monthlyByUser.get(aliasId)?.spendMicroUsd ?? 0;
        sqlDailyMicro += sqlRollup.dailyByUser.get(aliasId) ?? 0;
        bqDailyMicro += bqRollup.dailyByUser.get(aliasId) ?? 0;
      }
      const mtdSpendUsd = microUsdToUsd(Math.max(sqlMtdMicro, bqMtdMicro));
      const dailyMicro = Math.max(sqlDailyMicro, bqDailyMicro);
      const dailySpendUsd = microUsdToUsd(dailyMicro);
      const dailyUtilPct =
        policy.dailyUsdLimit !== null && policy.dailyUsdLimit > 0
          ? computeUtilizationPct(dailySpendUsd, policy.dailyUsdLimit)
          : null;

      const spendUsd = isDefaultMtdAll
        ? Math.max(agg?.spendUsd ?? 0, mtdSpendUsd)
        : (agg?.spendUsd ?? 0);
      unroundedSpendUsd += spendUsd;
      const utilizationPct = computeUtilizationPct(mtdSpendUsd, effectiveLimitUsd, monthlyUncapped);
      const status = computeBudgetStatus(utilizationPct, policy, dailyUtilPct);
      const reqCount = agg?.requestCount ?? 0;
      const totalTokens = Math.round(agg?.totalTokens ?? 0);
      const cacheHitRatePct =
        agg && agg.totalInputTokens > 0
          ? Number(((agg.cachedInputTokens / agg.totalInputTokens) * 100).toFixed(1))
          : 0;
      const cacheSavingsUsd = Number((agg?.cacheSavingsUsd ?? 0).toFixed(4));

      let topModelId: string | null = null;
      let topModelSpend = -1;
      if (agg) {
        for (const [mId, mUsd] of agg.modelSpend.entries()) {
          if (mUsd > topModelSpend) {
            topModelSpend = mUsd;
            topModelId = mId;
          }
        }
      }
      const topModelName = topModelId
        ? (catalogById.get(topModelId)?.displayName ??
            getDefaultModelPricing(topModelId)?.displayName ??
            topModelId)
        : null;

      unsortedRows.push({
        rank: 1,
        userId: uid,
        email,
        userEmail: email,
        displayName,
        buId,
        buName,
        teamId,
        teamName,
        costCenter,
        role: user?.role ?? 'developer',
        userStatus: user?.status ?? 'active',
        spendUsd: Number(spendUsd.toFixed(4)),
        mtdSpendUsd: Number(mtdSpendUsd.toFixed(4)),
        effectiveLimitUsd: Number(effectiveLimitUsd.toFixed(2)),
        monthlyLimitUsd: Number(effectiveLimitUsd.toFixed(2)),
        monthlyUncapped,
        utilizationPct,
        status,
        requestCount: reqCount,
        totalTokens,
        cacheHitRatePct,
        cacheSavingsUsd,
        topModelId,
        topModelName,
        avgCostPerRequestUsd: reqCount > 0 ? Number((spendUsd / reqCount).toFixed(6)) : 0,
      });
    }

    unsortedRows.sort((a, b) => {
      switch (query.sortBy) {
        case 'utilization_desc':
          return (
            b.utilizationPct - a.utilizationPct ||
            b.spendUsd - a.spendUsd ||
            a.displayName.localeCompare(b.displayName)
          );
        case 'tokens_desc':
          return (
            b.totalTokens - a.totalTokens ||
            b.spendUsd - a.spendUsd ||
            a.displayName.localeCompare(b.displayName)
          );
        case 'requests_desc':
          return (
            b.requestCount - a.requestCount ||
            b.spendUsd - a.spendUsd ||
            a.displayName.localeCompare(b.displayName)
          );
        case 'name_asc':
          return a.displayName.localeCompare(b.displayName) || b.spendUsd - a.spendUsd;
        case 'spend_desc':
        default:
          return (
            b.spendUsd - a.spendUsd ||
            b.totalTokens - a.totalTokens ||
            a.displayName.localeCompare(b.displayName)
          );
      }
    });

    const rankedRows = unsortedRows.map((row, idx) => ({ ...row, rank: idx + 1 }));
    const total = rankedRows.length;
    const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
    const safePage = Math.min(Math.max(1, query.page), totalPages);
    const startIdx = (safePage - 1) * query.pageSize;
    const items = rankedRows.slice(startIdx, startIdx + query.pageSize);

    const totalSpendUsd = Number(unroundedSpendUsd.toFixed(4));
    const totalRequests = rankedRows.reduce((sum, r) => sum + r.requestCount, 0);
    const totalTokens = rankedRows.reduce((sum, r) => sum + r.totalTokens, 0);
    const activeUsersCount = rankedRows.filter((r) => r.requestCount > 0 || r.spendUsd > 0).length;
    const usersWithSpendCount = rankedRows.filter((r) => r.spendUsd > 0).length;
    const inactiveUsersCount = rankedRows.filter((r) => r.userStatus !== 'active').length;

    return {
      status: 200,
      built: {
        rows: rankedRows,
        rangeStartDate,
        rangeEndDate,
        response: {
          generatedAt: now.toISOString(),
          timezone: timeZone,
          source: useBigQuery ? 'bigquery' : 'sql',
          range: query.range,
          month: query.month ?? null,
          scope: {
            scopeType,
            scopeId,
            scopeName,
            clamped,
          },
          items,
          total,
          page: safePage,
          pageSize: query.pageSize,
          totalPages,
          summary: {
            totalSpendUsd,
            totalRequests,
            totalTokens,
            activeUsersCount,
            usersWithSpendCount,
            inactiveUsersCount,
          },
          degraded: unified.degraded,
          dataUnavailable: unified.dataUnavailable,
          dataUnavailableReason: unified.dataUnavailableReason,
          sourceHealth: unified.sourceHealth,
        },
      },
    };
      },
      {
        shouldCache: (res) =>
          res.status === 200 &&
          !res.built.response.degraded &&
          !res.built.response.dataUnavailable,
      },
    );

    if (outcome.status !== 200) {
      reply.code(outcome.status).send({ error: outcome.error, code: outcome.code });
      return null;
    }
    return outcome.built;
  }

  app.get('/api/v1/analytics/top-spenders', async (req, reply) => {
    const built = await computeTopSpenders(req, reply);
    if (!built) return;
    return built.response;
  });

  app.get('/api/v1/analytics/top-spenders/export.csv', async (req, reply) => {
    const built = await computeTopSpenders(req, reply);
    if (!built) return;
    if (built.response.dataUnavailable) {
      return reply.code(503).send({
        error: built.response.dataUnavailableReason ?? DEFAULT_DATA_UNAVAILABLE_REASON,
        code: 'DATA_UNAVAILABLE',
      });
    }

    const header = [
      'rank',
      'user_id',
      'user_email',
      'display_name',
      'bu_id',
      'bu_name',
      'team_id',
      'team_name',
      'cost_center',
      'role',
      'user_status',
      'spend_usd',
      'mtd_spend_usd',
      'monthly_limit_usd',
      'monthly_uncapped',
      'utilization_pct',
      'budget_status',
      'request_count',
      'total_tokens',
      'cache_hit_rate_pct',
      'cache_savings_usd',
      'top_model',
      'avg_cost_per_request_usd',
    ].join(',');

    const lines: string[] = [header];
    for (const r of built.rows) {
      lines.push(
        [
          r.rank,
          r.userId,
          r.userEmail,
          r.displayName,
          r.buId,
          r.buName,
          r.teamId,
          r.teamName,
          r.costCenter ?? '',
          r.role,
          r.userStatus,
          r.spendUsd.toFixed(4),
          r.mtdSpendUsd.toFixed(4),
          r.monthlyUncapped ? 'UNCAPPED' : r.monthlyLimitUsd.toFixed(2),
          r.monthlyUncapped ? 'true' : 'false',
          r.utilizationPct.toFixed(1),
          r.status,
          r.requestCount,
          r.totalTokens,
          r.cacheHitRatePct.toFixed(1),
          r.cacheSavingsUsd.toFixed(4),
          r.topModelName ?? '',
          r.avgCostPerRequestUsd.toFixed(6),
        ]
          .map(escapeCsvCell)
          .join(','),
      );
    }

    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'top_spenders_csv',
      targetId: `${built.response.scope.scopeType}:${built.response.scope.scopeId}`,
      summary: `Exported top spenders CSV (${built.rangeStartDate} to ${built.rangeEndDate}, ${built.rows.length} rows)`,
      after: {
        scopeType: built.response.scope.scopeType,
        scopeId: built.response.scope.scopeId,
        rows: built.rows.length,
      },
    });

    const filename = `agy-top-spenders-${built.response.scope.scopeType}-${built.rangeStartDate}_to_${built.rangeEndDate}.csv`;
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(`${lines.join('\n')}\n`);
  });
}
