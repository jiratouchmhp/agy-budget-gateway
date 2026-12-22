import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  FORECAST_HISTORY_DAYS,
  ScopeTypeSchema,
  addDaysToDateKey,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeMissedCacheOpportunityUsd,
  computeSpendConcentration,
  computeUsageCost,
  computeUtilizationPct,
  forecastMonthEnd,
  generateFinOpsRecommendations,
  getBillingMonthBounds,
  getDefaultModelPricing,
  resolveModelAlias,
  simulateWhatIfScenario,
  type BudgetEnforcementMode,
  type BudgetStatus,
  type FinOpsRecommendation,
  type ModelCatalogEntry,
  type ModelEfficiencyRow,
  type ModelProvider,
  type ScopeType,
  type WhatIfBaseline,
  type WhatIfModelBaseline,
} from '@agy/shared';
import type { UsageAnalyticsBucketRow } from '../db/repository.js';
import {
  getLocalMidnightIsoInTz,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import { resolveUsageWindow } from '../services/telemetryAggregator.js';
import {
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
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

function isInternalProbe(
  b: Pick<UsageAnalyticsBucketRow, 'servedModel' | 'requestedModel' | 'clientSurface'>,
): boolean {
  const served = (b.servedModel || '').trim().toLowerCase();
  const requested = (b.requestedModel || '').trim().toLowerCase();
  const surface = (b.clientSurface || '').trim().toLowerCase();
  return (
    served.startsWith('__agy_probe_') ||
    requested.startsWith('__agy_probe_') ||
    surface === 'ops-model-preflight'
  );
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
  if (lower.includes('azure')) return 'azure_openai';
  if (lower.includes('gpt') || lower.includes('o1') || lower.includes('o3')) return 'openai';
  if (lower.includes('grok')) return 'xai';
  return 'google';
}

export interface HomeSavingsOpportunity {
  id: string;
  label: string;
  monthlyUsd: number;
}

export interface HomeChangeDriver {
  id: string;
  label: string;
  currentUsd: number;
  previousUsd: number;
  deltaUsd: number;
}

export interface HomeSummaryResponse {
  generatedAt: string;
  timezone: string;
  billingMonth: string;
  billingCycleStartDay: number;
  isPastMonth: boolean;
  scope: {
    scopeType: ScopeType;
    scopeId: string;
    scopeName: string;
    effectiveLimitUsd: number | null;
    monthlyUncapped: boolean;
    enforcementMode: BudgetEnforcementMode;
    budgetStatus: BudgetStatus;
    downgradePct: number;
    hardStopPct: number;
  };
  spend: {
    totalUsd: number;
    requestCount: number;
  };
  forecast: {
    daysElapsed: number;
    daysInMonth: number;
    historyDaysWithSpend: number;
    projectedEndUsd: number;
    likelyLowUsd: number;
    likelyHighUsd: number;
    projectedCapDate: string | null;
    projectedDowngradeDate: string | null;
  };
  dailySeries: Array<{ date: string; totalUsd: number }>;
  changes: {
    totalDeltaUsd: number;
    previousPeriodUsd: number;
    topDrivers: HomeChangeDriver[];
  };
  savings: {
    totalMonthlyUsd: number;
    items: HomeSavingsOpportunity[];
  };
  adoption: {
    provisionedUsersCount: number;
    activeUsers7dCount: number;
    activeUsersMonthCount: number;
    avgSpendPerActiveUserUsd: number;
    top10PctSpendShare: number;
  };
}

function buildTopNonOverlappingSavings(params: {
  recommendations: readonly FinOpsRecommendation[];
  modelEfficiency: readonly ModelEfficiencyRow[];
  whatIfBaseline: WhatIfBaseline;
  cacheHitRatePct: number;
  cacheTargetPct: number;
}): { totalMonthlyUsd: number; items: HomeSavingsOpportunity[] } {
  const candidates = params.recommendations.filter(
    (r): r is FinOpsRecommendation & { estimatedMonthlySavingsUsd: number } =>
      typeof r.estimatedMonthlySavingsUsd === 'number' && r.estimatedMonthlySavingsUsd >= 1,
  );
  if (candidates.length === 0) {
    return { totalMonthlyUsd: 0, items: [] };
  }

  const seen = new Set<string>();
  const picked: Array<FinOpsRecommendation & { estimatedMonthlySavingsUsd: number }> = [];
  for (const rec of [...candidates].sort(
    (a, b) => b.estimatedMonthlySavingsUsd - a.estimatedMonthlySavingsUsd,
  )) {
    if (seen.has(rec.category)) continue;
    seen.add(rec.category);
    picked.push(rec);
    if (picked.length === 2) break;
  }

  const labelFor = (rec: FinOpsRecommendation): string => {
    switch (rec.category) {
      case 'prompt_cache':
        return `Raise cache hits from ${Math.round(params.cacheHitRatePct)}% to ${params.cacheTargetPct}%`;
      case 'long_context':
        return 'Trim prompts past the long-context price step';
      case 'thinking_tax':
        return 'Use medium reasoning for routine edits';
      case 'model_routing': {
        const heavy = params.modelEfficiency.find(
          (m) => m.tier === 'frontier' || m.tier === 'pro',
        );
        return heavy
          ? `Shift routine work off ${heavy.displayName}`
          : 'Shift routine work to a faster model';
      }
      default:
        return rec.title;
    }
  };

  const hasRouting = picked.some((r) => r.category === 'model_routing');
  const hasCache = picked.some((r) => r.category === 'prompt_cache');
  const hasThinking = picked.some((r) => r.category === 'thinking_tax');
  const simLeverCount = Number(hasRouting) + Number(hasCache) + Number(hasThinking);

  if (simLeverCount >= 2 && params.whatIfBaseline.models.length > 0) {
    const economy = params.whatIfBaseline.targetEconomyModels[0];
    const sim = simulateWhatIfScenario(params.whatIfBaseline, {
      frontierShiftPct: hasRouting ? 40 : 0,
      targetEconomyModelId: economy?.modelId ?? 'gemini-4-hydrogen',
      targetCacheHitPct: hasCache ? params.cacheTargetPct : 0,
      thinkingReductionPct: hasThinking ? 35 : 0,
      simulatedUserMonthlyCapUsd: null,
    });
    const items: HomeSavingsOpportunity[] = picked
      .map((rec) => {
        const usd =
          rec.category === 'model_routing'
            ? sim.savingsByLever.modelRoutingUsd
            : rec.category === 'prompt_cache'
              ? sim.savingsByLever.promptCacheUsd
              : rec.category === 'thinking_tax'
                ? sim.savingsByLever.thinkingDisciplineUsd
                : rec.estimatedMonthlySavingsUsd;
        return { id: rec.id, label: labelFor(rec), monthlyUsd: Number(usd.toFixed(2)) };
      })
      .filter((it) => it.monthlyUsd >= 1)
      .sort((a, b) => b.monthlyUsd - a.monthlyUsd);
    return {
      totalMonthlyUsd: Number(items.reduce((s, i) => s + i.monthlyUsd, 0).toFixed(2)),
      items,
    };
  }

  const items: HomeSavingsOpportunity[] = picked.map((rec) => {
    const usd =
      rec.category === 'long_context' && hasRouting
        ? Number((rec.estimatedMonthlySavingsUsd * 0.6).toFixed(2))
        : Number(rec.estimatedMonthlySavingsUsd.toFixed(2));
    return { id: rec.id, label: labelFor(rec), monthlyUsd: usd };
  });
  return {
    totalMonthlyUsd: Number(items.reduce((s, i) => s + i.monthlyUsd, 0).toFixed(2)),
    items,
  };
}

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
    const { monthKey: currentBillingMonth, monthStartIso } = getPeriodKeys(
      now,
      timeZone,
      billingCycleStartDay,
    );

    const {
      todayKey,
      dayKeys,
      previousKeys,
      rangeStartDate,
      rangeEndDate,
      sinceIso,
      previousSinceIso,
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
    const fetchSinceIso = [sinceIso, previousSinceIso, monthStartIso, forecastSinceIso].sort()[0];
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

    // Enforce strict RBAC scoping identical to /api/v1/analytics/usage
    let scopeType: ScopeType = query.scopeType ?? 'org';
    let scopeId: string = query.scopeId ?? primaryOrg?.orgId ?? 'org-enterprise';

    if (authUser?.role === 'team_manager') {
      if (!query.scopeType || scopeType === 'org' || scopeType === 'bu') {
        scopeType = 'team';
        scopeId = authUser.teamId;
      } else if (scopeType === 'team' && scopeId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only view their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      } else if (scopeType === 'user') {
        const target = userById.get(scopeId);
        if (!target || target.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only view members of their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
      }
    } else if (authUser?.role === 'bu_admin') {
      if (!query.scopeType || scopeType === 'org') {
        scopeType = 'bu';
        scopeId = authUser.buId;
      } else if (scopeType === 'bu' && scopeId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only view their own unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      } else if (scopeType === 'team' && teamById.get(scopeId)?.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only view teams in their own unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      } else if (scopeType === 'user' && userById.get(scopeId)?.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only view people in their own unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
    } else if (!query.scopeId) {
      if (scopeType === 'org') scopeId = primaryOrg?.orgId ?? 'org-enterprise';
      else if (scopeType === 'bu') scopeId = bus[0]?.buId ?? '';
      else if (scopeType === 'team') scopeId = teams[0]?.teamId ?? '';
      else scopeId = activeUsers[0]?.userId ?? '';
    }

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

    const bucketFilter = {
      orgId: scopeType === 'org' ? scopeId : undefined,
      buId: scopeType === 'bu' ? scopeId : undefined,
      teamId: scopeType === 'team' ? scopeId : undefined,
      userId: scopeType === 'user' ? scopeId : undefined,
    };
    const useBigQuery = services.bqTelemetry.isFinOpsEnabled;

    const [policy, buckets, signalRows] = await Promise.all([
      services.repo.getBudgetPolicy(scopeType, scopeId),
      useBigQuery
        ? services.bqTelemetry
            .getUsageAnalyticsBuckets({ ...bucketFilter, sinceIso: fetchSinceIso }, timeZone)
            .catch(() =>
              services.repo.getUsageAnalyticsBuckets(
                { ...bucketFilter, sinceIso: fetchSinceIso },
                timeZone,
              ),
            )
        : services.repo.getUsageAnalyticsBuckets(
            { ...bucketFilter, sinceIso: fetchSinceIso },
            timeZone,
          ),
      useBigQuery
        ? services.bqTelemetry
            .getEfficiencyAndFrictionSignals({ ...bucketFilter, sinceIso })
            .catch(() => [])
        : services.repo.getEfficiencyAndFrictionSignals({ ...bucketFilter, sinceIso }),
    ]);

    const resolvedPolicy = policy ?? makeFallbackPolicy(scopeType, scopeId);
    const monthlyUncapped = Boolean(resolvedPolicy.monthlyUncapped);
    const effectiveLimitUsd = monthlyUncapped
      ? null
      : computeEffectiveLimitUsd(resolvedPolicy, now);
    const enforcementMode: BudgetEnforcementMode = resolvedPolicy.enforcementMode ?? 'enforce';

    const scopedActiveUsers = activeUsers.filter((u) => {
      if (scopeType === 'user') return u.userId === scopeId;
      if (scopeType === 'team') return u.teamId === scopeId;
      if (scopeType === 'bu') return u.buId === scopeId;
      return true;
    });
    const scopedActiveIds = new Set(scopedActiveUsers.map((u) => u.userId));

    const prevKeySet = new Set(previousKeys);
    const dailySpendMap = new Map<string, number>();
    for (const dk of dayKeys) dailySpendMap.set(dk, 0);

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

    const childScopeType: ScopeType =
      scopeType === 'org' ? 'bu' : scopeType === 'bu' ? 'team' : 'user';
    const curChildMap = new Map<string, { label: string; usd: number }>();
    const prevChildMap = new Map<string, number>();
    const curModelDriverMap = new Map<string, { label: string; usd: number }>();
    const prevModelDriverMap = new Map<string, number>();

    const modelAgg = new Map<
      string,
      {
        requestCount: number;
        uncachedInputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
        thinkingTokens: number;
        inputCostUsd: number;
        cachedInputCostUsd: number;
        outputCostUsd: number;
        thinkingCostUsd: number;
        totalUsd: number;
      }
    >();

    for (const b of buckets) {
      if (isInternalProbe(b)) continue;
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
      if (pricing && pricing.longContextMultiplier > 1.0 && pricing.longContextThreshold > 0) {
        const cReqs =
          pricing.longContextThreshold <= 100_000
            ? sig.over100kRequests
            : pricing.longContextThreshold <= 200_000
              ? sig.over200kRequests
              : sig.over272kRequests;
        const cUsd =
          pricing.longContextThreshold <= 100_000
            ? sig.over100kUsd
            : pricing.longContextThreshold <= 200_000
              ? sig.over200kUsd
              : sig.over272kUsd;
        if (cReqs > 0) {
          longContextCliffRequests += cReqs;
          longContextCliffUsd += cUsd;
          const prev = cliffByModel.get(resolved) ?? { reqs: 0, usd: 0 };
          prev.reqs += cReqs;
          prev.usd += cUsd;
          cliffByModel.set(resolved, prev);
        }
      }
    }

    let totalMissedCacheUsd = 0;
    const modelEfficiency: ModelEfficiencyRow[] = [];
    const whatIfModels: WhatIfModelBaseline[] = [];
    for (const [modelId, m] of modelAgg.entries()) {
      const entry = catalogById.get(modelId) ?? getDefaultModelPricing(modelId);
      const provider = inferProvider(modelId, catalogById);
      const totalModelInput = m.uncachedInputTokens + m.cachedInputTokens;
      const totalModelTokens = totalModelInput + m.outputTokens + m.thinkingTokens;
      const missedCache = computeMissedCacheOpportunityUsd({
        modelId,
        uncachedInputTokens: m.uncachedInputTokens,
        cachedInputTokens: m.cachedInputTokens,
        cacheTargetPct,
        pricingEntry: entry,
      });
      totalMissedCacheUsd += missedCache;
      const requestSharePct =
        totalRequests > 0 ? Number(((m.requestCount / totalRequests) * 100).toFixed(1)) : 0;
      const spendSharePct =
        totalUsd > 0 ? Number(((m.totalUsd / totalUsd) * 100).toFixed(1)) : 0;
      const outPlusThink = m.outputCostUsd + m.thinkingCostUsd;
      const cliff = cliffByModel.get(modelId);

      modelEfficiency.push({
        modelId,
        displayName: entry?.displayName ?? modelId,
        provider,
        tier: entry?.tier ?? 'pro',
        requestCount: m.requestCount,
        requestSharePct,
        totalUsd: Number(m.totalUsd.toFixed(4)),
        spendSharePct,
        spendToVolumeRatio:
          requestSharePct > 0 ? Number((spendSharePct / requestSharePct).toFixed(2)) : 0,
        totalTokens: Math.round(totalModelTokens),
        effectiveUsdPer1mTokens:
          totalModelTokens > 0 ? Number(((m.totalUsd / totalModelTokens) * 1_000_000).toFixed(2)) : 0,
        cacheHitRatePct:
          totalModelInput > 0 ? Number(((m.cachedInputTokens / totalModelInput) * 100).toFixed(1)) : 0,
        missedCacheSavingsUsd: Number(missedCache.toFixed(4)),
        thinkingTokens: Math.round(m.thinkingTokens),
        thinkingCostUsd: Number(m.thinkingCostUsd.toFixed(4)),
        thinkingCostSharePct:
          outPlusThink > 0 ? Number(((m.thinkingCostUsd / outPlusThink) * 100).toFixed(1)) : 0,
        thinkingToOutputRatio:
          m.outputTokens > 0 ? Number((m.thinkingTokens / m.outputTokens).toFixed(2)) : 0,
        avgInputTokens: m.requestCount > 0 ? Math.round(totalModelInput / m.requestCount) : 0,
        longContextRequests: cliff?.reqs ?? 0,
        longContextCostUsd: Number((cliff?.usd ?? 0).toFixed(4)),
      });

      whatIfModels.push({
        modelId,
        displayName: entry?.displayName ?? modelId,
        tier: entry?.tier ?? 'pro',
        requestCount: m.requestCount,
        uncachedInputTokens: Math.round(m.uncachedInputTokens),
        cachedInputTokens: Math.round(m.cachedInputTokens),
        outputTokens: Math.round(m.outputTokens),
        thinkingTokens: Math.round(m.thinkingTokens),
        inputCostUsd: Number(m.inputCostUsd.toFixed(6)),
        cachedInputCostUsd: Number(m.cachedInputCostUsd.toFixed(6)),
        outputCostUsd: Number(m.outputCostUsd.toFixed(6)),
        thinkingCostUsd: Number(m.thinkingCostUsd.toFixed(6)),
        totalUsd: Number(m.totalUsd.toFixed(6)),
        inputUsdPer1m: entry?.inputUsdPer1m ?? 2.0,
        cachedInputUsdPer1m: entry?.cachedInputUsdPer1m ?? 0.2,
        outputUsdPer1m: entry?.outputUsdPer1m ?? 10.0,
        thinkingOutputUsdPer1m:
          entry && entry.thinkingOutputUsdPer1m > 0
            ? entry.thinkingOutputUsdPer1m
            : (entry?.outputUsdPer1m ?? 10.0),
      });
    }
    modelEfficiency.sort((a, b) => b.totalUsd - a.totalUsd || b.requestCount - a.requestCount);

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
    });

    const targetEconomyModels = catalog
      .filter(
        (m) =>
          m.enabled &&
          (m.tier === 'flash' || m.tier === 'flash_lite' || m.modelId === 'gemini-4-neon'),
      )
      .sort((a, b) => a.outputUsdPer1m - b.outputUsdPer1m)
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
      activeUsersCount: activeUserSpends.length,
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
      cacheHitRatePct,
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
      dailySeries: dayKeys.map((date) => ({
        date,
        totalUsd: Number((dailySpendMap.get(date) ?? 0).toFixed(6)),
      })),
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
