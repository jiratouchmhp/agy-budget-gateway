import type { FastifyInstance } from 'fastify';
import {
  FORECAST_HISTORY_DAYS,
  OverviewQuerySchema,
  addDaysToDateKey,
  computeUsageCost,
  computeUtilizationPct,
  forecastMonthEnd,
  getBillingMonthBounds,
  getDefaultModelPricing,
  isFirstPartyModel,
  microUsdToUsd,
  resolveModelAlias,
  resolvePersonBudgetStatus,
  type AdoptionFunnelStage,
  type BillingReconciliationRow,
  type DailySpendPoint,
  type ModelCatalogEntry,
  type ModelProvider,
  type ModelSpendBreakdown,
  type OverviewStats,
  type PreviousPeriodDailyPoint,
  type RankedScopeSummary,
  type ReconciliationStatus,
  type SpendDistributionBucket,
  type SurfaceUsageRow,
  type TokenCostBreakdown,
  type TopUpRequest,
  type User,
} from '@agy/shared';
import {
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { fetchUnifiedTelemetry, resolveUsageWindow } from '../services/telemetryAggregator.js';
import {
  buildHierarchyTree,
  buildMetrics,
  computeEffectiveUserStatus,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  type AppServices,
} from './context.js';
import { listMergedBudgetAlerts } from './logs.js';
import { isInternalPreFlightProbe } from './analytics.js';

function inferModelProvider(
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

function isGcpBillingReconciledModel(
  modelId: string,
  catalogById: Map<string, ModelCatalogEntry>,
): boolean {
  const resolved = resolveModelAlias(modelId);
  const entry = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
  if (entry?.billingReconciliation) {
    return entry.billingReconciliation === 'gcp_billing_export';
  }
  if (entry?.deploymentBackend) {
    return (
      entry.deploymentBackend === 'vertex_model_garden_maas' ||
      entry.deploymentBackend === 'vertex_dedicated_endpoint'
    );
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

async function filterPendingTopUpsForCaller(params: {
  services: AppServices;
  authUser: User | undefined;
  requests: TopUpRequest[];
  scopedUsers: User[];
  scopeFilter: { orgId?: string; buId?: string; teamId?: string };
}): Promise<TopUpRequest[]> {
  const { services, authUser, requests, scopedUsers, scopeFilter } = params;
  if (!authUser || requests.length === 0) {
    return requests;
  }
  if (authUser.role === 'developer') {
    return requests.filter((t) => t.requesterUserId === authUser.userId);
  }
  if (authUser.role !== 'team_manager' && authUser.role !== 'bu_admin') {
    return requests;
  }

  const usersForScope =
    authUser.role === 'team_manager' && scopeFilter.teamId === authUser.teamId
      ? scopedUsers
      : authUser.role === 'bu_admin' && scopeFilter.buId === authUser.buId && !scopeFilter.teamId
        ? scopedUsers
        : await services.repo.listUsers(
            authUser.role === 'team_manager'
              ? { teamId: authUser.teamId }
              : { buId: authUser.buId },
          );
  const userById = new Map(usersForScope.map((u) => [u.userId, u]));

  if (authUser.role === 'team_manager') {
    return requests.filter((t) => {
      if (t.scopeType === 'bu') return false;
      if (t.scopeType === 'team') return t.scopeId === authUser.teamId;
      if (t.scopeType === 'user') return userById.get(t.scopeId)?.teamId === authUser.teamId;
      return false;
    });
  }

  const needsTeams = requests.some((t) => t.scopeType === 'team');
  const teamBuById = needsTeams
    ? new Map((await services.repo.listTeams()).map((tm) => [tm.teamId, tm.buId]))
    : new Map<string, string>();

  return requests.filter((t) => {
    if (t.scopeType === 'bu') return t.scopeId === authUser.buId;
    if (t.scopeType === 'team') return teamBuById.get(t.scopeId) === authUser.buId;
    if (t.scopeType === 'user') return userById.get(t.scopeId)?.buId === authUser.buId;
    return false;
  });
}

export function registerOverviewRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/overview', async (req, reply) => {
    const query = parseOrReply(OverviewQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const billingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const { startDate: monthStartDate, nextStartDate: nextMonthStartDate } = getBillingMonthBounds(
      billingMonth,
      billingCycleStartDay,
    );
    const {
      todayKey,
      dayKeys: currentKeys,
      previousKeys,
      sinceIso: currentStartIso,
      previousSinceIso: previousStartIso,
    } = resolveUsageWindow(query, now, timeZone, billingCycleStartDay);
    const utcTodayKey = getDateKeyInTz(now, 'UTC');
    const utcYesterdayKey = addDaysToDateKey(utcTodayKey, -1);
    const utc7DayKeys: string[] = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      utc7DayKeys.push(addDaysToDateKey(utcTodayKey, -offset));
    }
    const utc7StartDate = utc7DayKeys[0];
    const utc7SinceIso = `${utc7StartDate}T00:00:00.000Z`;

    let effectiveScopeType = query.scopeType ?? 'org';
    let effectiveScopeId = query.scopeId;
    let clampedByRole = false;

    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Insufficient role for organization overview',
        code: 'FORBIDDEN_ROLE',
      });
    } else if (authUser?.role === 'team_manager') {
      if (effectiveScopeType !== 'team' || effectiveScopeId !== authUser.teamId) {
        clampedByRole = true;
      }
      effectiveScopeType = 'team';
      effectiveScopeId = authUser.teamId;
    } else if (authUser?.role === 'bu_admin') {
      if (effectiveScopeType === 'org') {
        clampedByRole = true;
        effectiveScopeType = 'bu';
        effectiveScopeId = authUser.buId;
      } else if (effectiveScopeType === 'bu' && effectiveScopeId !== authUser.buId) {
        clampedByRole = true;
        effectiveScopeId = authUser.buId;
      } else if (effectiveScopeType === 'team' && effectiveScopeId) {
        const tm = await services.repo.getTeam(effectiveScopeId);
        if (!tm || tm.buId !== authUser.buId) {
          clampedByRole = true;
          effectiveScopeType = 'bu';
          effectiveScopeId = authUser.buId;
        }
      } else if (effectiveScopeType === 'team') {
        clampedByRole = true;
        effectiveScopeType = 'bu';
        effectiveScopeId = authUser.buId;
      }
    }

    const billingExportTable = (
      opsSettings.bqBillingExportTable ||
      services.config.bqBillingExportTable ||
      ''
    ).trim();

    const useBigQueryFinOps = services.bqTelemetry.isFinOpsEnabled;
    const forecastSinceIso = getLocalMidnightIsoInTz(
      addDaysToDateKey(todayKey, -FORECAST_HISTORY_DAYS),
      timeZone,
    );
    const fetchSinceIso = [previousStartIso, monthStartIso, forecastSinceIso].sort()[0];
    const scopeFilter = {
      orgId: effectiveScopeType === 'org' && effectiveScopeId ? effectiveScopeId : undefined,
      buId: effectiveScopeType === 'bu' && effectiveScopeId ? effectiveScopeId : undefined,
      teamId: effectiveScopeType === 'team' && effectiveScopeId ? effectiveScopeId : undefined,
    };

    let billingQueryError: string | null = null;
    // Fetch shared policies & spend rollups ONCE and pass into buildHierarchyTree
    // to eliminate triple fan-out across SQL, BigQuery, and budget_policies.
    const [
      scopedUsers,
      allPolicies,
      sqlRollup,
      bqRollup,
      catalog,
      alertsRes,
      rawPendingTopups,
    ] = await Promise.all([
      services.repo.listUsers({
        buId: scopeFilter.buId,
        teamId: scopeFilter.teamId,
      }),
      services.repo.listBudgetPolicies(),
      services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      useBigQueryFinOps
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
      services.repo.listModels(),
      listMergedBudgetAlerts(services, { limit: 20, authUser }),
      services.repo.listTopUpRequests({ status: 'pending' }),
    ]);

    const pendingTopups = await filterPendingTopUpsForCaller({
      services,
      authUser,
      requests: rawPendingTopups,
      scopedUsers,
      scopeFilter,
    });

    const tree = await buildHierarchyTree(services, {
      includeUsers: false,
      authUser,
      preloaded: {
        opsSettings,
        policies: allPolicies,
        sqlRollup,
        bqRollup,
        now,
      },
    });

    const primaryOrg = tree.organizations[0];
    const activeScopedUsers = scopedUsers.filter((u) => u.status === 'active');
    const reconciledProjectIds = Array.from(
      new Set(
        catalog
          .map((m) => (m.vertexProject ?? '').trim())
          .filter((p) => p.length > 0),
      ),
    );
    const shouldQueryGcpBilling = Boolean(billingExportTable && effectiveScopeType === 'org');
    const [billingMap, reconUtcBuckets, liveRedisSnap] = await Promise.all([
      shouldQueryGcpBilling
        ? services.bqTelemetry
            .getBillingReconciliation(utc7StartDate, billingExportTable, {
              projectIds: reconciledProjectIds,
            })
            .catch((err) => {
              billingQueryError =
                err instanceof Error ? err.message : 'BigQuery Cloud Billing reconciliation failed';
              console.error(
                '[overview] BigQuery Cloud Billing reconciliation query failed:',
                billingQueryError,
              );
              return null;
            })
        : Promise.resolve(null),
      shouldQueryGcpBilling && timeZone !== 'UTC'
        ? (useBigQueryFinOps
            ? services.bqTelemetry
                .getUsageAnalyticsBuckets(
                  { orgId: primaryOrg?.orgId, sinceIso: utc7SinceIso },
                  'UTC',
                )
                .catch(() => [])
            : services.repo.getUsageAnalyticsBuckets({
                orgId: primaryOrg?.orgId,
                sinceIso: utc7SinceIso,
              }))
        : Promise.resolve(null),
      services.budgetEngine.getLiveRedisSpendSnapshot(
        {
          orgIds: [],
          buIds: [],
          teamIds: [],
          userIds: activeScopedUsers.map((u) => u.userId),
        },
        now,
      ),
    ]);

    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? '',
      source: query.source,
      windowKeys: currentKeys,
      fetchSinceIso,
      hourlySinceIso: currentStartIso,
      filter: scopeFilter,
      allowOrgWideLitellm:
        effectiveScopeType === 'org' && (!authUser || authUser.role !== 'team_manager'),
      now,
    });
    const usageBuckets = unified.activeBuckets;
    const hourlySeries = unified.hourlySeries;
    let scopeMonthlySpendUsd = primaryOrg?.monthlySpendUsd ?? 0;
    let scopeMonthlyLimitUsd = primaryOrg?.effectiveLimitUsd ?? 0;
    let scopeMonthlyUncapped = primaryOrg ? Boolean(primaryOrg.policy.monthlyUncapped) : true;
    let scopeDowngradePct = primaryOrg?.policy.downgradePct ?? 90;
    let scopeHardStopPct = primaryOrg?.policy.hardStopPct ?? 100;
    if (effectiveScopeType === 'bu' && effectiveScopeId) {
      const bu = primaryOrg?.businessUnits.find((b) => b.buId === effectiveScopeId);
      if (bu) {
        scopeMonthlySpendUsd = bu.monthlySpendUsd;
        scopeMonthlyLimitUsd = bu.effectiveLimitUsd;
        scopeMonthlyUncapped = Boolean(bu.policy.monthlyUncapped);
        scopeDowngradePct = bu.policy.downgradePct;
        scopeHardStopPct = bu.policy.hardStopPct;
      }
    } else if (effectiveScopeType === 'team' && effectiveScopeId) {
      for (const bu of primaryOrg?.businessUnits ?? []) {
        const tm = bu.teams.find((t) => t.teamId === effectiveScopeId);
        if (tm) {
          scopeMonthlySpendUsd = tm.monthlySpendUsd;
          scopeMonthlyLimitUsd = tm.effectiveLimitUsd;
          scopeMonthlyUncapped = Boolean(tm.policy.monthlyUncapped);
          scopeDowngradePct = tm.policy.downgradePct;
          scopeHardStopPct = tm.policy.hardStopPct;
          break;
        }
      }
    }
    const orgUtilizationPct = computeUtilizationPct(
      scopeMonthlySpendUsd,
      scopeMonthlyLimitUsd,
      scopeMonthlyUncapped,
    );

    const catalogById = new Map(catalog.map((m) => [resolveModelAlias(m.modelId), m]));
    const currentKeySet = new Set(currentKeys);
    const previousKeySet = new Set(previousKeys);

    const currentDailyMap = new Map<string, DailySpendPoint>();
    for (const dk of currentKeys) {
      currentDailyMap.set(dk, {
        date: dk,
        firstPartyUsd: 0,
        thirdPartyUsd: 0,
        cacheSavingsUsd: 0,
        totalUsd: 0,
        requestCount: 0,
      });
    }
    const prevDailyMap = new Map<string, PreviousPeriodDailyPoint>();
    for (const dk of previousKeys) {
      prevDailyMap.set(dk, { date: dk, totalUsd: 0, requestCount: 0, totalTokens: 0 });
    }

    const modelAgg = new Map<
      string,
      {
        provider: ModelProvider;
        requestCount: number;
        inputTokens: number;
        cachedTokens: number;
        outputTokens: number;
        spendUsd: number;
        cacheSavingsUsd: number;
      }
    >();
    const surfaceAgg = new Map<string, { requestCount: number; totalTokens: number; totalUsd: number }>();
    const userWindowSpend = new Map<
      string,
      { email: string; spendUsd: number; requestCount: number; teamId: string }
    >();

    let totalInputTokensMtd = 0;
    let totalCachedTokensMtd = 0;
    let totalCacheSavingsMtd = 0;
    let totalRequestsMonth = 0;
    let totalSourceSpendMtd = 0;
    let directSourceSpendMtd = 0;
    const spendByDay = new Map<string, number>();

    // 4-way token mix for current range
    let mixUncachedIn = 0;
    let mixCachedIn = 0;
    let mixOut = 0;
    let mixThink = 0;
    let mixInUsd = 0;
    let mixCachedInUsd = 0;
    let mixOutUsd = 0;
    let mixThinkUsd = 0;
    let mixTotalUsd = 0;
    let mixCacheSavings = 0;
    let mixDowngradeSavings = 0;

    const currentActiveUsers = new Set<string>();
    const currentCacheUsers = new Set<string>();
    const currentGuardrailedUsers = new Set<string>();
    const prevActiveUsers = new Set<string>();
    const scopedUserIdSet = new Set(activeScopedUsers.map((u) => u.userId));
    let hasFallbackPricing = false;
    let prevSpendUsd = 0;
    let prevRequestCount = 0;
    let prevCacheSavingsUsd = 0;
    const buWindowSpend = new Map<string, number>();
    const teamWindowSpend = new Map<string, number>();
    const activeTeamIds = new Set(
      (primaryOrg?.businessUnits ?? []).flatMap((b) => b.teams.map((t) => t.teamId)),
    );
    let archivedTeamsSpendUsd = 0;

    for (const b of usageBuckets) {
      if (isInternalPreFlightProbe(b)) continue;
      const cost = computeUsageCost(b, catalogById);
      if (cost.hasFallbackPricing) {
        hasFallbackPricing = true;
      }
      const { resolvedModel, totalUsd } = cost;
      const provider = inferModelProvider(resolvedModel, catalogById);
      spendByDay.set(b.usageDate, (spendByDay.get(b.usageDate) ?? 0) + totalUsd);

      if (b.usageDate >= monthStartDate) {
        totalInputTokensMtd += b.inputTokens;
        totalCachedTokensMtd += b.cachedInputTokens;
        totalCacheSavingsMtd += cost.cacheSavingsUsd;
        totalRequestsMonth += b.requestCount;
        totalSourceSpendMtd += totalUsd;
        if (b.telemetrySource === 'antigravity_direct') {
          directSourceSpendMtd += totalUsd;
        }
        if (b.teamId && !activeTeamIds.has(b.teamId)) {
          archivedTeamsSpendUsd += totalUsd;
        }
      }

      if (currentKeySet.has(b.usageDate)) {
        if (b.buId) buWindowSpend.set(b.buId, (buWindowSpend.get(b.buId) ?? 0) + totalUsd);
        if (b.teamId) teamWindowSpend.set(b.teamId, (teamWindowSpend.get(b.teamId) ?? 0) + totalUsd);
        const pt = currentDailyMap.get(b.usageDate)!;
        if (isFirstPartyModel(provider)) {
          pt.firstPartyUsd = Number((pt.firstPartyUsd + totalUsd).toFixed(4));
        } else {
          pt.thirdPartyUsd = Number((pt.thirdPartyUsd + totalUsd).toFixed(4));
        }
        pt.cacheSavingsUsd = Number((pt.cacheSavingsUsd + cost.cacheSavingsUsd).toFixed(4));
        pt.totalUsd = Number((pt.firstPartyUsd + pt.thirdPartyUsd).toFixed(4));
        pt.requestCount += b.requestCount;

        mixUncachedIn += cost.uncachedInputTokens;
        mixCachedIn += cost.cachedInputTokens;
        mixOut += cost.outputTokens;
        mixThink += cost.thinkingTokens;
        mixInUsd += cost.inputCostUsd;
        mixCachedInUsd += cost.cachedInputCostUsd;
        mixOutUsd += cost.outputCostUsd;
        mixThinkUsd += cost.thinkingCostUsd;
        mixTotalUsd += totalUsd;
        mixCacheSavings += cost.cacheSavingsUsd;
        mixDowngradeSavings += cost.downgradeSavingsUsd;

        if (b.userId) {
          if (scopedUserIdSet.has(b.userId)) {
            currentActiveUsers.add(b.userId);
            if (b.cachedInputTokens > 0) currentCacheUsers.add(b.userId);
            if (b.budgetAction === 'DOWNGRADE' || b.budgetAction === 'BLOCK') {
              currentGuardrailedUsers.add(b.userId);
            }
          }
          const uRec = userWindowSpend.get(b.userId) ?? {
            email: b.userEmail,
            spendUsd: 0,
            requestCount: 0,
            teamId: b.teamId,
          };
          uRec.spendUsd += totalUsd;
          uRec.requestCount += b.requestCount;
          userWindowSpend.set(b.userId, uRec);
        }

        const mRec = modelAgg.get(resolvedModel) ?? {
          provider,
          requestCount: 0,
          inputTokens: 0,
          cachedTokens: 0,
          outputTokens: 0,
          spendUsd: 0,
          cacheSavingsUsd: 0,
        };
        mRec.requestCount += b.requestCount;
        mRec.inputTokens += b.inputTokens;
        mRec.cachedTokens += b.cachedInputTokens;
        mRec.outputTokens += b.outputTokens;
        mRec.spendUsd += totalUsd;
        mRec.cacheSavingsUsd += cost.cacheSavingsUsd;
        modelAgg.set(resolvedModel, mRec);

        const surf = b.clientSurface || 'antigravity';
        const sRec = surfaceAgg.get(surf) ?? { requestCount: 0, totalTokens: 0, totalUsd: 0 };
        sRec.requestCount += b.requestCount;
        sRec.totalTokens += cost.totalTokens;
        sRec.totalUsd += totalUsd;
        surfaceAgg.set(surf, sRec);
      } else if (previousKeySet.has(b.usageDate)) {
        const pt = prevDailyMap.get(b.usageDate)!;
        pt.totalUsd = Number((pt.totalUsd + totalUsd).toFixed(4));
        pt.requestCount += b.requestCount;
        pt.totalTokens += cost.totalTokens;
        prevSpendUsd += totalUsd;
        prevRequestCount += b.requestCount;
        prevCacheSavingsUsd += cost.cacheSavingsUsd;
        if (b.userId && scopedUserIdSet.has(b.userId)) prevActiveUsers.add(b.userId);
      }
    }

    const dailySeries = Array.from(currentDailyMap.values());
    const previousDailySeries = Array.from(prevDailyMap.values());

    // Build Model Breakdown for selected window
    const totalModelSpend = Array.from(modelAgg.values()).reduce((sum, m) => sum + m.spendUsd, 0);
    const modelBreakdown: ModelSpendBreakdown[] = Array.from(modelAgg.entries())
      .map(([modelId, m]) => {
        const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
        return {
          modelId,
          displayName: entry?.displayName ?? modelId,
          provider: m.provider,
          tier: entry?.tier ?? 'pro',
          isFirstParty: isFirstPartyModel(m.provider),
          requestCount: m.requestCount,
          inputTokens: m.inputTokens,
          cachedTokens: m.cachedTokens,
          outputTokens: m.outputTokens,
          spendUsd: Number(m.spendUsd.toFixed(4)),
          sharePct:
            totalModelSpend > 0 ? Number(((m.spendUsd / totalModelSpend) * 100).toFixed(1)) : 0,
        };
      })
      .sort((a, b) => b.spendUsd - a.spendUsd || b.requestCount - a.requestCount);

    const totalSurfaceUsd = Array.from(surfaceAgg.values()).reduce((sum, s) => sum + s.totalUsd, 0);
    const totalSurfaceReqs = Array.from(surfaceAgg.values()).reduce(
      (sum, s) => sum + s.requestCount,
      0,
    );
    const surfaceBreakdown: SurfaceUsageRow[] = Array.from(surfaceAgg.entries())
      .map(([clientSurface, s]) => ({
        clientSurface,
        requestCount: s.requestCount,
        totalTokens: Math.round(s.totalTokens),
        totalUsd: Number(s.totalUsd.toFixed(4)),
        sharePct:
          totalSurfaceUsd > 0
            ? Number(((s.totalUsd / totalSurfaceUsd) * 100).toFixed(1))
            : totalSurfaceReqs > 0
              ? Number(((s.requestCount / totalSurfaceReqs) * 100).toFixed(1))
              : 0,
      }))
      .sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount);

    // 7-bucket User Spend Distribution strictly across active (non-offboarded) provisioned users using MTD spend
    const activeSpendValues: number[] = [];
    const bucketCounts = new Map<string, number>(SPEND_BUCKET_DEFS.map((d) => [d.id, 0]));

    for (const u of activeScopedUsers) {
      const mtdMicro = Math.max(
        sqlRollup.monthlyByUser.get(u.userId)?.spendMicroUsd ?? 0,
        bqRollup.monthlyByUser.get(u.userId)?.spendMicroUsd ?? 0,
        liveRedisSnap.monthlyByUser.get(u.userId) ?? 0,
      );
      const uSpend = microUsdToUsd(mtdMicro);
      if (uSpend > 0) {
        activeSpendValues.push(uSpend);
      }
      if (uSpend <= 0) {
        bucketCounts.set('zero', (bucketCounts.get('zero') ?? 0) + 1);
      } else if (uSpend < 10) {
        bucketCounts.set('1_10', (bucketCounts.get('1_10') ?? 0) + 1);
      } else if (uSpend < 25) {
        bucketCounts.set('10_25', (bucketCounts.get('10_25') ?? 0) + 1);
      } else if (uSpend < 50) {
        bucketCounts.set('25_50', (bucketCounts.get('25_50') ?? 0) + 1);
      } else if (uSpend < 100) {
        bucketCounts.set('50_100', (bucketCounts.get('50_100') ?? 0) + 1);
      } else if (uSpend < 250) {
        bucketCounts.set('100_250', (bucketCounts.get('100_250') ?? 0) + 1);
      } else {
        bucketCounts.set('250_plus', (bucketCounts.get('250_plus') ?? 0) + 1);
      }
    }

    const totalUsersForDist = Math.max(activeScopedUsers.length, 1);
    let peakBucketId = '1_10';
    let peakCount = -1;
    for (const d of SPEND_BUCKET_DEFS) {
      const c = bucketCounts.get(d.id) ?? 0;
      if (d.id !== 'zero' && c > peakCount) {
        peakCount = c;
        peakBucketId = d.id;
      }
    }
    if (peakCount <= 0) peakBucketId = 'zero';

    const userSpendDistribution: SpendDistributionBucket[] = SPEND_BUCKET_DEFS.map((d) => {
      const c = bucketCounts.get(d.id) ?? 0;
      return {
        ...d,
        userCount: c,
        sharePct: Number(((c / totalUsersForDist) * 100).toFixed(1)),
        isPeak: d.id === peakBucketId,
      };
    });

    activeSpendValues.sort((a, b) => a - b);
    const medianSpendPerActiveUserUsd =
      activeSpendValues.length > 0
        ? Number(activeSpendValues[Math.floor(activeSpendValues.length / 2)].toFixed(2))
        : 0;

    const policyByUserId = new Map(
      allPolicies.filter((p) => p.scopeType === 'user').map((p) => [p.scopeId, p]),
    );
    const orgById = new Map(tree.organizations.map((o) => [o.orgId, o]));
    const buById = new Map(
      tree.organizations.flatMap((o) => o.businessUnits.map((b) => [b.buId, b] as const)),
    );
    const teamById = new Map(
      tree.organizations.flatMap((o) =>
        o.businessUnits.flatMap((b) => b.teams.map((t) => [t.teamId, t] as const)),
      ),
    );
    const teamNameMap = new Map<string, string>();
    for (const bu of primaryOrg?.businessUnits ?? []) {
      for (const tm of bu.teams) teamNameMap.set(tm.teamId, tm.name);
    }

    let nearCapPeopleCount = 0;
    let activeUsersDowngradedCount = 0;
    let activeUsersBlockedCount = 0;

    const topUsers: RankedScopeSummary[] = activeScopedUsers
      .map((u) => {
        const sqlAgg = sqlRollup.monthlyByUser.get(u.userId);
        const bqAgg = bqRollup.monthlyByUser.get(u.userId);
        const mtdMicro = Math.max(
          sqlAgg?.spendMicroUsd ?? 0,
          bqAgg?.spendMicroUsd ?? 0,
          liveRedisSnap.monthlyByUser.get(u.userId) ?? 0,
        );
        const dailyMicro = Math.max(
          sqlRollup.dailyByUser.get(u.userId) ?? 0,
          bqRollup.dailyByUser.get(u.userId) ?? 0,
          liveRedisSnap.dailyByUser.get(u.userId) ?? 0,
        );
        const mtdUsd = microUsdToUsd(mtdMicro);
        const winUsd = userWindowSpend.get(u.userId)?.spendUsd ?? 0;
        const pol = policyByUserId.get(u.userId) ?? makeFallbackPolicy('user', u.userId);
        const userMetrics = buildMetrics({
          policy: pol,
          agg:
            sqlAgg || bqAgg || mtdMicro > 0
              ? {
                  spendMicroUsd: mtdMicro,
                  requestCount: Math.max(sqlAgg?.requestCount ?? 0, bqAgg?.requestCount ?? 0),
                  downgradedCount: Math.max(sqlAgg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0),
                  blockedCount: Math.max(sqlAgg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0),
                }
              : undefined,
          dailyMicroUsd: dailyMicro,
          inflightMicroUsd: Math.max(
            liveRedisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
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
        // Past the first alert level of their own cap, also when that cap already stopped them
        if (userMetrics.status !== 'healthy') nearCapPeopleCount += 1;
        const status = resolvePersonBudgetStatus(effectiveStatus, userMetrics.status);
        if (status === 'downgraded') {
          activeUsersDowngradedCount += 1;
          currentGuardrailedUsers.add(u.userId);
        } else if (status === 'blocked') {
          activeUsersBlockedCount += 1;
          currentGuardrailedUsers.add(u.userId);
        }
        return {
          scopeType: 'user' as const,
          scopeId: u.userId,
          name: u.displayName,
          subtitle: `${u.email} · ${teamNameMap.get(u.teamId) ?? u.teamId}`,
          spendUsd: Number(mtdUsd.toFixed(2)),
          mtdSpendUsd: Number(mtdUsd.toFixed(2)),
          windowSpendUsd: Number(winUsd.toFixed(2)),
          effectiveLimitUsd: Number(userMetrics.effectiveLimitUsd.toFixed(2)),
          monthlyUncapped: Boolean(pol.monthlyUncapped),
          utilizationPct: userMetrics.utilizationPct,
          status,
          userCount: 1,
          requestCount: Math.max(
            sqlAgg?.requestCount ?? 0,
            bqAgg?.requestCount ?? 0,
            userWindowSpend.get(u.userId)?.requestCount ?? 0,
          ),
        };
      })
      .sort((a, b) => b.spendUsd - a.spendUsd || b.utilizationPct - a.utilizationPct)
      .slice(0, 10);

    // 4-stage Adoption & Governance Funnel (consistent with analytics.ts: strictly active provisioned users)
    const provisionedCount = activeScopedUsers.length;
    const activeCount = currentActiveUsers.size;
    const cacheAcceleratedCount = currentCacheUsers.size;
    const guardrailedCount = currentGuardrailedUsers.size;
    const denom = Math.max(provisionedCount, 1);
    const adoptionFunnel: AdoptionFunnelStage[] = [
      { id: 'provisioned', label: 'Provisioned', count: provisionedCount, sharePct: 100 },
      {
        id: 'active',
        label: 'Active',
        count: activeCount,
        sharePct: Number(((activeCount / denom) * 100).toFixed(1)),
      },
      {
        id: 'cached',
        label: 'Cache-Hit',
        count: cacheAcceleratedCount,
        sharePct: Number(((cacheAcceleratedCount / denom) * 100).toFixed(1)),
      },
      {
        id: 'guardrailed',
        label: 'Guardrailed',
        count: guardrailedCount,
        sharePct: Number(((guardrailedCount / denom) * 100).toFixed(1)),
      },
    ];

    const activeUserCountByTeam = new Map<string, number>();
    const activeUserCountByBu = new Map<string, number>();
    for (const u of activeScopedUsers) {
      activeUserCountByTeam.set(u.teamId, (activeUserCountByTeam.get(u.teamId) ?? 0) + 1);
      activeUserCountByBu.set(u.buId, (activeUserCountByBu.get(u.buId) ?? 0) + 1);
    }

    // Ranked Executive Summaries (O(1) bounded top lists; MTD spend vs Window spend kept distinct)
    const topBusinessUnits: RankedScopeSummary[] = (primaryOrg?.businessUnits ?? [])
      .map((bu) => {
        const activeMem = activeUserCountByBu.get(bu.buId) ?? bu.userCount;
        const winUsd = Number((buWindowSpend.get(bu.buId) ?? 0).toFixed(2));
        const mtdUsd = Number(bu.monthlySpendUsd.toFixed(2));
        return {
          scopeType: 'bu' as const,
          scopeId: bu.buId,
          name: bu.name,
          subtitle: bu.costCenter ? `${bu.costCenter} · ${activeMem} active` : `${activeMem} active`,
          spendUsd: mtdUsd,
          mtdSpendUsd: mtdUsd,
          windowSpendUsd: winUsd,
          effectiveLimitUsd: Number(bu.effectiveLimitUsd.toFixed(2)),
          monthlyUncapped: Boolean(bu.policy.monthlyUncapped),
          utilizationPct: bu.utilizationPct,
          status: bu.status,
          userCount: activeMem,
          requestCount: bu.requestCount,
        };
      })
      .sort((a, b) => b.spendUsd - a.spendUsd || b.utilizationPct - a.utilizationPct)
      .slice(0, 8);

    const topTeams: RankedScopeSummary[] = (primaryOrg?.businessUnits ?? [])
      .flatMap((bu) =>
        bu.teams
          .filter((t) => !scopeFilter.buId || t.buId === scopeFilter.buId)
          .filter((t) => !scopeFilter.teamId || t.teamId === scopeFilter.teamId)
          .map((t) => {
            const activeMem = activeUserCountByTeam.get(t.teamId) ?? t.userCount;
            const winUsd = Number((teamWindowSpend.get(t.teamId) ?? 0).toFixed(2));
            const mtdUsd = Number(t.monthlySpendUsd.toFixed(2));
            return {
              scopeType: 'team' as const,
              scopeId: t.teamId,
              name: t.name,
              subtitle: `${bu.name} · ${activeMem} active`,
              spendUsd: mtdUsd,
              mtdSpendUsd: mtdUsd,
              windowSpendUsd: winUsd,
              effectiveLimitUsd: Number(t.effectiveLimitUsd.toFixed(2)),
              monthlyUncapped: Boolean(t.policy.monthlyUncapped),
              utilizationPct: t.utilizationPct,
              status: t.status,
              userCount: activeMem,
              requestCount: t.requestCount,
            };
          }),
      )
      .sort((a, b) => b.spendUsd - a.spendUsd || b.utilizationPct - a.utilizationPct)
      .slice(0, 8);

    if (archivedTeamsSpendUsd > 0.01 && effectiveScopeType === 'org') {
      topTeams.push({
        scopeType: 'team',
        scopeId: '__archived__',
        name: 'Archived / Removed Teams',
        subtitle: 'Historical FinOps spend from deleted teams',
        spendUsd: Number(archivedTeamsSpendUsd.toFixed(2)),
        mtdSpendUsd: Number(archivedTeamsSpendUsd.toFixed(2)),
        windowSpendUsd: Number(archivedTeamsSpendUsd.toFixed(2)),
        effectiveLimitUsd: 0,
        monthlyUncapped: false,
        utilizationPct: 0,
        status: 'healthy',
        userCount: 0,
        requestCount: 0,
      });
    }

    const totalMixInput = mixUncachedIn + mixCachedIn;
    const tokenMixSummary: TokenCostBreakdown = {
      uncachedInputTokens: Math.round(mixUncachedIn),
      cachedInputTokens: Math.round(mixCachedIn),
      totalInputTokens: Math.round(totalMixInput),
      outputTokens: Math.round(mixOut),
      thinkingTokens: Math.round(mixThink),
      totalTokens: Math.round(totalMixInput + mixOut + mixThink),
      inputCostUsd: Number(mixInUsd.toFixed(6)),
      cachedInputCostUsd: Number(mixCachedInUsd.toFixed(6)),
      outputCostUsd: Number(mixOutUsd.toFixed(6)),
      thinkingCostUsd: Number(mixThinkUsd.toFixed(6)),
      totalUsd: Number(mixTotalUsd.toFixed(6)),
      cacheHitRatePct:
        totalMixInput > 0 ? Number(((mixCachedIn / totalMixInput) * 100).toFixed(1)) : 0,
      cacheSavingsUsd: Number(mixCacheSavings.toFixed(6)),
      downgradeSavingsUsd: Number(mixDowngradeSavings.toFixed(6)),
    };

    const cacheHitRatePct =
      totalInputTokensMtd > 0
        ? Number(((totalCachedTokensMtd / totalInputTokensMtd) * 100).toFixed(1))
        : 0;

    // Honest UTC 7-day Cloud Billing Reconciliation (org-wide only; aligns strictly with analytics.ts & GCP Billing Export UTC dates)
    const reconSourceBuckets = reconUtcBuckets ?? usageBuckets;
    const gcpUtcDailyEstMap = new Map<string, number>();
    for (const dk of utc7DayKeys) {
      gcpUtcDailyEstMap.set(dk, 0);
    }
    for (const b of reconSourceBuckets) {
      if (b.usageDate < utc7StartDate || b.usageDate > utcTodayKey) continue;
      if (isGcpBillingReconciledModel(b.servedModel, catalogById)) {
        const calc = computeUsageCost(b, catalogById);
        gcpUtcDailyEstMap.set(b.usageDate, (gcpUtcDailyEstMap.get(b.usageDate) ?? 0) + calc.totalUsd);
      }
    }
    const utcLast7 = [...utc7DayKeys].reverse().map((date) => ({
      date,
      totalUsd: gcpUtcDailyEstMap.get(date) ?? 0,
    }));

    let reconciliationStatus: ReconciliationStatus;
    let avgAbsDriftPct = 0;
    let avgSignedDriftPct: number | null = null;
    let reconciliationRows: BillingReconciliationRow[];

    if (effectiveScopeType !== 'org') {
      reconciliationStatus = 'NOT_CONFIGURED';
      reconciliationRows = [];
    } else if (billingQueryError) {
      reconciliationStatus = 'QUERY_FAILED';
      reconciliationRows = utcLast7.map((pt) => ({
        usageDate: pt.date,
        gatewayEstimatedUsd: Number(pt.totalUsd.toFixed(2)),
        gcpBilledNetUsd: null,
        varianceUsd: null,
        variancePct: null,
        status: 'QUERY_FAILED',
      }));
    } else if (!billingExportTable || !billingMap) {
      reconciliationStatus = 'NOT_CONFIGURED';
      reconciliationRows = utcLast7.map((pt) => ({
        usageDate: pt.date,
        gatewayEstimatedUsd: Number(pt.totalUsd.toFixed(2)),
        gcpBilledNetUsd: null,
        varianceUsd: null,
        variancePct: null,
        status: 'PENDING_BILLING_EXPORT',
      }));
    } else {
      reconciliationRows = utcLast7.map((pt) => {
        const estimated = Number(pt.totalUsd.toFixed(4));
        const billedRaw = billingMap.get(pt.date);

        if (billedRaw === undefined) {
          const isRecentLag = pt.date === utcTodayKey || pt.date === utcYesterdayKey;
          return {
            usageDate: pt.date,
            gatewayEstimatedUsd: Number(estimated.toFixed(2)),
            gcpBilledNetUsd: null,
            varianceUsd: null,
            variancePct: null,
            status: isRecentLag || estimated === 0 ? 'PENDING_BILLING_EXPORT' : 'MISSING_BILLING_DATA',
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
        const status: ReconciliationStatus =
          Math.abs(variancePct) > 2.0 ? 'RATE_DRIFT_REVIEW' : 'RECONCILED';

        return {
          usageDate: pt.date,
          gatewayEstimatedUsd: estRounded,
          gcpBilledNetUsd: billed,
          varianceUsd,
          variancePct,
          status,
        };
      });

      const reconciledRows = reconciliationRows.filter((r) => r.variancePct !== null);
      avgAbsDriftPct =
        reconciledRows.length > 0
          ? Number(
              (
                reconciledRows.reduce((sum, r) => sum + Math.abs(r.variancePct ?? 0), 0) /
                reconciledRows.length
              ).toFixed(2),
            )
          : 0;
      avgSignedDriftPct =
        reconciledRows.length > 0
          ? Number(
              (
                reconciledRows.reduce((sum, r) => sum + (r.variancePct ?? 0), 0) /
                reconciledRows.length
              ).toFixed(2),
            )
          : null;

      if (reconciledRows.length === 0) {
        reconciliationStatus = 'PENDING_BILLING_EXPORT';
      } else if (reconciledRows.some((r) => r.status === 'RATE_DRIFT_REVIEW') || avgAbsDriftPct > 2.0) {
        reconciliationStatus = 'RATE_DRIFT_REVIEW';
      } else {
        reconciliationStatus = 'RECONCILED';
      }
    }

    // Reconcile MTD KPI with active telemetry source without double-counting gateway spend
    const effectiveMonthlySpendUsd =
      query.source === 'litellm' || query.source === 'antigravity_direct'
        ? totalSourceSpendMtd
        : query.source === 'all'
          ? Math.max(scopeMonthlySpendUsd + directSourceSpendMtd, totalSourceSpendMtd)
          : scopeMonthlySpendUsd;
    const effectiveOrgUtilizationPct = computeUtilizationPct(
      effectiveMonthlySpendUsd,
      scopeMonthlyLimitUsd,
      scopeMonthlyUncapped,
    );

    const monthEnd = forecastMonthEnd({
      dailySpend: Array.from(spendByDay, ([date, spendUsd]) => ({ date, spendUsd })),
      todayKey,
      monthStartDate,
      nextMonthStartDate,
      monthToDateUsd: effectiveMonthlySpendUsd,
      monthlyCapUsd: scopeMonthlyUncapped ? null : scopeMonthlyLimitUsd,
      downgradePct: scopeDowngradePct,
      hardStopPct: scopeHardStopPct,
    });

    const resolvedScopeId = effectiveScopeId ?? primaryOrg?.orgId ?? '';
    const resolvedScopeName =
      effectiveScopeType === 'team'
        ? (primaryOrg?.businessUnits
            .flatMap((b) => b.teams)
            .find((t) => t.teamId === resolvedScopeId)?.name ?? resolvedScopeId)
        : effectiveScopeType === 'bu'
          ? (primaryOrg?.businessUnits.find((b) => b.buId === resolvedScopeId)?.name ??
              resolvedScopeId)
          : (primaryOrg?.name ?? 'Organization');

    const response: OverviewStats & {
      kpis: OverviewStats['kpis'] & { uncapped: boolean };
    } = {
      billingMonth,
      generatedAt: now.toISOString(),
      timezone: timeZone,
      effectiveScope: {
        scopeType: effectiveScopeType,
        scopeId: resolvedScopeId,
        scopeName: resolvedScopeName,
        clamped: clampedByRole,
      },
      archivedTeamsSpendUsd: Number(archivedTeamsSpendUsd.toFixed(2)),
      range: query.range,
      billingModel: unified.billingModel,
      activeSource: unified.activeSource,
      sourceHealth: unified.sourceHealth,
      customVsLitellmDriftPct: unified.customVsLitellmDriftPct,
      kpis: {
        monthlySpendUsd: Number(effectiveMonthlySpendUsd.toFixed(2)),
        orgMonthlyLimitUsd: Number(scopeMonthlyLimitUsd.toFixed(2)),
        orgMonthlyUncapped: scopeMonthlyUncapped,
        uncapped: scopeMonthlyUncapped,
        orgUtilizationPct: effectiveOrgUtilizationPct,
        activeDowngradesCount: activeUsersDowngradedCount,
        activeBlocksCount: activeUsersBlockedCount,
        nearCapCount: nearCapPeopleCount,
        pendingTopupsCount: pendingTopups.length,
        cacheSavingsUsd: Number(totalCacheSavingsMtd.toFixed(2)),
        cacheHitRatePct,
        totalRequestsMonth,
        reconciliationStatus,
        reconciliationDriftPct: avgAbsDriftPct,
        reconciliationDriftPctSigned: avgSignedDriftPct,
        reconciliationError: billingQueryError,
        projectedMonthEndUsd: monthEnd.projectedEomUsd,
        projectedDowngradeDate: monthEnd.projectedDowngradeDate,
        projectedHardStopDate: monthEnd.projectedHardStopDate,
      },
      dailySeries,
      modelBreakdown,
      reconciliationRows,
      recentAlerts: alertsRes.alerts,
      pendingTopups,
      previousPeriod: {
        spendUsd: Number(prevSpendUsd.toFixed(2)),
        requestCount: prevRequestCount,
        cacheSavingsUsd: Number(prevCacheSavingsUsd.toFixed(2)),
        activeUsers: prevActiveUsers.size,
        avgSpendPerUserUsd:
          prevActiveUsers.size > 0 ? Number((prevSpendUsd / prevActiveUsers.size).toFixed(2)) : 0,
        dailySeries: previousDailySeries,
      },
      hourlySeries,
      userSpendDistribution,
      adoptionFunnel,
      topBusinessUnits,
      topTeams,
      topUsers,
      surfaceBreakdown,
      tokenMixSummary,
      medianSpendPerActiveUserUsd,
      velocity: unified.velocity,
      activityHeatmap: unified.activityHeatmap,
      engagement: unified.engagement,
      dailyLedger: unified.dailyLedger,
      authMethodBreakdown: unified.authMethodBreakdown,
      ...(hasFallbackPricing ? { hasFallbackPricing: true } : {}),
    };

    return response;
  });
}
