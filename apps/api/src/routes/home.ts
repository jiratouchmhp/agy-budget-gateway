import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  FORECAST_HISTORY_DAYS,
  ScopeTypeSchema,
  addDaysToDateKey,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeSpendConcentration,
  computeUsageCost,
  computeUtilizationPct,
  forecastMonthEnd,
  generateFinOpsRecommendations,
  getBillingMonthBounds,
  getDefaultModelPricing,
  pickCheapestEconomyModel,
  resolveModelAlias,
  type BudgetEnforcementMode,
  type BudgetStatus,
  type HomeChangeDriver,
  type HomeSummaryResponse,
  type ScopeType,
  type WhatIfBaseline,
} from '@agy/shared';
import {
  getLocalMidnightIsoInTz,
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { fetchUnifiedTelemetry, longContextUse, resolveUsageWindow } from '../services/telemetryAggregator.js';
import { buildTopNonOverlappingSavings, describeModelUse, type ModelUse } from '../services/homeSavings.js';
import { isInternalPreFlightProbe } from './analytics.js';
import {
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  resolveReportScope,
  type AppServices,
} from './context.js';

const HomeQuerySchema = z.object({
  scopeType: ScopeTypeSchema.optional(),
  scopeId: z.string().trim().min(1).max(128).optional(),
  month: z
    .string()
    .trim()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Must be YYYY-MM')
    .optional(),
});

/**
 * Lightweight single-pass summary endpoint powering `/home` so 1,200+ user orgs settle well under
 * 3 seconds without running duplicate telemetry scans, attribution scans, or per-user rollups.
 * Uses the exact same `@agy/shared` cost, forecast, concentration, and What-If engines as all other screens.
 */
export function registerHomeRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/api/v1/home', async (req, reply) => {
    const query = parseOrReply(HomeQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers do not have access to the organization Home view',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(
      opsSettings.billingCycleStartDay ?? 1,
    );
    const cacheTargetPct = opsSettings.cacheTargetPct ?? 70;
    const currentBillingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
    const { monthStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

    const {
      todayKey,
      dayKeys,
      previousKeys,
      previousSinceIso,
      rangeStartDate,
      rangeEndDate,
      sinceIso,
      untilIso,
    } = resolveUsageWindow({ range: 'mtd', month: query.month }, now, timeZone, billingCycleStartDay);

    const isPastMonth = Boolean(query.month && query.month !== currentBillingMonth);
    const billingMonth = query.month ?? currentBillingMonth;
    const {
      startDate: monthStartDate,
      nextStartDate: nextMonthStartDate,
      days: daysInMonth,
    } = getBillingMonthBounds(billingMonth, billingCycleStartDay);
    const forecastSinceIso = getLocalMidnightIsoInTz(
      addDaysToDateKey(todayKey, -FORECAST_HISTORY_DAYS),
      timeZone,
    );
    const fetchSinceIso = isPastMonth
      ? [sinceIso, previousSinceIso].sort()[0]
      : [sinceIso, previousSinceIso, monthStartIso, forecastSinceIso].sort()[0];
    const fetchUntilIso = isPastMonth ? untilIso : undefined;
    const sevenDaysAgoDate = addDaysToDateKey(todayKey, -6);

    const [orgs, bus, teams, allUsers, catalog] = await Promise.all([
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listUsers(),
      services.repo.listModels(),
    ]);

    const activeUsers = allUsers.filter((u) => u.status === 'active');
    const primaryOrg = orgs[0];
    const orgById = new Map(orgs.map((o) => [o.orgId, o]));
    const buById = new Map(bus.map((b) => [b.buId, b]));
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const userById = new Map(allUsers.map((u) => [u.userId, u]));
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
                : (activeUsers[0]?.userId ?? ''),
      },
      {
        widerThanTeam: 'narrow',
        messages: {
          otherTeam: 'Team managers can only view their own team',
          personOutsideTeam: 'Team managers can only view members of their own team',
          otherUnit: 'BU admins can only view their own unit',
          teamOutsideUnit: 'BU admins can only view teams in their own unit',
          personOutsideUnit: 'BU admins can only view people in their own unit',
        },
      },
    );
    if (!scope.allowed) {
      return reply.code(403).send({ error: scope.error, code: scope.code });
    }
    const { scopeType } = scope;
    let { scopeId } = scope;

    let scopeName = scopeId;
    if (scopeType === 'org') {
      const node = orgById.get(scopeId) ?? primaryOrg;
      if (node) {
        scopeId = node.orgId;
        scopeName = node.name;
      }
    } else if (scopeType === 'bu') {
      const node = buById.get(scopeId);
      if (!node) return reply.code(404).send({ error: 'Unit not found', code: 'NOT_FOUND' });
      scopeName = node.name;
    } else if (scopeType === 'team') {
      const node = teamById.get(scopeId);
      if (!node) return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      scopeName = node.name;
    } else {
      const node = userById.get(scopeId);
      if (!node) return reply.code(404).send({ error: 'Person not found', code: 'NOT_FOUND' });
      scopeName = node.displayName;
    }

    const scopedAllUsers = allUsers.filter((u) => {
      if (scopeType === 'user') return u.userId === scopeId;
      if (scopeType === 'team') return u.teamId === scopeId;
      if (scopeType === 'bu') return u.buId === scopeId;
      return true;
    });
    const scopedActiveUsers = scopedAllUsers.filter((u) => u.status === 'active');
    const scopedActiveIds = new Set(scopedActiveUsers.map((u) => u.userId));

    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
    };
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;
    const allowOrgWideLitellm =
      scopeType === 'org' && (!authUser || authUser.role !== 'team_manager');
    const childScopeType: ScopeType =
      scopeType === 'org' ? 'bu' : scopeType === 'bu' ? 'team' : 'user';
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
    const sevenDaysSinceIso = getLocalMidnightIsoInTz(sevenDaysAgoDate, timeZone);
    const userSinceIso = isPastMonth ? sinceIso : [sinceIso, sevenDaysSinceIso].sort()[0];
    const previousStartDate = previousKeys[0] ?? rangeStartDate;
    const previousEndDate = previousKeys[previousKeys.length - 1] ?? rangeEndDate;

    const [policy, bqHome, bqDirect, unified, signalRows] = await Promise.all([
      services.repo.getBudgetPolicy(scopeType, scopeId),
      useBigQuery
        ? services.bqTelemetry.getHomeSummaryAggregates({
            filter: { ...bucketFilter, sinceIso: fetchSinceIso, untilIso: fetchUntilIso },
            timeZone,
            childScopeType: scopeType === 'user' ? null : childScopeType,
            rangeStartDate,
            rangeEndDate,
            previousStartDate,
            previousEndDate,
            userSinceIso,
            sevenDaysAgoDate,
            isPastMonth,
          })
        : Promise.resolve(null),
      useBigQuery && (vertexDirectTable || vertexAuditTable)
        ? services.bqTelemetry
            .getDirectVertexPaygBuckets({
              sinceIso: fetchSinceIso,
              untilIso: fetchUntilIso,
              includeHourly: false,
              timeZone,
              vertexDirectTable,
              vertexAuditTable,
              users: scopedAllUsers,
              primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
              catalogById,
              filter: bucketFilter,
            })
            .catch(() => ({ buckets: [] }))
        : Promise.resolve({ buckets: [] }),
      !useBigQuery
        ? fetchUnifiedTelemetry({
            services,
            opsSettings,
            users: scopedAllUsers,
            catalog,
            primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
            source: 'all',
            windowKeys: dayKeys,
            fetchSinceIso,
            fetchUntilIso,
            includeHeatmap: false,
            includeHourly: false,
            hourlySinceIso: sinceIso,
            filter: bucketFilter,
            providerFilter: 'all',
            allowOrgWideLitellm,
            now,
          })
        : Promise.resolve(null),
      useBigQuery
        ? services.bqTelemetry
            .getEfficiencyAndFrictionSignals({ ...bucketFilter, sinceIso, untilIso })
            .catch(() => [])
        : services.repo.getEfficiencyAndFrictionSignals({ ...bucketFilter, sinceIso, untilIso }),
    ]);

    let buckets = unified
      ? unified.activeBuckets
      : [
          ...(bqHome?.dailyModelBuckets ?? []).map((b) => ({
            ...b,
            orgId: '',
            buId: '',
            teamId: '',
            userId: '',
          })),
          ...bqDirect.buckets,
        ];
    if (
      useBigQuery &&
      (bqHome?.dailyModelBuckets.length ?? 0) === 0 &&
      allowOrgWideLitellm &&
      services.litellmClient.isRemote
    ) {
      const litellmFallback = await services.litellmClient
        .getNativeDailyActivityBuckets({
          startDate: dayKeys[0] ?? todayKey,
          endDate: todayKey,
          primaryOrgId: primaryOrg?.orgId ?? 'org-enterprise',
        })
        .catch(() => ({ buckets: [] }));
      if (litellmFallback.buckets.length > 0) {
        buckets = [
          ...litellmFallback.buckets.map((b) => ({
            ...b,
            hasSettledCost: b.hasSettledCost ?? b.estimatedUsd > 0,
          })),
          ...bqDirect.buckets,
        ];
      }
    }

    const resolvedPolicy = policy ?? makeFallbackPolicy(scopeType, scopeId);
    const monthlyUncapped = Boolean(resolvedPolicy.monthlyUncapped);
    const effectiveLimitUsd = monthlyUncapped
      ? null
      : computeEffectiveLimitUsd(resolvedPolicy, now);
    const enforcementMode: BudgetEnforcementMode = resolvedPolicy.enforcementMode ?? 'enforce';

    const prevKeySet = new Set(previousKeys);
    const dailySpendMap = new Map<string, number>();
    for (const dk of dayKeys) dailySpendMap.set(dk, 0);
    const previousByDay = new Map(previousKeys.map((dk) => [dk, 0]));
    const dayDetails = new Map(
      dayKeys.map((dk) => [dk, { savedUsd: 0, requestCount: 0, people: new Set<string>() }]),
    );
    let totalSavedUsd = 0;

    const spendByDayForForecast = new Map<string, number>();
    let totalUsd = 0;
    let totalRequests = 0;
    let totalInputTokens = 0;
    let totalCachedTokens = 0;
    let totalOutputCostUsd = 0;
    let totalThinkingCostUsd = 0;
    let prevTotalUsd = 0;

    const activeMonthUserIds = new Set<string>();
    const active7dUserIds = new Set<string>();
    const userSpendMap = new Map<string, number>();

    const curChildMap = new Map<string, { label: string; usd: number }>();
    const prevChildMap = new Map<string, number>();
    const curModelDriverMap = new Map<string, { label: string; usd: number }>();
    const prevModelDriverMap = new Map<string, number>();

    if (bqHome) {
      for (const row of bqHome.childSpend) {
        if (row.period === 'previous') {
          prevChildMap.set(row.childId, (prevChildMap.get(row.childId) ?? 0) + row.usd);
        } else {
          const existing = curChildMap.get(row.childId);
          if (existing) {
            existing.usd += row.usd;
          } else {
            const label =
              childScopeType === 'bu'
                ? (buById.get(row.childId)?.name ?? row.childId)
                : childScopeType === 'team'
                  ? (teamById.get(row.childId)?.name ?? row.childId)
                  : (userById.get(row.childId)?.displayName ?? row.childId);
            curChildMap.set(row.childId, { label, usd: row.usd });
          }
        }
      }
      for (const row of bqHome.userSummary) {
        if (!scopedActiveIds.has(row.userId)) continue;
        if (row.hadMonthEvent) {
          activeMonthUserIds.add(row.userId);
          userSpendMap.set(row.userId, (userSpendMap.get(row.userId) ?? 0) + row.monthSpendUsd);
        }
        if (row.had7dEvent) {
          active7dUserIds.add(row.userId);
        }
      }
    }

    const modelAgg = new Map<string, ModelUse>();

    for (const b of buckets) {
      if (isInternalPreFlightProbe(b)) continue;
      const calc = computeUsageCost(b, catalogById);

      spendByDayForForecast.set(
        b.usageDate,
        (spendByDayForForecast.get(b.usageDate) ?? 0) + calc.totalUsd,
      );

      if (!isPastMonth && b.usageDate >= sevenDaysAgoDate && b.usageDate <= todayKey) {
        if (b.userId && scopedActiveIds.has(b.userId)) {
          active7dUserIds.add(b.userId);
        }
      }

      const childKey =
        childScopeType === 'bu' ? b.buId : childScopeType === 'team' ? b.teamId : b.userId;

      if (prevKeySet.has(b.usageDate)) {
        prevTotalUsd += calc.totalUsd;
        previousByDay.set(b.usageDate, (previousByDay.get(b.usageDate) ?? 0) + calc.totalUsd);
        if (childKey) {
          prevChildMap.set(childKey, (prevChildMap.get(childKey) ?? 0) + calc.totalUsd);
        }
        prevModelDriverMap.set(
          calc.resolvedModel,
          (prevModelDriverMap.get(calc.resolvedModel) ?? 0) + calc.totalUsd,
        );
      }

      if (b.usageDate < rangeStartDate || b.usageDate > rangeEndDate) continue;

      totalUsd += calc.totalUsd;
      totalRequests += b.requestCount;
      totalInputTokens += calc.totalInputTokens;
      totalCachedTokens += calc.cachedInputTokens;
      totalOutputCostUsd += calc.outputCostUsd;
      totalThinkingCostUsd += calc.thinkingCostUsd;
      dailySpendMap.set(b.usageDate, (dailySpendMap.get(b.usageDate) ?? 0) + calc.totalUsd);

      const savedUsd = calc.cacheSavingsUsd + calc.downgradeSavingsUsd;
      totalSavedUsd += savedUsd;
      const day = dayDetails.get(b.usageDate);
      if (day) {
        day.savedUsd += savedUsd;
        day.requestCount += b.requestCount;
        if (b.userId && scopedActiveIds.has(b.userId)) day.people.add(b.userId);
      }

      if (b.userId && scopedActiveIds.has(b.userId)) {
        activeMonthUserIds.add(b.userId);
        userSpendMap.set(b.userId, (userSpendMap.get(b.userId) ?? 0) + calc.totalUsd);
      }

      if (childKey) {
        const existing = curChildMap.get(childKey);
        if (existing) {
          existing.usd += calc.totalUsd;
        } else {
          const label =
            childScopeType === 'bu'
              ? (buById.get(childKey)?.name ?? childKey)
              : childScopeType === 'team'
                ? (teamById.get(childKey)?.name ?? childKey)
                : (userById.get(childKey)?.displayName ?? b.userEmail ?? childKey);
          curChildMap.set(childKey, { label, usd: calc.totalUsd });
        }
      }

      const m = modelAgg.get(calc.resolvedModel) ?? {
        requestCount: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        inputCostUsd: 0,
        cachedInputCostUsd: 0,
        outputCostUsd: 0,
        thinkingCostUsd: 0,
        totalUsd: 0,
      };
      m.requestCount += b.requestCount;
      m.uncachedInputTokens += calc.uncachedInputTokens;
      m.cachedInputTokens += calc.cachedInputTokens;
      m.outputTokens += calc.outputTokens;
      m.thinkingTokens += calc.thinkingTokens;
      m.inputCostUsd += calc.inputCostUsd;
      m.cachedInputCostUsd += calc.cachedInputCostUsd;
      m.outputCostUsd += calc.outputCostUsd;
      m.thinkingCostUsd += calc.thinkingCostUsd;
      m.totalUsd += calc.totalUsd;
      modelAgg.set(calc.resolvedModel, m);

      const mLabel =
        catalogById.get(calc.resolvedModel)?.displayName ??
        getDefaultModelPricing(calc.resolvedModel)?.displayName ??
        calc.resolvedModel;
      const prevM = curModelDriverMap.get(calc.resolvedModel);
      if (prevM) prevM.usd += calc.totalUsd;
      else curModelDriverMap.set(calc.resolvedModel, { label: mLabel, usd: calc.totalUsd });
    }

    // Build top 3 changes sorted by largest absolute delta so falls are always included.
    const useModelDrivers = scopeType === 'user';
    const curDriverMap = useModelDrivers ? curModelDriverMap : curChildMap;
    const prevDriverMap = useModelDrivers ? prevModelDriverMap : prevChildMap;
    const allDriverIds = new Set<string>([...curDriverMap.keys(), ...prevDriverMap.keys()]);
    const topDrivers: HomeChangeDriver[] = [];
    for (const id of allDriverIds) {
      const currentUsd = curDriverMap.get(id)?.usd ?? 0;
      const previousUsd = prevDriverMap.get(id) ?? 0;
      const deltaUsd = currentUsd - previousUsd;
      if (Math.abs(deltaUsd) < 0.01) continue;
      let label = curDriverMap.get(id)?.label;
      if (!label) {
        if (useModelDrivers) {
          label =
            catalogById.get(id)?.displayName ??
            getDefaultModelPricing(id)?.displayName ??
            id;
        } else if (childScopeType === 'bu') {
          label = buById.get(id)?.name ?? id;
        } else if (childScopeType === 'team') {
          label = teamById.get(id)?.name ?? id;
        } else {
          label = userById.get(id)?.displayName ?? id;
        }
      }
      topDrivers.push({
        id,
        label,
        currentUsd: Number(currentUsd.toFixed(4)),
        previousUsd: Number(previousUsd.toFixed(4)),
        deltaUsd: Number(deltaUsd.toFixed(4)),
      });
    }
    topDrivers.sort((a, b) => Math.abs(b.deltaUsd) - Math.abs(a.deltaUsd) || b.currentUsd - a.currentUsd);

    // Long-context cliff signals for Savings you can take
    let longContextCliffRequests = 0;
    let longContextCliffUsd = 0;
    const cliffByModel = new Map<string, { reqs: number; usd: number }>();
    for (const sig of signalRows) {
      const served = (sig.servedModel || '').trim().toLowerCase();
      if (served.startsWith('__agy_probe_')) continue;
      const resolved = resolveModelAlias(sig.servedModel);
      const pricing = catalogById.get(resolved) ?? getDefaultModelPricing(resolved);
      const { requests, costUsd } = longContextUse(sig, pricing);
      if (requests > 0) {
        longContextCliffRequests += requests;
        longContextCliffUsd += costUsd;
        const prev = cliffByModel.get(resolved) ?? { reqs: 0, usd: 0 };
        prev.reqs += requests;
        prev.usd += costUsd;
        cliffByModel.set(resolved, prev);
      }
    }

    const { modelEfficiency, whatIfModels, missedCacheUsd: totalMissedCacheUsd } = describeModelUse({
      modelAgg,
      cliffByModel,
      catalogById,
      cacheTargetPct,
      totalRequests,
      totalUsd,
    });

    const periodDays = Math.max(1, dayKeys.length);
    const monthlyMultiplier = isPastMonth ? 1 : Number((30 / periodDays).toFixed(3));
    const cacheHitRatePct =
      totalInputTokens > 0 ? Number(((totalCachedTokens / totalInputTokens) * 100).toFixed(1)) : 0;
    const outPlusThinkTotal = totalOutputCostUsd + totalThinkingCostUsd;
    const thinkingCostSharePct =
      outPlusThinkTotal > 0
        ? Number(((totalThinkingCostUsd / outPlusThinkTotal) * 100).toFixed(1))
        : 0;

    const recommendations = generateFinOpsRecommendations({
      scopeType,
      scopeId,
      scopeName,
      monthlyMultiplier,
      cacheTargetPct,
      totalUsd,
      totalRequests,
      cacheHitRatePct,
      missedCacheOpportunityUsd: totalMissedCacheUsd,
      thinkingTaxUsd: totalThinkingCostUsd,
      thinkingCostSharePct,
      longContextCliffRequests,
      longContextCliffUsd,
      modelEfficiency,
      runawayBursts: [],
      underUtilizedScopes: [],
      chronicTopUpScopes: [],
      idlePhase1KeysCount: 0,
      displayCurrency: opsSettings.displayCurrency ?? 'USD',
      exchangeRateToUsd: opsSettings.exchangeRateToUsd ?? 1,
      models: catalog,
      defaultDowngradeModelId: opsSettings.defaultDowngradeModelId ?? null,
    });

    const defaultEconomyPick = pickCheapestEconomyModel(catalog);
    const configuredDowngradeId = opsSettings.defaultDowngradeModelId
      ? resolveModelAlias(opsSettings.defaultDowngradeModelId)
      : null;
    const targetEconomyModels = catalog
      .filter((m) => {
        if (!m.enabled || (m.lifecycleStatus ?? 'active') !== 'active') return false;
        if (m.tier === 'flash' || m.tier === 'flash_lite') return true;
        if (defaultEconomyPick && m.modelId === defaultEconomyPick.modelId) return true;
        if (
          configuredDowngradeId &&
          (m.modelId === opsSettings.defaultDowngradeModelId ||
            resolveModelAlias(m.modelId) === configuredDowngradeId)
        ) {
          return true;
        }
        return false;
      })
      .sort((a, b) => a.outputUsdPer1m - b.outputUsdPer1m || a.inputUsdPer1m - b.inputUsdPer1m)
      .map((m) => ({
        modelId: m.modelId,
        displayName: m.displayName,
        inputUsdPer1m: m.inputUsdPer1m,
        cachedInputUsdPer1m: m.cachedInputUsdPer1m,
        outputUsdPer1m: m.outputUsdPer1m,
        thinkingOutputUsdPer1m:
          m.thinkingOutputUsdPer1m > 0 ? m.thinkingOutputUsdPer1m : m.outputUsdPer1m,
      }));

    const activeUserSpends = Array.from(userSpendMap.values()).filter((v) => v > 0);
    const concentration = computeSpendConcentration(activeUserSpends);
    const whatIfBaseline: WhatIfBaseline = {
      periodDays,
      monthlyMultiplier,
      currentMonthlyRunRateUsd: Number((totalUsd * monthlyMultiplier).toFixed(2)),
      currentCacheHitRatePct: cacheHitRatePct,
      currentThinkingCostUsd: Number((totalThinkingCostUsd * monthlyMultiplier).toFixed(2)),
      currentFrontierUsd: Number(
        (
          modelEfficiency
            .filter((m) => m.tier === 'frontier' || m.tier === 'pro')
            .reduce((s, m) => s + m.totalUsd, 0) * monthlyMultiplier
        ).toFixed(2),
      ),
      activeUsersCount: activeMonthUserIds.size,
      activeUserMonthlySpendsUsd: activeUserSpends
        .map((v) => Number((v * monthlyMultiplier).toFixed(2)))
        .sort((a, b) => b - a),
      models: whatIfModels,
      targetEconomyModels,
    };

    const savings = buildTopNonOverlappingSavings({
      recommendations,
      modelEfficiency,
      whatIfBaseline,
      cacheTargetPct,
    });

    const daysElapsed = isPastMonth
      ? daysInMonth
      : Math.max(
          1,
          Math.min(
            daysInMonth,
            Math.round((Date.parse(todayKey) - Date.parse(monthStartDate)) / 86_400_000) + 1,
          ),
        );

    const monthEnd = forecastMonthEnd({
      dailySpend: Array.from(spendByDayForForecast, ([date, spendUsd]) => ({ date, spendUsd })),
      todayKey,
      monthStartDate,
      nextMonthStartDate,
      monthToDateUsd: totalUsd,
      monthlyCapUsd: monthlyUncapped ? null : effectiveLimitUsd,
      downgradePct: resolvedPolicy.downgradePct,
      hardStopPct: resolvedPolicy.hardStopPct,
    });

    let historyDaysWithSpend = 0;
    for (const [date, usd] of spendByDayForForecast.entries()) {
      if (date < todayKey && usd > 0) historyDaysWithSpend += 1;
    }

    const utilPct =
      !monthlyUncapped && effectiveLimitUsd !== null
        ? computeUtilizationPct(totalUsd, effectiveLimitUsd, false)
        : 0;
    const budgetStatus: BudgetStatus = computeBudgetStatus(utilPct, resolvedPolicy);

    const activeUsersMonthCount = activeMonthUserIds.size;
    const activeUsers7dCount = isPastMonth ? activeUsersMonthCount : active7dUserIds.size;
    const rawAvgPerActive = activeUsersMonthCount > 0 ? totalUsd / activeUsersMonthCount : 0;
    const avgSpendPerActiveUserUsd =
      rawAvgPerActive > 0 && rawAvgPerActive < 0.1
        ? Number(rawAvgPerActive.toFixed(4))
        : Number(rawAvgPerActive.toFixed(2));

    const response: HomeSummaryResponse = {
      generatedAt: now.toISOString(),
      timezone: timeZone,
      billingMonth,
      billingCycleStartDay,
      isPastMonth,
      scope: {
        scopeType,
        scopeId,
        scopeName,
        effectiveLimitUsd,
        monthlyUncapped,
        enforcementMode,
        budgetStatus,
        downgradePct: resolvedPolicy.downgradePct,
        hardStopPct: resolvedPolicy.hardStopPct,
      },
      spend: {
        totalUsd: Number(totalUsd.toFixed(6)),
        requestCount: totalRequests,
      },
      forecast: {
        daysElapsed,
        daysInMonth,
        historyDaysWithSpend,
        projectedEndUsd: monthEnd.projectedEomUsd,
        likelyLowUsd: monthEnd.p10EomUsd,
        likelyHighUsd: monthEnd.p90EomUsd,
        projectedCapDate: monthEnd.projectedHardStopDate,
        projectedDowngradeDate: monthEnd.projectedDowngradeDate,
      },
      dailySeries: dayKeys.map((date) => {
        const directPeople = dayDetails.get(date)?.people;
        const bqIds = bqHome?.dailyActiveUserIds?.get(date);
        let activeUsersForDay: number;
        if (bqHome && bqIds && bqIds.size > 0) {
          const union = new Set<string>();
          for (const id of bqIds) {
            if (scopedActiveIds.has(id)) union.add(id);
          }
          if (directPeople) {
            for (const id of directPeople) union.add(id);
          }
          activeUsersForDay = Math.max(union.size, bqHome.dailyActiveUsers.get(date) ?? 0);
        } else if (bqHome) {
          const bqCount = bqHome.dailyActiveUsers.get(date) ?? 0;
          const directCount = directPeople?.size ?? 0;
          activeUsersForDay = bqCount > 0 ? Math.max(bqCount, directCount) : directCount;
        } else {
          activeUsersForDay = directPeople?.size ?? 0;
        }
        return {
          date,
          totalUsd: Number((dailySpendMap.get(date) ?? 0).toFixed(6)),
          savedUsd: Number((dayDetails.get(date)?.savedUsd ?? 0).toFixed(6)),
          requestCount: dayDetails.get(date)?.requestCount ?? 0,
          activeUsers: activeUsersForDay,
        };
      }),
      previousDays: Array.from(previousByDay, ([date, usd]) => ({ date, totalUsd: Number(usd.toFixed(6)) })),
      saved: {
        totalUsd: Number(totalSavedUsd.toFixed(6)),
        listUsd: Number((totalUsd + totalSavedUsd).toFixed(6)),
      },
      models: modelEfficiency
        .filter((m) => m.totalUsd > 0)
        .map(({ modelId, displayName, provider, totalUsd: usd }) => ({ modelId, displayName, provider, totalUsd: usd })),
      cache: { hitRatePct: cacheHitRatePct, targetPct: cacheTargetPct },
      changes: {
        totalDeltaUsd: Number((totalUsd - prevTotalUsd).toFixed(4)),
        previousPeriodUsd: Number(prevTotalUsd.toFixed(4)),
        topDrivers: topDrivers.slice(0, 3),
      },
      savings,
      adoption: {
        provisionedUsersCount: scopedActiveUsers.length,
        activeUsers7dCount,
        activeUsersMonthCount,
        avgSpendPerActiveUserUsd,
        top10PctSpendShare: concentration.top10PctSpendShare,
      },
    };

    return response;
  });
}
