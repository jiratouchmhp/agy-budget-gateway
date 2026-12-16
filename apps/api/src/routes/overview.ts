import type { FastifyInstance } from 'fastify';
import {
  OverviewQuerySchema,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  getDefaultModelPricing,
  isFirstPartyModel,
  microUsdToUsd,
  resolveModelAlias,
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
  type UsageTimeRange,
} from '@agy/shared';
import {
  getBillingMonthInTz,
  getDateKeyInTz,
  getDayStartIsoInTz,
  getLocalMidnightIsoInTz,
  getMonthStartIsoInTz,
  getUtcDateKey,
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
  type AppServices,
} from './context.js';
import { listMergedBudgetAlerts } from './logs.js';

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

function buildRangeWindows(
  range: UsageTimeRange,
  now: Date,
  timeZone: string,
  explicitMonth?: string,
): {
  currentKeys: string[];
  previousKeys: string[];
  currentStartIso: string;
  previousStartIso: string;
} {
  const todayKey = getDateKeyInTz(now, timeZone);
  const [ty, tm, td] = todayKey.split('-').map(Number);
  const todayDate = new Date(Date.UTC(ty, tm - 1, td));

  let currentStart: Date;
  let currentEnd: Date = todayDate;

  if (explicitMonth && /^\d{4}-\d{2}$/.test(explicitMonth)) {
    const [ey, em] = explicitMonth.split('-').map(Number);
    currentStart = new Date(Date.UTC(ey, em - 1, 1));
    const lastOfMonth = new Date(Date.UTC(ey, em, 0));
    currentEnd = lastOfMonth.getTime() < todayDate.getTime() ? lastOfMonth : todayDate;
  } else if (range === 'last_month') {
    currentStart = new Date(Date.UTC(ty, tm - 2, 1));
    currentEnd = new Date(Date.UTC(ty, tm - 1, 0));
  } else if (range === '1d') {
    currentStart = todayDate;
  } else if (range === '7d') {
    currentStart = new Date(Date.UTC(ty, tm - 1, td - 6));
  } else if (range === '14d') {
    currentStart = new Date(Date.UTC(ty, tm - 1, td - 13));
  } else if (range === '30d') {
    currentStart = new Date(Date.UTC(ty, tm - 1, td - 29));
  } else {
    currentStart = new Date(Date.UTC(ty, tm - 1, 1));
  }

  const currentKeys: string[] = [];
  const cursor = new Date(currentStart.getTime());
  while (cursor.getTime() <= currentEnd.getTime()) {
    currentKeys.push(getUtcDateKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  const spanDays = Math.max(1, currentKeys.length);
  const previousStart = new Date(currentStart.getTime());
  previousStart.setUTCDate(previousStart.getUTCDate() - spanDays);

  const previousKeys: string[] = [];
  const prevCursor = new Date(previousStart.getTime());
  for (let i = 0; i < spanDays; i += 1) {
    previousKeys.push(getUtcDateKey(prevCursor));
    prevCursor.setUTCDate(prevCursor.getUTCDate() + 1);
  }

  return {
    currentKeys,
    previousKeys,
    currentStartIso: getLocalMidnightIsoInTz(currentKeys[0] ?? todayKey, timeZone),
    previousStartIso: getLocalMidnightIsoInTz(previousKeys[0] ?? todayKey, timeZone),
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

export function registerOverviewRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/overview', async (req, reply) => {
    const query = parseOrReply(OverviewQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingMonth = getBillingMonthInTz(now, timeZone);
    const monthStartIso = getMonthStartIsoInTz(now, timeZone);
    const dayStartIso = getDayStartIsoInTz(now, timeZone);
    const { currentKeys, previousKeys, currentStartIso, previousStartIso } = buildRangeWindows(
      query.range,
      now,
      timeZone,
      query.month,
    );
    const todayKey = getDateKeyInTz(now, timeZone);
    const [ty, tm, td] = todayKey.split('-').map(Number);
    const sevenDaysAgoDate = getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td - 6)));
    const yesterdayKey = getUtcDateKey(new Date(Date.UTC(ty, tm - 1, td - 1)));

    let effectiveScopeType = query.scopeType ?? 'org';
    let effectiveScopeId = query.scopeId;
    let clampedByRole = false;

    if (authUser?.role === 'team_manager') {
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
      }
    }

    const billingExportTable = (
      opsSettings.bqBillingExportTable ||
      services.config.bqBillingExportTable ||
      ''
    ).trim();

    const useBigQueryFinOps = services.bqTelemetry.isFinOpsEnabled;
    const fetchSinceIso = [previousStartIso, monthStartIso].sort()[0];
    const scopeFilter = {
      orgId: effectiveScopeType === 'org' && effectiveScopeId ? effectiveScopeId : undefined,
      buId: effectiveScopeType === 'bu' && effectiveScopeId ? effectiveScopeId : undefined,
      teamId: effectiveScopeType === 'team' && effectiveScopeId ? effectiveScopeId : undefined,
    };

    let billingQueryError: string | null = null;
    const [
      tree,
      scopedUsers,
      sqlRollup,
      bqRollup,
      catalog,
      alertsRes,
      pendingTopups,
      billingMap,
    ] = await Promise.all([
      buildHierarchyTree(services, { includeUsers: false, authUser }),
      services.repo.listUsers({
        buId: scopeFilter.buId,
        teamId: scopeFilter.teamId,
      }),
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
      billingExportTable && effectiveScopeType === 'org'
        ? services.bqTelemetry
            .getBillingReconciliation(sevenDaysAgoDate, billingExportTable)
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
    ]);

    const primaryOrg = tree.organizations[0];
    const unified = await fetchUnifiedTelemetry({
      services,
      opsSettings,
      users: scopedUsers,
      catalog,
      primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
      source: query.source,
      windowKeys: currentKeys,
      fetchSinceIso,
      hourlySinceIso: currentStartIso,
      filter: scopeFilter,
      allowOrgWideLitellm:
        effectiveScopeType === 'org' &&
        (!authUser || (authUser.role !== 'developer' && authUser.role !== 'team_manager')),
      now,
    });
    const usageBuckets = unified.activeBuckets;
    const hourlySeries = unified.hourlySeries;
    let scopeMonthlySpendUsd = primaryOrg?.monthlySpendUsd ?? 0;
    let scopeMonthlyLimitUsd = primaryOrg?.effectiveLimitUsd ?? 5_000;
    let scopeMonthlyUncapped = Boolean(primaryOrg?.policy.monthlyUncapped);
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
    const monthStartDate = `${billingMonth}-01`;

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
    const activeScopedUsers = scopedUsers.filter((u) => u.status === 'active');
    const scopedUserIdSet = new Set(activeScopedUsers.map((u) => u.userId));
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
      const resolvedModel = resolveModelAlias(b.servedModel);
      const pricingEntry = catalogById.get(resolvedModel);
      const provider = inferModelProvider(resolvedModel, catalogById);
      const bd = computeCostBreakdown({
        modelId: resolvedModel,
        inputTokens: b.inputTokens,
        cachedTokens: b.cachedInputTokens,
        outputTokens: b.outputTokens,
        thinkingTokens: b.thinkingTokens,
        pricingEntry,
      });

      const recordedUsd = Math.max(0, b.estimatedUsd);
      let inUsd = bd.inputCostUsd;
      let cacheInUsd = bd.cachedInputCostUsd;
      let outUsd = bd.outputCostUsd;
      let thinkUsd = bd.thinkingCostUsd;
      const totalUsd = recordedUsd > 0 ? recordedUsd : bd.costUsd;
      if (recordedUsd > 0 && bd.costUsd > 0 && Math.abs(recordedUsd - bd.costUsd) > 0.000001) {
        const scale = recordedUsd / bd.costUsd;
        inUsd *= scale;
        cacheInUsd *= scale;
        outUsd *= scale;
        thinkUsd *= scale;
      }

      const downgradeSaved =
        b.budgetAction === 'DOWNGRADE'
          ? microUsdToUsd(
              computeDowngradeSavingsMicroUsd({
                requestedModel: b.requestedModel,
                servedModel: b.servedModel,
                inputTokens: b.inputTokens,
                cachedTokens: b.cachedInputTokens,
                outputTokens: b.outputTokens,
                thinkingTokens: b.thinkingTokens,
                catalogById,
              }),
            )
          : 0;
      const totalTok = bd.billableInputTokens + bd.cachedInputTokens + bd.outputTokens + bd.thinkingTokens;

      if (b.usageDate >= monthStartDate) {
        totalInputTokensMtd += b.inputTokens;
        totalCachedTokensMtd += b.cachedInputTokens;
        totalCacheSavingsMtd += bd.cacheSavingsUsd;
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
        pt.cacheSavingsUsd = Number((pt.cacheSavingsUsd + bd.cacheSavingsUsd).toFixed(4));
        pt.totalUsd = Number((pt.firstPartyUsd + pt.thirdPartyUsd).toFixed(4));
        pt.requestCount += b.requestCount;

        mixUncachedIn += bd.billableInputTokens;
        mixCachedIn += bd.cachedInputTokens;
        mixOut += bd.outputTokens;
        mixThink += bd.thinkingTokens;
        mixInUsd += inUsd;
        mixCachedInUsd += cacheInUsd;
        mixOutUsd += outUsd;
        mixThinkUsd += thinkUsd;
        mixTotalUsd += totalUsd;
        mixCacheSavings += bd.cacheSavingsUsd;
        mixDowngradeSavings += downgradeSaved;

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
        mRec.cacheSavingsUsd += bd.cacheSavingsUsd;
        modelAgg.set(resolvedModel, mRec);

        const surf = b.clientSurface || 'antigravity';
        const sRec = surfaceAgg.get(surf) ?? { requestCount: 0, totalTokens: 0, totalUsd: 0 };
        sRec.requestCount += b.requestCount;
        sRec.totalTokens += totalTok;
        sRec.totalUsd += totalUsd;
        surfaceAgg.set(surf, sRec);
      } else if (previousKeySet.has(b.usageDate)) {
        const pt = prevDailyMap.get(b.usageDate)!;
        pt.totalUsd = Number((pt.totalUsd + totalUsd).toFixed(4));
        pt.requestCount += b.requestCount;
        pt.totalTokens += totalTok;
        prevSpendUsd += totalUsd;
        prevRequestCount += b.requestCount;
        prevCacheSavingsUsd += bd.cacheSavingsUsd;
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

    const allPolicies = await services.repo.listBudgetPolicies();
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

    let activeUsersAlertCount = 0;
    let activeUsersDowngradedCount = 0;
    let activeUsersBlockedCount = 0;

    const topUsers: RankedScopeSummary[] = activeScopedUsers
      .map((u) => {
        const sqlAgg = sqlRollup.monthlyByUser.get(u.userId);
        const bqAgg = bqRollup.monthlyByUser.get(u.userId);
        const mtdMicro = Math.max(sqlAgg?.spendMicroUsd ?? 0, bqAgg?.spendMicroUsd ?? 0);
        const dailyMicro = Math.max(
          sqlRollup.dailyByUser.get(u.userId) ?? 0,
          bqRollup.dailyByUser.get(u.userId) ?? 0,
        );
        const mtdUsd = microUsdToUsd(mtdMicro);
        const winUsd = userWindowSpend.get(u.userId)?.spendUsd ?? 0;
        const pol = policyByUserId.get(u.userId) ?? makeFallbackPolicy('user', u.userId);
        const userMetrics = buildMetrics({
          policy: pol,
          agg:
            sqlAgg || bqAgg
              ? {
                  spendMicroUsd: mtdMicro,
                  requestCount: Math.max(sqlAgg?.requestCount ?? 0, bqAgg?.requestCount ?? 0),
                  downgradedCount: Math.max(sqlAgg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0),
                  blockedCount: Math.max(sqlAgg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0),
                }
              : undefined,
          dailyMicroUsd: dailyMicro,
          inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('user_monthly', u.userId, now),
          now,
        });
        const { effectiveStatus } = computeEffectiveUserStatus({
          userMetrics,
          teamMetrics: teamById.get(u.teamId),
          buMetrics: buById.get(u.buId),
          orgMetrics: orgById.get(u.orgId),
        });
        if (effectiveStatus === 'alert') activeUsersAlertCount += 1;
        else if (effectiveStatus === 'downgraded') {
          activeUsersDowngradedCount += 1;
          currentGuardrailedUsers.add(u.userId);
        } else if (effectiveStatus === 'blocked') {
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
          status: effectiveStatus as RankedScopeSummary['status'],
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

    // Honest 7-day Cloud Billing Reconciliation (org-wide only; surfaces QUERY_FAILED distinctly from NOT_CONFIGURED)
    const last7 = dailySeries.slice(-7).reverse();

    let reconciliationStatus: ReconciliationStatus;
    let avgAbsDriftPct = 0;
    let avgSignedDriftPct: number | null = null;
    let reconciliationRows: BillingReconciliationRow[];

    if (effectiveScopeType !== 'org') {
      reconciliationStatus = 'NOT_CONFIGURED';
      reconciliationRows = [];
    } else if (billingQueryError) {
      reconciliationStatus = 'QUERY_FAILED';
      reconciliationRows = last7.map((pt) => ({
        usageDate: pt.date,
        gatewayEstimatedUsd: Number(pt.totalUsd.toFixed(2)),
        gcpBilledNetUsd: null,
        varianceUsd: null,
        variancePct: null,
        status: 'QUERY_FAILED',
      }));
    } else if (!billingExportTable || !billingMap) {
      reconciliationStatus = 'NOT_CONFIGURED';
      reconciliationRows = last7.map((pt) => ({
        usageDate: pt.date,
        gatewayEstimatedUsd: Number(pt.totalUsd.toFixed(2)),
        gcpBilledNetUsd: null,
        varianceUsd: null,
        variancePct: null,
        status: 'PENDING_BILLING_EXPORT',
      }));
    } else {
      reconciliationRows = last7.map((pt) => {
        const estimated = Number(pt.totalUsd.toFixed(4));
        const billedRaw = billingMap.get(pt.date);

        if (billedRaw === undefined) {
          const isRecentLag = pt.date === todayKey || pt.date === yesterdayKey;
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

    // Executive EOM Forecast using fractional elapsed days
    const daysInMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
    const elapsedDaysFrac = Math.max(
      0.5,
      (now.getTime() - Date.parse(monthStartIso)) / 86_400_000,
    );
    const avgDailyBurnUsd = effectiveMonthlySpendUsd / elapsedDaysFrac;
    const projectedMonthEndUsd = Number((avgDailyBurnUsd * daysInMonth).toFixed(2));
    const projectScopeCrossingDate = (thresholdPct: number): string | null => {
      if (scopeMonthlyUncapped || scopeMonthlyLimitUsd <= 0 || avgDailyBurnUsd <= 0) return null;
      const targetUsd = (scopeMonthlyLimitUsd * thresholdPct) / 100;
      if (effectiveMonthlySpendUsd >= targetUsd) return todayKey;
      const daysUntil = Math.ceil((targetUsd - effectiveMonthlySpendUsd) / avgDailyBurnUsd);
      const crossDay = td + daysUntil;
      if (crossDay > daysInMonth) return null;
      return getUtcDateKey(new Date(Date.UTC(ty, tm - 1, crossDay)));
    };

    const resolvedScopeId = effectiveScopeId ?? primaryOrg?.orgId ?? 'org-enterprise';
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
        nearCapCount: activeUsersAlertCount,
        pendingTopupsCount: pendingTopups.length,
        cacheSavingsUsd: Number(totalCacheSavingsMtd.toFixed(2)),
        cacheHitRatePct,
        totalRequestsMonth,
        reconciliationStatus,
        reconciliationDriftPct: avgAbsDriftPct,
        reconciliationDriftPctSigned: avgSignedDriftPct,
        reconciliationError: billingQueryError,
        projectedMonthEndUsd,
        projectedDowngradeDate: projectScopeCrossingDate(scopeDowngradePct),
        projectedHardStopDate: projectScopeCrossingDate(scopeHardStopPct),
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
    };

    return response;
  });
}
