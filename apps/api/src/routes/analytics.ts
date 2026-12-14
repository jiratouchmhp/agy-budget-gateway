import type { FastifyInstance } from 'fastify';
import {
  UsageAnalyticsQuerySchema,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeUtilizationPct,
  getDefaultModelPricing,
  isFirstPartyModel,
  microUsdToUsd,
  resolveModelAlias,
  type DailyUsagePoint,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelUsageRow,
  type ScopeType,
  type ScopeUsageRow,
  type SpendForecast,
  type SurfaceUsageRow,
  type TokenCostBreakdown,
  type TokenUsageAnalyticsResponse,
  type UsageTimeRange,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  getBillingMonthInTz,
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthStartIsoInTz,
  getUtcDateKey,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { fetchUnifiedTelemetry } from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  getAuthenticatedUser,
  parseOrReply,
  type AppServices,
} from './context.js';

function inferProvider(modelId: string, catalogById: Map<string, ModelCatalogEntry>): ModelProvider {
  const resolved = resolveModelAlias(modelId);
  const fromCatalog = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (fromCatalog) return fromCatalog.provider;
  const lower = resolved.toLowerCase();
  if (lower.includes('claude')) return 'anthropic';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

function computeRangeStart(
  range: UsageTimeRange,
  now: Date,
  timeZone: string,
  explicitMonth?: string,
): { sinceIso: string; dayKeys: string[] } {
  const todayKey = getDateKeyInTz(now, timeZone);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
  let startUtc: Date;
  let endUtc: Date = todayUtc;

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth)) {
    const [ey, em] = explicitMonth.split('-').map(Number);
    startUtc = new Date(Date.UTC(ey, em - 1, 1));
    const lastOfMonth = new Date(Date.UTC(ey, em, 0));
    endUtc = lastOfMonth.getTime() < todayUtc.getTime() ? lastOfMonth : todayUtc;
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
  } else {
    startUtc = new Date(Date.UTC(ty, tm - 1, 1));
  }

  const dayKeys: string[] = [];
  const cursor = new Date(startUtc.getTime());
  while (cursor.getTime() <= endUtc.getTime()) {
    dayKeys.push(getUtcDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return {
    sinceIso: getLocalMidnightIsoInTz(dayKeys[0] ?? todayKey, timeZone),
    dayKeys,
  };
}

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
    const billingMonth = getBillingMonthInTz(now, timeZone);
    const monthStartIso = getMonthStartIsoInTz(now, timeZone);
    const { sinceIso, dayKeys } = computeRangeStart(query.range, now, timeZone, query.month);
    const sevenDaysAgoIso = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 7),
    ).toISOString();

    const fetchSinceIso = [sinceIso, monthStartIso, sevenDaysAgoIso].sort()[0];

    const needsUsersInTree =
      query.scopeType === 'team' ||
      query.scopeType === 'user' ||
      authUser?.role === 'developer' ||
      authUser?.role === 'team_manager';

    const [tree, catalog] = await Promise.all([
      buildHierarchyTree(services, {
        includeUsers: needsUsersInTree,
        authUser,
      }),
      services.repo.listModels(),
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
    const monthStartDate = `${billingMonth}-01`;

    const directConfigured = Boolean(
      (
        opsSettings.bqAgyVertexDirectTable ||
        services.config.bqAgyVertexDirectTable ||
        opsSettings.bqAgyVertexAuditTable ||
        services.config.bqAgyVertexAuditTable ||
        ''
      ).trim(),
    );
    const usersForDirect = directConfigured
      ? await services.repo.listUsers({
          buId: bucketFilter.buId,
          teamId: bucketFilter.teamId,
        })
      : [];

    const allowOrgWideLitellm =
      scopeType === 'org' &&
      (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager'));

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: usersForDirect,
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
    });

    const filteredBuckets = unified.activeBuckets;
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

    // Aggregate selected range + MTD forecast + 7d anomaly rolling window in one pass
    const summaryTotals = emptyBreakdown();
    let requestCount = 0;
    let allowCount = 0;
    let downgradedCount = 0;
    let blockedCount = 0;
    let frontierSpendUsd = 0;
    const activeUsers = new Set<string>();

    const dailyMap = new Map<string, MutableBreakdown & { requestCount: number }>();
    for (const dk of dayKeys) {
      dailyMap.set(dk, { ...emptyBreakdown(), requestCount: 0 });
    }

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

    // MTD & 7d rolling trackers (for Burn Forecast & Anomaly Detection)
    let mtdSpendUsd = 0;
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

      if (b.usageDate >= monthStartDate) {
        mtdSpendUsd += calc.totalUsd;
      }
      if (b.usageDate >= sevenDaysAgoIso.slice(0, 10)) {
        recentDaySpend.set(b.usageDate, (recentDaySpend.get(b.usageDate) ?? 0) + calc.totalUsd);
      }

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) {
        continue;
      }

      addComputed(summaryTotals, calc);
      requestCount += b.requestCount;
      if (b.budgetAction === 'BLOCK') blockedCount += b.requestCount;
      else if (b.budgetAction === 'DOWNGRADE') downgradedCount += b.requestCount;
      else allowCount += b.requestCount;
      if (b.userId) activeUsers.add(b.userId);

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

    // Build complete Child-Scope Chargeback / Showback Leaderboard (including $0 scopes for full org coverage)
    const byChildScope: ScopeUsageRow[] = [];
    const pushChildRow = (
      id: string,
      name: string,
      opts: {
        subtitle?: string | null;
        costCenter?: string | null;
        effectiveLimitUsd: number | null;
        utilizationPct: number | null;
        tpmLimit?: number | null;
        rpmLimit?: number | null;
        maxParallelRequests?: number | null;
      },
    ) => {
      const m = childMap.get(id);
      const f = finalizeBreakdown(m ?? emptyBreakdown());
      const reqs = m?.requestCount ?? 0;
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
        utilizationPct: opts.utilizationPct,
        avgCostPerRequestUsd: reqs > 0 ? Number((f.totalUsd / reqs).toFixed(6)) : 0,
        tpmLimit: opts.tpmLimit ?? null,
        rpmLimit: opts.rpmLimit ?? null,
        maxParallelRequests: opts.maxParallelRequests ?? null,
        ...f,
      });
    };

    if (childScopeType === 'bu') {
      const org = orgById.get(scopeId) ?? primaryOrg;
      for (const bu of org?.businessUnits ?? []) {
        pushChildRow(bu.buId, bu.name, {
          subtitle: `${bu.teamCount} team${bu.teamCount === 1 ? '' : 's'} · ${bu.userCount} users`,
          costCenter: bu.costCenter,
          effectiveLimitUsd: bu.effectiveLimitUsd,
          utilizationPct: bu.utilizationPct,
        });
      }
    } else if (childScopeType === 'team') {
      const bu = buById.get(scopeId);
      for (const team of bu?.teams ?? []) {
        pushChildRow(team.teamId, team.name, {
          subtitle: `${team.userCount} member${team.userCount === 1 ? '' : 's'} · ${team.managerEmail}`,
          costCenter: bu?.costCenter ?? null,
          effectiveLimitUsd: team.effectiveLimitUsd,
          utilizationPct: team.utilizationPct,
          tpmLimit: team.policy.tpmLimit ?? null,
          rpmLimit: team.policy.rpmLimit ?? null,
          maxParallelRequests: team.policy.maxParallelRequests ?? null,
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

    // Burn-Rate & End-of-Month Forecast + 2x Daily Anomaly Spike Detection
    const [ty, tm, td] = todayDate.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    const daysElapsed = Math.max(1, td);
    const elapsedDaysFrac = Math.max(
      0.5,
      (now.getTime() - Date.parse(monthStartIso)) / 86_400_000,
    );
    const avgDailyBurnUsd = mtdSpendUsd / elapsedDaysFrac;
    const projectedEomUsd = avgDailyBurnUsd * daysInMonth;
    const projectedEomPct =
      effectiveLimitUsd && effectiveLimitUsd > 0
        ? computeUtilizationPct(projectedEomUsd, effectiveLimitUsd)
        : null;

    const projectCrossingDate = (thresholdPct: number): string | null => {
      if (!effectiveLimitUsd || effectiveLimitUsd <= 0 || avgDailyBurnUsd <= 0) return null;
      const targetUsd = (effectiveLimitUsd * thresholdPct) / 100;
      if (mtdSpendUsd >= targetUsd) return todayDate;
      const daysUntil = Math.ceil((targetUsd - mtdSpendUsd) / avgDailyBurnUsd);
      const crossDay = td + daysUntil;
      if (crossDay > daysInMonth) return null;
      const dt = new Date(Date.UTC(ty, tm - 1, crossDay));
      return getUtcDateKey(dt);
    };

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

    const forecast: SpendForecast = {
      billingMonth,
      daysElapsed,
      daysInMonth,
      mtdSpendUsd: Number(mtdSpendUsd.toFixed(4)),
      effectiveBudgetUsd: effectiveLimitUsd,
      avgDailyBurnUsd: Number(avgDailyBurnUsd.toFixed(4)),
      projectedEomUsd: Number(projectedEomUsd.toFixed(2)),
      projectedEomPct,
      projectedDowngradeDate: projectCrossingDate(downgradePctThreshold),
      projectedHardStopDate: projectCrossingDate(hardStopPctThreshold),
      todaySpendUsd: Number(todaySpendUsd.toFixed(4)),
      rolling7dAvgUsd: Number(rolling7dAvgUsd.toFixed(4)),
      anomalyRatio,
      anomalyDetected,
    };

    const response: TokenUsageAnalyticsResponse = {
      generatedAt: now.toISOString(),
      source: useBigQuery ? 'bigquery' : 'sql',
      billingModel: unified.billingModel,
      activeSource: unified.activeSource,
      sourceHealth: unified.sourceHealth,
      customVsLitellmDriftPct: unified.customVsLitellmDriftPct,
      range: query.range,
      sinceIso,
      scope: {
        scopeType,
        scopeId,
        scopeName,
        costCenter,
        effectiveLimitUsd,
        utilizationPct,
        tpmLimit,
        rpmLimit,
        maxParallelRequests,
      },
      filters: {
        provider: query.provider,
        modelId: query.modelId || null,
        clientSurface: query.clientSurface || null,
        telemetrySource: query.source,
      },
      summary: {
        ...summaryFinal,
        requestCount,
        allowCount,
        downgradedCount,
        blockedCount,
        activeUsersCount,
        avgCostPerRequestUsd:
          requestCount > 0 ? Number((summaryFinal.totalUsd / requestCount).toFixed(6)) : 0,
        avgTokensPerRequest:
          requestCount > 0 ? Math.round(summaryFinal.totalTokens / requestCount) : 0,
        avgCostPerActiveUserUsd:
          activeUsersCount > 0 ? Number((summaryFinal.totalUsd / activeUsersCount).toFixed(4)) : 0,
        frontierSharePct:
          summaryFinal.totalUsd > 0
            ? Number(((frontierSpendUsd / summaryFinal.totalUsd) * 100).toFixed(1))
            : 0,
      },
      forecast,
      dailySeries,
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
    const { sinceIso, dayKeys } = computeRangeStart(query.range, now, timeZone, query.month);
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
      MutableBreakdown & { requestCount: number; downgradedCount: number; blockedCount: number; label?: string }
    >();

    for (const b of unified.activeBuckets) {
      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;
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
        label: childScopeType === 'user' ? b.userEmail : undefined,
      };
      addComputed(cEntry, calc);
      cEntry.requestCount += b.requestCount;
      if (b.budgetAction === 'DOWNGRADE') cEntry.downgradedCount += b.requestCount;
      if (b.budgetAction === 'BLOCK') cEntry.blockedCount += b.requestCount;
      childMap.set(childKey, cEntry);
    }

    const header = [
      'scope_type',
      'scope_id',
      'scope_name',
      'cost_center',
      'period_start',
      'period_end',
      'timezone',
      'telemetry_source',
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
      'cache_savings_usd',
      'downgrade_savings_usd',
      'downgraded_count',
      'blocked_count',
    ].join(',');

    const csvLines: string[] = [header];
    const emitRow = (id: string, name: string, costCenter: string | null) => {
      const m = childMap.get(id);
      const f = finalizeBreakdown(m ?? emptyBreakdown());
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
          f.cacheSavingsUsd.toFixed(6),
          f.downgradeSavingsUsd.toFixed(6),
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
        emitRow(bu.buId, bu.name, bu.costCenter);
      }
    } else if (childScopeType === 'team') {
      const bu = buById.get(scopeId);
      for (const team of bu?.teams ?? []) {
        emittedIds.add(team.teamId);
        emitRow(team.teamId, team.name, bu?.costCenter ?? null);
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
    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
    return reply.send(csvLines.join('\n') + '\n');
  });
}
