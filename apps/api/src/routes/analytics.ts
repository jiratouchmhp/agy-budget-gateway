import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TopSpendersQuerySchema,
  UsageAnalyticsQuerySchema,
  computeBudgetStatus,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeEffectiveLimitUsd,
  computeStatisticalForecast,
  computeUtilizationPct,
  getDefaultModelPricing,
  isFirstPartyModel,
  microUsdToUsd,
  resolveModelAlias,
  type AdoptionFunnelStage,
  type BillingReconciliationRow,
  type DailyUsagePoint,
  type FinOpsEvent,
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
  type TokenCostBreakdown,
  type TokenUsageAnalyticsResponse,
  type TopSpenderRow,
  type TopSpendersResponse,
  type TopUpRequest,
  type UsageTimeRange,
  type User,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import type {
  AiCoeOutcomesSummary,
  AttributionDimensionRow,
  MonthlyUsageRollupRow,
  UsageAttributionSummary,
} from '../services/bigqueryTelemetry.js';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getPeriodKeys,
  getUtcDateKey,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { fetchUnifiedTelemetry } from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  buildMetrics,
  computeEffectiveUserStatus,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  type AppServices,
} from './context.js';
import { listMergedBudgetAlerts } from './logs.js';

function isInternalPreFlightProbe(
  bucket: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  const served = (bucket.servedModel || '').trim().toLowerCase();
  const requested = (bucket.requestedModel || '').trim().toLowerCase();
  const surface = (bucket.clientSurface || '').trim().toLowerCase();
  return (
    served.startsWith('__agy_probe_') ||
    requested.startsWith('__agy_probe_') ||
    surface === 'ops-model-preflight'
  );
}

