import type { FastifyReply } from 'fastify';
import type { ZodType, ZodTypeDef } from 'zod';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  microUsdToUsd,
  type BudgetPolicy,
  type BusinessUnitNode,
  type HierarchyTreeResponse,
  type HierarchyTreeTotals,
  type OrgNode,
  type ScopeBudgetMetrics,
  type ScopeType,
  type TeamNode,
  type UserNode,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type { ControlPlaneRepository, ScopeAggregate } from '../db/repository.js';
import {
  getUtcBillingMonth,
  getUtcDayStartIso,
  getUtcMonthStartIso,
  type BudgetEngine,
} from '../services/budgetEngine.js';
import type { IdpAdapter } from '../services/idpAdapter.js';
import type { LiteLlmClient } from '../services/litellmClient.js';

export interface AppServices {
  config: AppConfig;
  repo: ControlPlaneRepository;
  budgetEngine: BudgetEngine;
  idpAdapter: IdpAdapter;
  litellmClient: LiteLlmClient;
}

export function parseOrReply<TOut, TIn = TOut>(
  schema: ZodType<TOut, ZodTypeDef, TIn>,
  data: unknown,
  reply: FastifyReply,
): TOut | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    reply.code(400).send({
      error: 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: result.error.flatten(),
    });
    return null;
  }
  return result.data;
}

function makeFallbackPolicy(scopeType: ScopeType, scopeId: string): BudgetPolicy {
  return {
    policyId: `fallback-${scopeType}-${scopeId}`,
    scopeType,
    scopeId,
    monthlyUsdLimit: 0,
    dailyUsdLimit: null,
    alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
    alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
    downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
    hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    resetTimezone: 'UTC',
    updatedBy: null,
    updatedAt: new Date().toISOString(),
  };
}

function buildMetrics(params: {
  policy: BudgetPolicy;
  agg: ScopeAggregate | undefined;
  dailyMicroUsd: number;
  inflightMicroUsd: number;
  now: Date;
}): ScopeBudgetMetrics {
  const monthlyMicro = params.agg?.spendMicroUsd ?? 0;
  const monthlySpendUsd = microUsdToUsd(monthlyMicro);
  const inflightUsd = microUsdToUsd(params.inflightMicroUsd);
  const baseLimitUsd = params.policy.monthlyUsdLimit;
  const activeTopupUsd = computeActiveTopupUsd(params.policy, params.now);
  const effectiveLimitUsd = computeEffectiveLimitUsd(params.policy, params.now);
  const dailySpendUsd = microUsdToUsd(params.dailyMicroUsd);
  const dailyLimitUsd = params.policy.dailyUsdLimit;
  const utilizationPct = computeUtilizationPct(monthlySpendUsd, effectiveLimitUsd);
  const dailyUtilizationPct =
    dailyLimitUsd !== null && dailyLimitUsd > 0
      ? computeUtilizationPct(dailySpendUsd, dailyLimitUsd)
      : null;

  return {
    policy: params.policy,
    monthlySpendUsd,
    monthlySpendMicroUsd: monthlyMicro,
    inflightUsd,
    baseLimitUsd,
    activeTopupUsd,
    effectiveLimitUsd,
    topupExpiresAt: activeTopupUsd > 0 ? params.policy.tempTopupExpiresAt : null,
    dailySpendUsd,
    dailyLimitUsd,
    utilizationPct,
    dailyUtilizationPct,
    status: computeBudgetStatus(utilizationPct, params.policy, dailyUtilizationPct),
    requestCount: params.agg?.requestCount ?? 0,
    downgradedCount: params.agg?.downgradedCount ?? 0,
    blockedCount: params.agg?.blockedCount ?? 0,
  };
}

export async function buildHierarchyTree(services: AppServices): Promise<HierarchyTreeResponse> {
  const now = new Date();
  const billingMonth = getUtcBillingMonth(now);
  const monthStartIso = getUtcMonthStartIso(now);
  const dayStartIso = getUtcDayStartIso(now);

  const [orgs, bus, teams, users, policies, rollup, activeKeys] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(),
    services.repo.listBudgetPolicies(),
    services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
    services.repo.listIssuedKeys({ activeOnly: true }),
  ]);

  const policyMap = new Map<string, BudgetPolicy>();
  for (const p of policies) {
    policyMap.set(`${p.scopeType}:${p.scopeId}`, p);
  }
  const getPolicy = (scopeType: ScopeType, scopeId: string): BudgetPolicy =>
    policyMap.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);

  const keyCountByUser = new Map<string, number>();
  for (const k of activeKeys) {
    keyCountByUser.set(k.userId, (keyCountByUser.get(k.userId) ?? 0) + 1);
  }

  const totals: HierarchyTreeTotals = {
    totalUsers: users.length,
    activeUsers: 0,
    suspendedUsers: 0,
    offboardedUsers: 0,
    healthyCount: 0,
    alertCount: 0,
    downgradedCount: 0,
    blockedCount: 0,
  };

  const userNodesByTeam = new Map<string, UserNode[]>();
  for (const u of users) {
    if (u.status === 'active') totals.activeUsers += 1;
    else if (u.status === 'suspended') totals.suspendedUsers += 1;
    else totals.offboardedUsers += 1;

    const metrics = buildMetrics({
      policy: getPolicy('user', u.userId),
      agg: rollup.monthlyByUser.get(u.userId),
      dailyMicroUsd: rollup.dailyByUser.get(u.userId) ?? 0,
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd(
        'user_monthly',
        u.userId,
        now,
      ),
      now,
    });

    if (metrics.status === 'healthy') totals.healthyCount += 1;
    else if (metrics.status === 'alert') totals.alertCount += 1;
    else if (metrics.status === 'downgraded') totals.downgradedCount += 1;
    else totals.blockedCount += 1;

    const { status: userStatus, ...userRest } = u;
    const node: UserNode = {
      ...userRest,
      ...metrics,
      userStatus,
      activeKeyCount: keyCountByUser.get(u.userId) ?? 0,
    };
    const arr = userNodesByTeam.get(u.teamId) ?? [];
    arr.push(node);
    userNodesByTeam.set(u.teamId, arr);
  }

  const teamNodesByBu = new Map<string, TeamNode[]>();
  for (const t of teams) {
    const teamUsers = userNodesByTeam.get(t.teamId) ?? [];
    const metrics = buildMetrics({
      policy: getPolicy('team', t.teamId),
      agg: rollup.monthlyByTeam.get(t.teamId),
      dailyMicroUsd: 0,
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd(
        'team_monthly',
        t.teamId,
        now,
      ),
      now,
    });
    const node: TeamNode = {
      ...t,
      ...metrics,
      userCount: teamUsers.length,
      users: teamUsers,
    };
    const arr = teamNodesByBu.get(t.buId) ?? [];
    arr.push(node);
    teamNodesByBu.set(t.buId, arr);
  }

  const buNodesByOrg = new Map<string, BusinessUnitNode[]>();
  for (const b of bus) {
    const buTeams = teamNodesByBu.get(b.buId) ?? [];
    const buUserCount = buTeams.reduce((acc, t) => acc + t.userCount, 0);
    const metrics = buildMetrics({
      policy: getPolicy('bu', b.buId),
      agg: rollup.monthlyByBu.get(b.buId),
      dailyMicroUsd: 0,
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('bu_monthly', b.buId, now),
      now,
    });
    const node: BusinessUnitNode = {
      ...b,
      ...metrics,
      teamCount: buTeams.length,
      userCount: buUserCount,
      teams: buTeams,
    };
    const arr = buNodesByOrg.get(b.orgId) ?? [];
    arr.push(node);
    buNodesByOrg.set(b.orgId, arr);
  }

  const organizations: OrgNode[] = orgs.map((o) => {
    const orgBus = buNodesByOrg.get(o.orgId) ?? [];
    const teamCount = orgBus.reduce((acc, b) => acc + b.teamCount, 0);
    const userCount = orgBus.reduce((acc, b) => acc + b.userCount, 0);
    const metrics = buildMetrics({
      policy: getPolicy('org', o.orgId),
      agg: rollup.monthlyByOrg.get(o.orgId),
      dailyMicroUsd: 0,
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('org_monthly', o.orgId, now),
      now,
    });
    return {
      ...o,
      ...metrics,
      buCount: orgBus.length,
      teamCount,
      userCount,
      businessUnits: orgBus,
    };
  });

  return {
    billingMonth,
    generatedAt: now.toISOString(),
    organizations,
    totals,
  };
}