function inferProvider(modelId: string, catalogById: Map<string, ModelCatalogEntry>): ModelProvider {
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

function computeRangeStart(
  range: UsageTimeRange,
  now: Date,
  timeZone: string,
  explicitMonth?: string,
  customFrom?: string,
  customTo?: string,
): {
  sinceIso: string;
  untilIso: string;
  rangeEndInclusiveIso: string;
  dayKeys: string[];
  previousSinceIso: string;
  previousKeys: string[];
  spanDays: number;
} {
  const todayKey = getDateKeyInTz(now, timeZone);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
  let startUtc: Date;
  let endUtc: Date = todayUtc;

  const parseYmdUtc = (raw?: string): Date | null => {
    if (!raw || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const [y, m, d] = raw.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return Number.isNaN(dt.getTime()) ? null : dt;
  };

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth)) {
    const [ey, em] = explicitMonth.split('-').map(Number);
    startUtc = new Date(Date.UTC(ey, em - 1, 1));
    const lastOfMonth = new Date(Date.UTC(ey, em, 0));
    endUtc = lastOfMonth.getTime() < todayUtc.getTime() ? lastOfMonth : todayUtc;
  } else if (range === 'custom') {
    const parsedEnd = parseYmdUtc(customTo) ?? todayUtc;
    const parsedStart =
      parseYmdUtc(customFrom) ??
      new Date(
        Date.UTC(parsedEnd.getUTCFullYear(), parsedEnd.getUTCMonth(), parsedEnd.getUTCDate() - 29),
      );
    if (parsedStart.getTime() <= parsedEnd.getTime()) {
      startUtc = parsedStart;
      endUtc = parsedEnd;
    } else {
      startUtc = parsedEnd;
      endUtc = parsedStart;
    }
    const maxStartMs = endUtc.getTime() - 365 * 86_400_000;
    if (startUtc.getTime() < maxStartMs) {
      startUtc = new Date(maxStartMs);
    }
  } else if (range === 'last_month') {
    startUtc = new Date(Date.UTC(ty, tm - 2, 1));
    endUtc = new Date(Date.UTC(ty, tm - 1, 0));
  } else if (range === '1d') {
    startUtc = todayUtc;
  } else if (range === '7d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 6));
  } else if (range === '14d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 13));
  } else if (range === '30d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 29));
  } else if (range === '90d') {
    startUtc = new Date(Date.UTC(ty, tm - 1, td - 89));
  } else if (range === 'qtd') {
    const qStartMonth0 = Math.floor((tm - 1) / 3) * 3;
    startUtc = new Date(Date.UTC(ty, qStartMonth0, 1));
  } else if (range === 'ytd') {
    startUtc = new Date(Date.UTC(ty, 0, 1));
  } else if (range === '12m') {
    startUtc = new Date(Date.UTC(ty, tm - 12, 1));
  } else {
    startUtc = new Date(Date.UTC(ty, tm - 1, 1));
  }

  const dayKeys: string[] = [];
  const cursor = new Date(startUtc.getTime());
  while (cursor.getTime() <= endUtc.getTime()) {
    dayKeys.push(getUtcDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const spanDays = Math.max(1, dayKeys.length);
  const prevStart = new Date(startUtc.getTime());
  prevStart.setUTCDate(prevStart.getUTCDate() - spanDays);
  const previousKeys: string[] = [];
  const prevCursor = new Date(prevStart.getTime());
  for (let i = 0; i < spanDays; i += 1) {
    previousKeys.push(getUtcDateKey(prevCursor));
    prevCursor.setUTCDate(prevCursor.getUTCDate() + 1);
  }

  const nextDayAfterEnd = new Date(endUtc.getTime() + 86_400_000);
  const nextDayKey = getUtcDateKey(nextDayAfterEnd);
  const untilIso = getLocalMidnightIsoInTz(nextDayKey, timeZone);
  const rangeEndInclusiveIso = new Date(Date.parse(untilIso) - 1).toISOString();

  return {
    sinceIso: getLocalMidnightIsoInTz(dayKeys[0] ?? todayKey, timeZone),
    untilIso,
    rangeEndInclusiveIso,
    dayKeys,
    previousSinceIso: getLocalMidnightIsoInTz(previousKeys[0] ?? todayKey, timeZone),
    previousKeys,
    spanDays,
  };
}

const WORKFLOW_TYPE_LABELS: Record<string, string> = {
  interactive_ide: 'Interactive IDE',
  ci_agent: 'CI Agent',
  background_subagent: 'Background Subagent',
  api: 'API',
};

function computeAttributionAndOutcomesFromEvents(params: {
  events: readonly FinOpsEvent[];
  orgId?: string;
  clientSurface?: string;
  providerFilter?: string;
  catalogById: Map<string, ModelCatalogEntry>;
}): {
  attribution: UsageAttributionSummary;
  aiCoeOutcomes: AiCoeOutcomesSummary;
} {
  const { events, orgId, clientSurface, providerFilter, catalogById } = params;

  interface DimAcc {
    requestCount: number;
    totalTokens: number;
    totalUsd: number;
    users: Set<string>;
    conversations: Set<string>;
  }

  const repoMap = new Map<string, DimAcc>();
  const projectMap = new Map<string, DimAcc>();
  const workflowMap = new Map<string, DimAcc>();

  let completedRequests = 0;
  let erroredRequests = 0;
  let errorLoopWasteUsd = 0;
  let totalUsd = 0;

  const bumpDim = (map: Map<string, DimAcc>, key: string, ev: FinOpsEvent, tokens: number, usd: number) => {
    let acc = map.get(key);
    if (!acc) {
      acc = {
        requestCount: 0,
        totalTokens: 0,
        totalUsd: 0,
        users: new Set<string>(),
        conversations: new Set<string>(),
      };
      map.set(key, acc);
    }
    acc.requestCount += 1;
    acc.totalTokens += tokens;
    acc.totalUsd += usd;
    if (ev.userId) acc.users.add(ev.userId);
    if (ev.conversationId && ev.conversationId.trim()) {
      acc.conversations.add(ev.conversationId.trim());
    }
  };

  for (const ev of events) {
    if (
      isInternalPreFlightProbe({
        servedModel: ev.servedModel,
        requestedModel: ev.requestedModel,
        clientSurface: ev.clientSurface,
      })
    ) {
      continue;
    }
    if (orgId && ev.orgId !== orgId) continue;
    if (clientSurface && ev.clientSurface !== clientSurface) continue;
    if (providerFilter && providerFilter !== 'all') {
      if (inferProvider(ev.servedModel, catalogById) !== providerFilter) continue;
    }

    const usd = Math.max(0, Number.isFinite(ev.estimatedUsd) ? ev.estimatedUsd : 0);
    const tokens =
      Math.max(0, ev.inputTokens) +
      Math.max(0, ev.outputTokens) +
      Math.max(0, ev.thinkingTokens);
    const isError = ev.httpStatus >= 400 || ev.budgetAction === 'BLOCK';

    totalUsd += usd;
    if (isError) {
      erroredRequests += 1;
      errorLoopWasteUsd += usd;
    } else if (ev.httpStatus >= 200 && ev.httpStatus < 300) {
      completedRequests += 1;
    } else {
      erroredRequests += 1;
      errorLoopWasteUsd += usd;
    }

    const repoKey = ev.repoSlug?.trim() || 'unattributed';
    const projectKey = ev.projectTag?.trim() || 'unattributed';
    const workflowKey = ev.workflowType?.trim() || 'interactive_ide';

    bumpDim(repoMap, repoKey, ev, tokens, usd);
    bumpDim(projectMap, projectKey, ev, tokens, usd);
    bumpDim(workflowMap, workflowKey, ev, tokens, usd);
  }

  const totalReqs = completedRequests + erroredRequests;
  const finalizeDim = (
    map: Map<string, DimAcc>,
    limit: number,
    labelMap?: Record<string, string>,
  ): AttributionDimensionRow[] =>
    Array.from(map.entries())
      .map(([key, acc]) => ({
        key,
        label: labelMap?.[key] ?? (key === 'unattributed' ? 'Unattributed' : key),
        requestCount: acc.requestCount,
        totalTokens: Math.round(acc.totalTokens),
        totalUsd: Number(acc.totalUsd.toFixed(6)),
        sharePct:
          totalUsd > 0
            ? Number(((acc.totalUsd / totalUsd) * 100).toFixed(1))
            : totalReqs > 0
              ? Number(((acc.requestCount / totalReqs) * 100).toFixed(1))
              : 0,
        activeUsersCount: acc.users.size,
        conversationCount: acc.conversations.size,
      }))
      .sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount)
      .slice(0, limit);

  return {
    attribution: {
      byRepo: finalizeDim(repoMap, 20),
      byProject: finalizeDim(projectMap, 20),
      byWorkflow: finalizeDim(workflowMap, 10, WORKFLOW_TYPE_LABELS),
    },
    aiCoeOutcomes: {
      completedRequests,
      erroredRequests,
      errorLoopWasteUsd: Number(errorLoopWasteUsd.toFixed(4)),
      costPerCompletedRequestUsd:
        completedRequests > 0 ? Number((totalUsd / completedRequests).toFixed(6)) : 0,
      successRatePct:
        totalReqs > 0 ? Number(((completedRequests / totalReqs) * 100).toFixed(1)) : 0,
    },
  };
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

interface ComputedBucketCost {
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

function computeBucketTokenCosts(
  bucket: UsageAnalyticsBucketRow,
  catalogById: Map<string, ModelCatalogEntry>,
): ComputedBucketCost {
  const resolvedServed = resolveModelAlias(bucket.servedModel);
  const pricingEntry = catalogById.get(resolvedServed);
  const bd = computeCostBreakdown({
    modelId: resolvedServed,
    inputTokens: bucket.inputTokens,
    cachedTokens: bucket.cachedInputTokens,
    outputTokens: bucket.outputTokens,
    thinkingTokens: bucket.thinkingTokens,
    pricingEntry,
  });

  // Preserve exact settled estimated_usd while attributing the 4 token components proportionally
  // when historical rates differed slightly from the live catalog.
  const recordedUsd = Math.max(0, bucket.estimatedUsd);
  let inputCostUsd = bd.inputCostUsd;
  let cachedInputCostUsd = bd.cachedInputCostUsd;
  let outputCostUsd = bd.outputCostUsd;
  let thinkingCostUsd = bd.thinkingCostUsd;
  let totalUsd = recordedUsd > 0 ? recordedUsd : bd.costUsd;

  if (recordedUsd > 0 && bd.costUsd > 0 && Math.abs(recordedUsd - bd.costUsd) > 0.000001) {
    const scale = recordedUsd / bd.costUsd;
    inputCostUsd = bd.inputCostUsd * scale;
    cachedInputCostUsd = bd.cachedInputCostUsd * scale;
    outputCostUsd = bd.outputCostUsd * scale;
    thinkingCostUsd = bd.thinkingCostUsd * scale;
  } else if (recordedUsd === 0 && bd.costUsd === 0) {
    totalUsd = 0;
  }

  const downgradeSavingsUsd =
    bucket.budgetAction === 'DOWNGRADE'
      ? microUsdToUsd(
          computeDowngradeSavingsMicroUsd({
            requestedModel: bucket.requestedModel,
            servedModel: bucket.servedModel,
            inputTokens: bucket.inputTokens,
            cachedTokens: bucket.cachedInputTokens,
            outputTokens: bucket.outputTokens,
            thinkingTokens: bucket.thinkingTokens,
            catalogById,
          }),
        )
      : 0;

  return {
    uncachedInputTokens: bd.billableInputTokens,
    cachedInputTokens: bd.cachedInputTokens,
    totalInputTokens: bd.billableInputTokens + bd.cachedInputTokens,
    outputTokens: bd.outputTokens,
    thinkingTokens: bd.thinkingTokens,
    totalTokens: bd.billableInputTokens + bd.cachedInputTokens + bd.outputTokens + bd.thinkingTokens,
    inputCostUsd,
    cachedInputCostUsd,
    outputCostUsd,
    thinkingCostUsd,
    totalUsd,
    cacheSavingsUsd: bd.cacheSavingsUsd,
    downgradeSavingsUsd,
  };
}

function addComputed(target: MutableBreakdown, src: ComputedBucketCost): void {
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

export function registerAnalyticsRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/analytics/usage', async (req, reply) => {
    const query = parseOrReply(UsageAnalyticsQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const {
      monthKey: billingMonth,
      monthStartIso,
      dayStartIso,
    } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const {
      sinceIso,
      untilIso,
      rangeEndInclusiveIso,
      dayKeys,
      previousSinceIso,
      previousKeys,
      spanDays,
    } = computeRangeStart(query.range, now, timeZone, query.month, query.from, query.to);
    const sevenDaysAgoIso = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 7),
    ).toISOString();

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

    const fetchSinceIso = [sinceIso, previousSinceIso, monthStartIso, sevenDaysAgoIso, utc7SinceIso].sort()[0];

    const needsUsersInTree =
      query.scopeType === 'team' ||
      query.scopeType === 'user' ||
      authUser?.role === 'developer' ||
      authUser?.role === 'team_manager';

    const [tree, catalog, allActiveOrgUsers] = await Promise.all([
      buildHierarchyTree(services, {
        includeUsers: needsUsersInTree,
        authUser,
      }),
      services.repo.listModels(),
      services.repo.listUsers({ status: 'active' }),
    ]);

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

    // Resolve effective scope with strict role-based isolation
    let scopeType: ScopeType;
    let scopeId: string;

    if (authUser?.role === 'developer') {
      if (
        (query.scopeType && query.scopeType !== 'user') ||
        (query.scopeId && query.scopeId !== authUser.userId)
      ) {
        return reply.code(403).send({
          error: 'Developers can only view their own token usage analytics',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      scopeType = 'user';
      scopeId = authUser.userId;
    } else if (authUser?.role === 'team_manager') {
      const requestedType = query.scopeType ?? 'team';
      const requestedId = query.scopeId ?? authUser.teamId;
      if (requestedType === 'org' || requestedType === 'bu') {
        return reply.code(403).send({
          error: 'Team managers can only view usage analytics for their own team and team members',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (requestedType === 'team' && requestedId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers cannot inspect another team usage analytics',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (requestedType === 'user') {
        const targetUser = userById.get(requestedId);
        if (!targetUser || targetUser.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only inspect users belonging to their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
      }
      scopeType = requestedType;
      scopeId = requestedId;
    } else if (authUser?.role === 'bu_admin') {
      const requestedType = query.scopeType ?? 'bu';
      const requestedId = query.scopeId ?? authUser.buId;
      if (requestedType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (requestedType === 'bu') {
        if (requestedId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only view usage analytics for their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (requestedType === 'team') {
        const targetTeam = teamById.get(requestedId);
        if (!targetTeam || targetTeam.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only inspect teams belonging to their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        scopeType = 'team';
        scopeId = requestedId;
      } else {
        const targetUser = userById.get(requestedId);
        if (!targetUser || targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only inspect users belonging to their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        scopeType = 'user';
        scopeId = requestedId;
      }
    } else {
      scopeType = query.scopeType ?? 'org';
      if (query.scopeId) {
        scopeId = query.scopeId;
      } else if (scopeType === 'org') {
        scopeId = primaryOrg?.orgId ?? 'org-enterprise';
      } else if (scopeType === 'bu') {
        scopeId = primaryOrg?.businessUnits[0]?.buId ?? '';
      } else if (scopeType === 'team') {
        scopeId = primaryOrg?.businessUnits[0]?.teams[0]?.teamId ?? '';
      } else {
        scopeId = primaryOrg?.businessUnits[0]?.teams[0]?.users[0]?.userId ?? '';
      }
    }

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
        return reply.code(404).send({ error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' });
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
        return reply.code(404).send({ error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' });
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
        return reply.code(404).send({ error: `User '${scopeId}' not found`, code: 'NOT_FOUND' });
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

    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
      modelId: query.modelId || undefined,
      clientSurface: query.clientSurface || undefined,
    };

    const rangeStartDate = dayKeys[0] ?? getDateKeyInTz(now, timeZone);
    const rangeEndDate = dayKeys[dayKeys.length - 1] ?? getDateKeyInTz(now, timeZone);
    const todayDate = getDateKeyInTz(now, timeZone);
    const [ty, tm, td] = todayDate.split('-').map(Number);
    const monthStartDate = `${billingMonth}-${String(billingCycleStartDay).padStart(2, '0')}`;

    const scopedActiveUsers = allActiveOrgUsers.filter((u) => {
      if (scopeType === 'user') return u.userId === scopeId;
      if (scopeType === 'team') return u.teamId === scopeId;
      if (scopeType === 'bu') return u.buId === scopeId;
      return true;
    });

    const billingExportTable = (
      opsSettings.bqBillingExportTable ||
      services.config.bqBillingExportTable ||
      ''
    ).trim();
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
      Boolean(billingExportTable) &&
      scopeType === 'org' &&
      !isFilteredNonGcpProvider &&
      !isHistoricalOutsideUtc7d;
    const canReuseUnifiedForRecon =
      timeZone === 'UTC' &&
      !query.modelId &&
      !query.clientSurface &&
      query.provider === 'all' &&
      (query.source === 'all' || query.source === 'custom_logs');

    const allowOrgWideLitellm =
      scopeType === 'org' &&
      (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager'));

    const useMonthlyRollup = spanDays > 45;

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
      attributionAndOutcomes,
    ] = await Promise.all([
      fetchUnifiedTelemetry({
        services,
        opsSettings,
        users: scopedActiveUsers,
        catalog,
        primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        source: query.source,
        windowKeys: dayKeys,
        fetchSinceIso,
        hourlySinceIso: sinceIso,
        filter: bucketFilter,
        providerFilter: query.provider,
        allowOrgWideLitellm,
        now,
      }),
      services.repo.listTopUpRequests({ status: 'pending' }),
      listMergedBudgetAlerts(services, { limit: 20, authUser }),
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
      services.repo
        .listBudgetPolicies()
        .then((all) => all.filter((p) => p.scopeType === 'user')),
      shouldQueryGcpBilling
        ? services.bqTelemetry
            .getBillingReconciliation(utc7StartDate, billingExportTable)
            .catch((err) => {
              billingQueryError =
                err instanceof Error ? err.message : 'BigQuery Cloud Billing reconciliation failed';
              return null;
            })
        : Promise.resolve(null),
      shouldQueryGcpBilling && !canReuseUnifiedForRecon
        ? (useBigQuery
            ? services.bqTelemetry
                .getUsageAnalyticsBuckets({ orgId: scopeId, sinceIso: utc7SinceIso }, 'UTC')
                .catch(() => [])
            : services.repo.getUsageAnalyticsBuckets({
                orgId: scopeId,
                sinceIso: utc7SinceIso,
              }))
        : Promise.resolve(null),
      useBigQuery &&
      useMonthlyRollup &&
      query.provider === 'all' &&
      (query.source === 'all' || query.source === 'custom_logs')
        ? services.bqTelemetry
            .getMonthlyUsageRollup({ ...bucketFilter, sinceIso, untilIso }, timeZone)
            .catch(() => null)
        : Promise.resolve(null),
      useBigQuery
        ? services.bqTelemetry
            .getAttributionAndOutcomes({
              ...bucketFilter,
              sinceIso,
              untilIso,
              provider: query.provider,
            })
            .catch(async () => {
              const fallbackEvents = await services.repo.listFinOpsEvents({
                buId: bucketFilter.buId,
                teamId: bucketFilter.teamId,
                userId: bucketFilter.userId,
                modelId: bucketFilter.modelId,
                fromIso: sinceIso,
                toIso: rangeEndInclusiveIso,
                limit: 10_000,
              });
              return computeAttributionAndOutcomesFromEvents({
                events: fallbackEvents.events,
                orgId: bucketFilter.orgId,
                clientSurface: bucketFilter.clientSurface,
                providerFilter: query.provider,
                catalogById,
              });
            })
        : services.repo
            .listFinOpsEvents({
              buId: bucketFilter.buId,
              teamId: bucketFilter.teamId,
              userId: bucketFilter.userId,
              modelId: bucketFilter.modelId,
              fromIso: sinceIso,
              toIso: rangeEndInclusiveIso,
              limit: 10_000,
            })
            .then((res) =>
              computeAttributionAndOutcomesFromEvents({
                events: res.events,
                orgId: bucketFilter.orgId,
                clientSurface: bucketFilter.clientSurface,
                providerFilter: query.provider,
                catalogById,
              }),
            ),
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

    // MTD & 7d rolling trackers (for Burn Forecast, Statistical P10/P50/P90 & Anomaly Detection)
    let mtdSpendUsd = 0;
    const mtdDailySpend = new Map<string, number>();
    const recentDaySpend = new Map<string, number>();

    const childScopeType: ScopeType | 'surface' =
      scopeType === 'org'
        ? 'bu'
        : scopeType === 'bu'
          ? 'team'
          : scopeType === 'team'
            ? 'user'
            : 'surface';

    for (const b of filteredBuckets) {
      const calc = computeBucketTokenCosts(b, catalogById);

      if (b.usageDate >= monthStartDate && b.usageDate <= todayDate) {
        mtdSpendUsd += calc.totalUsd;
        mtdDailySpend.set(b.usageDate, (mtdDailySpend.get(b.usageDate) ?? 0) + calc.totalUsd);
      }
      if (b.usageDate >= sevenDaysAgoIso.slice(0, 10)) {
        recentDaySpend.set(b.usageDate, (recentDaySpend.get(b.usageDate) ?? 0) + calc.totalUsd);
      }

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

      const dayEntry = dailyMap.get(b.usageDate);
      if (dayEntry) {
        addComputed(dayEntry, calc);
        dayEntry.requestCount += b.requestCount;
      }

      const mEntry = modelMap.get(resolvedModel) ?? { ...emptyBreakdown(), requestCount: 0 };
      addComputed(mEntry, calc);
      mEntry.requestCount += b.requestCount;
      modelMap.set(resolvedModel, mEntry);

      const surfKey = b.clientSurface || 'antigravity';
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

    const summaryFinal = finalizeBreakdown(summaryTotals);
    const activeUsersCount = activeUsers.size;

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
    const monthlySeries: Array<
      DailyUsagePoint & { month: string; activeUsersCount?: number }
    > = (() => {
      const monthOrder: string[] = [];
      const monthAcc = new Map<string, MutableBreakdown & { requestCount: number }>();
      for (const dk of dayKeys) {
        const mk = dk.slice(0, 7);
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
        const acc = monthAcc.get(mk)!;
        const f = finalizeBreakdown(acc);
        const bqRow = bqMonthByKey.get(mk);
        if (bqRow && f.totalUsd === 0 && acc.requestCount === 0) {
          return {
            month: mk,
            date: `${mk}-01`,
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
          };
        }
        return {
          month: mk,
          date: `${mk}-01`,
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

    const daysInMonthForRoi = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    const periodProrationFactor =
      query.month || query.range === 'last_month' || query.range === '30d'
        ? 1
        : query.range === 'mtd'
          ? Math.min(1, Math.max(1 / daysInMonthForRoi, dayKeys.length / daysInMonthForRoi))
          : Math.max(1 / 30, dayKeys.length / 30);
    const seatBenchmarkUsdPerUser = opsSettings.seatBenchmarkUsdPerUser ?? 30;

    // Provisioned active user counts & active ID sets per BU and Team for bounded (0-100%) adoption & PAYG-vs-seats ROI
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
        prov !== undefined && seatBenchmarkUsdPerUser > 0
          ? Number((prov * seatBenchmarkUsdPerUser * periodProrationFactor - f.totalUsd).toFixed(2))
          : prov !== undefined
            ? null
            : undefined;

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

    // Burn-Rate, Statistical P10/P50/P90 Forecast & 2x Daily Anomaly Spike Detection
    // Honors custom billingCycleStartDay (preserving 100% identical calendar behavior when == 1)
    const [cycleYear, cycleMonth] = billingMonth.split('-').map(Number);
    const cycleStartUtc = new Date(Date.UTC(cycleYear, cycleMonth - 1, billingCycleStartDay));
    const nextCycleStartUtc = new Date(Date.UTC(cycleYear, cycleMonth, billingCycleStartDay));
    const todayUtcForForecast = new Date(Date.UTC(ty, tm - 1, td));
    const daysInMonth = Math.max(
      1,
      Math.round((nextCycleStartUtc.getTime() - cycleStartUtc.getTime()) / 86_400_000),
    );
    const daysElapsed = Math.max(
      1,
      Math.min(
        daysInMonth,
        Math.floor((todayUtcForForecast.getTime() - cycleStartUtc.getTime()) / 86_400_000) + 1,
      ),
    );
    const remainingDays = Math.max(0, daysInMonth - daysElapsed);
    const elapsedDaysFrac = Math.max(
      0.5,
      (now.getTime() - Date.parse(monthStartIso)) / 86_400_000,
    );
    const avgDailyBurnUsd = mtdSpendUsd / elapsedDaysFrac;
    const projectedEomUsd = avgDailyBurnUsd * daysInMonth;
    const projectedEomPct =
      !scopeMonthlyUncapped && effectiveLimitUsd && effectiveLimitUsd > 0
        ? computeUtilizationPct(projectedEomUsd, effectiveLimitUsd, false)
        : null;

    const projectCrossingDate = (thresholdPct: number): string | null => {
      if (scopeMonthlyUncapped || !effectiveLimitUsd || effectiveLimitUsd <= 0 || avgDailyBurnUsd <= 0) {
        return null;
      }
      const targetUsd = (effectiveLimitUsd * thresholdPct) / 100;
      if (mtdSpendUsd >= targetUsd) return todayDate;
      const daysUntil = Math.ceil((targetUsd - mtdSpendUsd) / avgDailyBurnUsd);
      if (daysElapsed + daysUntil > daysInMonth) return null;
      const dt = new Date(todayUtcForForecast.getTime() + daysUntil * 86_400_000);
      return getUtcDateKey(dt);
    };

    // Build chronological MTD daily spend points (inclusive of $0 days) for statistical P10/P50/P90 forecast
    const mtdDailyPoints: Array<{ date: string; spendUsd: number }> = [];
    const mtdCursor = new Date(cycleStartUtc.getTime());
    while (mtdCursor.getTime() <= todayUtcForForecast.getTime()) {
      const dk = getUtcDateKey(mtdCursor);
      mtdDailyPoints.push({ date: dk, spendUsd: mtdDailySpend.get(dk) ?? 0 });
      mtdCursor.setUTCDate(mtdCursor.getUTCDate() + 1);
    }
    const statisticalForecast: StatisticalForecast = computeStatisticalForecast(
      mtdDailyPoints,
      remainingDays,
      scopeMonthlyUncapped ? null : effectiveLimitUsd,
    );

    const todaySpendUsd = recentDaySpend.get(todayDate) ?? 0;
    let prevDaysSum = 0;
    let prevDaysActive = 0;
    for (let d = 1; d <= 7; d += 1) {
      const k = getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td - d)));
      const v = recentDaySpend.get(k) ?? 0;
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
      avgDailyBurnUsd: Number(avgDailyBurnUsd.toFixed(4)),
      projectedEomUsd: Number(projectedEomUsd.toFixed(2)),
      projectedEomPct,
      projectedDowngradeDate: projectCrossingDate(downgradePctThreshold),
      projectedHardStopDate: projectCrossingDate(hardStopPctThreshold),
      todaySpendUsd: Number(todaySpendUsd.toFixed(4)),
      rolling7dAvgUsd: Number(rolling7dAvgUsd.toFixed(4)),
      anomalyRatio,
      anomalyDetected,
      p10EomUsd: statisticalForecast.p10EomUsd,
      p50EomUsd: statisticalForecast.p50EomUsd,
      p90EomUsd: statisticalForecast.p90EomUsd,
      exhaustionProbabilityPct: statisticalForecast.exhaustionProbabilityPct,
      weekdayAvgUsd: statisticalForecast.weekdayAvgUsd,
      weekendAvgUsd: statisticalForecast.weekendAvgUsd,
      statisticalForecast,
    };

    // Consolidated Management ROI, Adoption Funnel, Guardrails, Previous Period & Reconciliation
    // Intersect observed BigQuery/SQL users with currently active provisioned accounts so historical
    // offboarded/test users never push adoption > 100% or corrupt idle-seat counts.
    const scopedActiveUserIds = new Set(scopedActiveUsers.map((u) => u.userId));
    const provisionedUsersCount = scopedActiveUsers.length;
    const activeProvisionedUsersCount = countProvisionedActive(activeUsers, scopedActiveUserIds);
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

    // Guardrail counts across active users in selected scope using full hierarchical
    // computeEffectiveUserStatus (user daily + user monthly + team + BU + org, consistent with People facets)
    const userPolicyById = new Map(userPolicies.map((p) => [p.scopeId, p]));
    let activeUsersBlockedCount = 0;
    let activeUsersDowngradedCount = 0;
    let activeUsersAlertCount = 0;
    for (const u of scopedActiveUsers) {
      const pol = userPolicyById.get(u.userId) ?? makeFallbackPolicy('user', u.userId);
      const sqlAgg = sqlRollup.monthlyByUser.get(u.userId);
      const bqAgg = bqRollup.monthlyByUser.get(u.userId);
      const spendMicroUsd = Math.max(sqlAgg?.spendMicroUsd ?? 0, bqAgg?.spendMicroUsd ?? 0);
      const dailyMicroUsd = Math.max(
        sqlRollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup.dailyByUser.get(u.userId) ?? 0,
      );
      const userMetrics = buildMetrics({
        policy: pol,
        agg:
          sqlAgg || bqAgg
            ? {
                spendMicroUsd,
                requestCount: Math.max(sqlAgg?.requestCount ?? 0, bqAgg?.requestCount ?? 0),
                downgradedCount: Math.max(sqlAgg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0),
                blockedCount: Math.max(sqlAgg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0),
              }
            : undefined,
        dailyMicroUsd,
        inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('user_monthly', u.userId, now),
        now,
      });
      const { effectiveStatus } = computeEffectiveUserStatus({
        userMetrics,
        teamMetrics: teamById.get(u.teamId),
        buMetrics: buById.get(u.buId),
        orgMetrics: orgById.get(u.orgId),
      });
      if (effectiveStatus === 'blocked') {
        activeUsersBlockedCount += 1;
        userGuardrailedIds.add(u.userId);
      } else if (effectiveStatus === 'downgraded') {
        activeUsersDowngradedCount += 1;
        userGuardrailedIds.add(u.userId);
      } else if (effectiveStatus === 'alert') {
        activeUsersAlertCount += 1;
      }
    }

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
        const sp = userWindowSpend.get(u.userId) ?? 0;
        if (def.maxUsd === 0) {
          if (sp === 0) count += 1;
        } else if (def.maxUsd === null) {
          if (sp >= def.minUsd) count += 1;
        } else if (sp >= def.minUsd && sp < def.maxUsd) {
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
    const equivalentSeatCostUsd =
      seatBenchmarkUsdPerUser > 0 && provisionedUsersCount > 0
        ? Number((provisionedUsersCount * seatBenchmarkUsdPerUser * periodProrationFactor).toFixed(2))
        : null;
    const paygVsSeatsSavingsUsd =
      equivalentSeatCostUsd !== null
        ? Number((equivalentSeatCostUsd - summaryFinal.totalUsd).toFixed(2))
        : null;
    const paygVsSeatsSavingsPct =
      equivalentSeatCostUsd !== null && equivalentSeatCostUsd > 0 && paygVsSeatsSavingsUsd !== null
        ? Number(((paygVsSeatsSavingsUsd / equivalentSeatCostUsd) * 100).toFixed(1))
        : null;
    const idleSeatWasteAvoidedUsd =
      seatBenchmarkUsdPerUser > 0
        ? Number(
            (idleProvisionedUsersCount * seatBenchmarkUsdPerUser * periodProrationFactor).toFixed(2),
          )
        : null;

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
    const scopedUserIdSet = new Set(scopedActiveUsers.map((u) => u.userId));
    const scopedTeamIdSet = new Set(
      scopeType === 'team'
        ? [scopeId]
        : scopeType === 'bu'
          ? (buById.get(scopeId)?.teams.map((t) => t.teamId) ?? [])
          : scopeType === 'user'
            ? [userById.get(scopeId)?.teamId ?? '']
            : Array.from(teamById.keys()),
    );
    const scopedBuIdSet = new Set(
      scopeType === 'bu'
        ? [scopeId]
        : scopeType === 'team'
          ? [teamById.get(scopeId)?.buId ?? '']
          : scopeType === 'user'
            ? [userById.get(scopeId)?.buId ?? '']
            : Array.from(buById.keys()),
    );

    const canDecideTopUp = (t: TopUpRequest): boolean => {
      if (t.status !== 'pending') return false;
      if (!authUser) return true;
      if (authUser.userId === t.requesterUserId) return false;
      if (authUser.role === 'org_admin') return true;
      if (authUser.role === 'bu_admin') {
        if (t.scopeType === 'bu') return false;
        if (t.scopeType === 'user' && t.scopeId === authUser.userId) return false;
        if (t.scopeType === 'team') return teamById.get(t.scopeId)?.buId === authUser.buId;
        return allActiveOrgUsers.find((u) => u.userId === t.scopeId)?.buId === authUser.buId;
      }
      if (authUser.role === 'team_manager') {
        if (t.scopeType === 'bu' || t.scopeType === 'team') return false;
        if (t.scopeType === 'user' && t.scopeId === authUser.userId) return false;
        return allActiveOrgUsers.find((u) => u.userId === t.scopeId)?.teamId === authUser.teamId;
      }
      return false;
    };

    const scopedPendingTopups: TopUpRequest[] = allPendingTopups
      .filter((t) => {
        if (scopeType === 'org') return true;
        if (t.scopeType === 'bu') return scopedBuIdSet.has(t.scopeId) && scopeType === 'bu';
        if (t.scopeType === 'team') return scopedTeamIdSet.has(t.scopeId);
        return scopedUserIdSet.has(t.scopeId);
      })
      .map((t) => ({ ...t, canDecide: canDecideTopUp(t) }));

    const scopedRecentAlerts = alertsRes.alerts.filter((a) => {
      if (scopeType === 'org') return true;
      if (a.scopeType === 'org_monthly') return false;
      if (a.scopeType === 'bu_monthly') return scopeType === 'bu' && scopedBuIdSet.has(a.scopeId);
      if (a.scopeType === 'team_monthly') return scopedTeamIdSet.has(a.scopeId);
      return scopedUserIdSet.has(a.scopeId);
    });

    // Org-wide Cloud Billing reconciliation (exact UTC 7-day window, unfiltered org-wide GCP-reconciled models only,
    // excluding gateway_estimated_only external models so they never trigger false RATE_DRIFT_REVIEW)
    type ExtendedReconciliation = NonNullable<TokenUsageAnalyticsResponse['reconciliation']> & {
      note?: string | null;
      excludedExternalUsd?: number;
    };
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
          const calc = computeBucketTokenCosts(b, catalogById);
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

    const prevActiveProvisionedUsersCount = countProvisionedActive(
      prevActiveUsers,
      scopedActiveUserIds,
    );

    const response: TokenUsageAnalyticsResponse & {
      from: string;
      to: string;
      granularity: 'day' | 'month';
      monthlySeries: Array<DailyUsagePoint & { month: string; activeUsersCount?: number }>;
      attribution: UsageAttributionSummary;
      aiCoeOutcomes: AiCoeOutcomesSummary;
      forecast: SpendForecast & { statisticalForecast: StatisticalForecast };
      scope: TokenUsageAnalyticsResponse['scope'] & { uncapped: boolean };
      summary: TokenUsageAnalyticsResponse['summary'] & { uncapped: boolean };
      reconciliation?: ExtendedReconciliation;
    } = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      source: useBigQuery ? 'bigquery' : 'sql',
      billingModel: unified.billingModel,
      activeSource: unified.activeSource,
      sourceHealth: unified.sourceHealth,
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
        adoptionRatePct,
        medianSpendPerActiveUserUsd,
        avgSpendPerActiveUserUsd: Number(avgSpendPerActiveUserUsd.toFixed(2)),
        funnel: adoptionFunnel,
        spendDistribution,
      },
      guardrails: {
        blockedCount: activeUsersBlockedCount,
        downgradedCount: activeUsersDowngradedCount,
        nearCapCount: activeUsersAlertCount,
        pendingTopupsCount: scopedPendingTopups.length,
      },
      previousPeriod: {
        spendUsd: Number(prevSpendUsd.toFixed(2)),
        requestCount: prevRequestCount,
        cacheSavingsUsd: Number(prevCacheSavingsUsd.toFixed(2)),
        activeUsers: prevActiveProvisionedUsersCount,
        dailySeries: previousDailySeries,
      },
      previousDailySeries,
      pendingTopups: scopedPendingTopups.slice(0, 10),
      recentAlerts: scopedRecentAlerts.slice(0, 10),
      ...(reconciliation ? { reconciliation } : {}),
      forecast,
      dailySeries,
      monthlySeries,
      attribution: attributionAndOutcomes.attribution,
      aiCoeOutcomes: attributionAndOutcomes.aiCoeOutcomes,
      byModel,
      childScopeType,
      byChildScope: pagedChildRows,
      childPagination: {
        page: safeChildPage,
        pageSize: query.childPageSize,
        total: childTotal,
        totalPages: childTotalPages,
      },
      hourlySeries,
      bySurface,
      litellmNative,
      velocity: unified.velocity,
      activityHeatmap: unified.activityHeatmap,
      engagement: unified.engagement,
      dailyLedger: unified.dailyLedger,
      authMethodBreakdown: unified.authMethodBreakdown,
    };

    return response;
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
    const { sinceIso, dayKeys } = computeRangeStart(
      query.range,
      now,
      timeZone,
      query.month,
      query.from,
      query.to,
    );
    const rangeStartDate = dayKeys[0] ?? getDateKeyInTz(now, timeZone);
    const rangeEndDate = dayKeys[dayKeys.length - 1] ?? getDateKeyInTz(now, timeZone);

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
      hourlySinceIso: sinceIso,
      filter: bucketFilter,
      providerFilter: query.provider,
      allowOrgWideLitellm:
        scopeType === 'org' &&
        (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager')),
      now,
    });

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
      const calc = computeBucketTokenCosts(b, catalogById);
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
    const todayKeyCsv = getDateKeyInTz(now, timeZone);
    const [cy, cm] = todayKeyCsv.split('-').map(Number);
    const daysInMonthCsv = new Date(Date.UTC(cy, cm, 0)).getUTCDate();
    const prorationCsv =
      query.month || query.range === 'last_month' || query.range === '30d'
        ? 1
        : query.range === 'mtd'
          ? Math.min(1, Math.max(1 / daysInMonthCsv, dayKeys.length / daysInMonthCsv))
          : Math.min(1, Math.max(1 / 30, dayKeys.length / 30));
    const seatBenchCsv = opsSettings.seatBenchmarkUsdPerUser ?? 30;

    const header = [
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

    const csvLines: string[] = [header];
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
      const paygVsSeats =
        provisionedCount !== undefined && seatBenchCsv > 0
          ? (provisionedCount * seatBenchCsv * prorationCsv - f.totalUsd).toFixed(2)
          : '';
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

  async function computeTopSpenders(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{
    rows: ExtendedTopSpenderRow[];
    response: Omit<TopSpendersResponse, 'items'> & { items: ExtendedTopSpenderRow[] };
    rangeStartDate: string;
    rangeEndDate: string;
  } | null> {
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
    const { sinceIso, dayKeys } = computeRangeStart(
      query.range,
      now,
      timeZone,
      query.month,
      query.from,
      query.to,
    );
    const rangeStartDate = dayKeys[0] ?? getDateKeyInTz(now, timeZone);
    const rangeEndDate = dayKeys[dayKeys.length - 1] ?? getDateKeyInTz(now, timeZone);
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;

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

    // Enforce strict RBAC scoping for team_manager and bu_admin
    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
    let clamped = false;

    if (authUser?.role === 'team_manager') {
      if (!query.scopeType || query.scopeType === 'org' || query.scopeType === 'bu') {
        scopeType = 'team';
        scopeId = authUser.teamId;
        clamped = true;
      } else if (scopeType === 'team' && scopeId !== authUser.teamId) {
        reply.code(403).send({
          error: 'Team managers can only view top spenders for their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
        return null;
      } else if (scopeType === 'user') {
        const target = userById.get(scopeId);
        if (!target || target.teamId !== authUser.teamId) {
          reply.code(403).send({
            error: 'Team managers can only inspect users within their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
          return null;
        }
      }
    } else if (authUser?.role === 'bu_admin') {
      if (!query.scopeType || query.scopeType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
        clamped = true;
      } else if (scopeType === 'bu' && scopeId !== authUser.buId) {
        reply.code(403).send({
          error: 'BU admins can only view top spenders for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
        return null;
      } else if (scopeType === 'team') {
        const tm = teamById.get(scopeId);
        if (!tm || tm.buId !== authUser.buId) {
          reply.code(403).send({
            error: 'BU admins can only inspect teams within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
          return null;
        }
      } else if (scopeType === 'user') {
        const target = userById.get(scopeId);
        if (!target || target.buId !== authUser.buId) {
          reply.code(403).send({
            error: 'BU admins can only inspect users within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
          return null;
        }
      }
    } else if (!query.scopeId) {
      if (scopeType === 'org') scopeId = primaryOrg?.orgId ?? 'org-enterprise';
      else if (scopeType === 'bu') scopeId = bus[0]?.buId ?? '';
      else if (scopeType === 'team') scopeId = teams[0]?.teamId ?? '';
      else scopeId = allUsers[0]?.userId ?? '';
    }

    let scopeName = scopeId;
    if (scopeType === 'org') {
      scopeName = orgById.get(scopeId)?.name ?? primaryOrg?.name ?? scopeId;
    } else if (scopeType === 'bu') {
      const b = buById.get(scopeId);
      if (!b) {
        reply.code(404).send({ error: `Business unit '${scopeId}' not found`, code: 'NOT_FOUND' });
        return null;
      }
      scopeName = b.name;
    } else if (scopeType === 'team') {
      const t = teamById.get(scopeId);
      if (!t) {
        reply.code(404).send({ error: `Team '${scopeId}' not found`, code: 'NOT_FOUND' });
        return null;
      }
      scopeName = t.name;
    } else {
      const u = userById.get(scopeId);
      if (!u) {
        reply.code(404).send({ error: `User '${scopeId}' not found`, code: 'NOT_FOUND' });
        return null;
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

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedActiveUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: dayKeys,
      fetchSinceIso: sinceIso,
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
      const calc = computeBucketTokenCosts(b, catalogById);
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
      ...scopedActiveUsers.map((u) => u.userId),
      ...aggByUser.keys(),
    ]);

    const searchLower = query.search?.trim().toLowerCase() ?? '';
    const isDefaultMtdAll =
      query.range === 'mtd' && !query.month && query.source === 'all';

    const unsortedRows: ExtendedTopSpenderRow[] = [];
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

    const totalSpendUsd = Number(
      rankedRows.reduce((sum, r) => sum + r.spendUsd, 0).toFixed(4),
    );
    const totalRequests = rankedRows.reduce((sum, r) => sum + r.requestCount, 0);
    const totalTokens = rankedRows.reduce((sum, r) => sum + r.totalTokens, 0);
    const activeUsersCount = rankedRows.filter((r) => r.requestCount > 0 || r.spendUsd > 0).length;

    return {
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
        },
      },
    };
  }

  app.get('/api/v1/analytics/top-spenders', async (req, reply) => {
    const built = await computeTopSpenders(req, reply);
    if (!built) return;
    return built.response;
  });

  app.get('/api/v1/analytics/top-spenders/export.csv', async (req, reply) => {
    const built = await computeTopSpenders(req, reply);
    if (!built) return;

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
