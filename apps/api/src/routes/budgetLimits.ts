import type { FastifyInstance } from 'fastify';
import {
  UpdateBudgetLimitsSchema,
  UpdateDeveloperAllowanceDefaultsSchema,
  resolveEffectiveMemberAllowance,
  type BudgetLimitCounts,
  type BudgetLimitRule,
  type BudgetLimitsResponse,
  type BudgetPolicy,
  type DeveloperAllowanceDefaultsResponse,
  type DeveloperAllowanceOverrideScope,
  type UpdateBudgetLimitsResponse,
  type UpdateDeveloperAllowanceDefaultsResponse,
  type User,
} from '@agy/shared';
import {
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  getDeveloperAllowanceDefaultsSummary,
  hasScopeMemberDefaultOverride,
  syncInheritedMemberAllowances,
} from '../services/memberAllowanceSync.js';
import {
  buildMetrics,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  type AppServices,
} from './context.js';

const COUNT_KEY = { bu: 'units', team: 'teams', user: 'people' } as const;
const noCounts = (): BudgetLimitCounts => ({ units: 0, teams: 0, people: 0 });

const ruleOf = (p: BudgetPolicy): BudgetLimitRule => ({
  alertPct1: p.alertPct1,
  downgradePct: p.downgradePct,
  hardStopPct: p.hardStopPct,
});
const sameRule = (a: BudgetLimitRule, b: BudgetLimitRule): boolean =>
  a.alertPct1 === b.alertPct1 && a.downgradePct === b.downgradePct && a.hardStopPct === b.hardStopPct;

/** The organization's rule, and every budget below it that is in use. */
async function readBudgets(services: AppServices, unitId: string | null) {
  const [orgs, units, teams, users, policies] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers({ status: 'active', buId: unitId ?? undefined }),
    services.repo.listBudgetPolicies(),
  ]);
  const byKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const org = orgs[0];
  const orgPolicy = org ? (byKey.get(`org:${org.orgId}`) ?? makeFallbackPolicy('org', org.orgId)) : null;
  const inUse = new Set([
    ...units.filter((u) => !unitId || u.buId === unitId).map((u) => `bu:${u.buId}`),
    ...teams.filter((t) => !unitId || t.buId === unitId).map((t) => `team:${t.teamId}`),
    ...users.map((u) => `user:${u.userId}`),
  ]);
  return { orgPolicy, users, byKey, below: policies.filter((p) => inUse.has(`${p.scopeType}:${p.scopeId}`)) };
}

/** How much of their own cap people have used, as People shows it. */
async function countPeopleByUsedPct(
  services: AppServices,
  users: readonly User[],
  byKey: ReadonlyMap<string, BudgetPolicy>,
): Promise<Pick<BudgetLimitsResponse, 'peopleByUsedPct' | 'peopleWithoutCap'>> {
  const now = new Date();
  const settings = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(settings.defaultResetTimezone);
  const cycleStart = normalizeBillingCycleStartDay(settings.billingCycleStartDay);
  const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, cycleStart);
  const [stored, exported] = await Promise.all([
    services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry.getScopeSpendSummary({ monthStartIso, dayStartIso }).catch(() => null)
      : null,
  ]);
  const peopleByUsedPct = new Array<number>(101).fill(0);
  let peopleWithoutCap = 0;
  for (const { userId } of users) {
    const policy = byKey.get(`user:${userId}`) ?? makeFallbackPolicy('user', userId);
    if (policy.monthlyUncapped && !policy.dailyUsdLimit) {
      peopleWithoutCap += 1;
      continue;
    }
    const agg = stored.monthlyByUser.get(userId);
    const other = exported?.monthlyByUser.get(userId);
    const { utilizationPct, dailyUtilizationPct } = buildMetrics({
      policy,
      agg: (agg?.spendMicroUsd ?? 0) >= (other?.spendMicroUsd ?? 0) ? agg : other,
      dailyMicroUsd: Math.max(stored.dailyByUser.get(userId) ?? 0, exported?.dailyByUser.get(userId) ?? 0),
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd(
        'user_monthly',
        userId,
        now,
        cycleStart,
        timeZone,
      ),
      now,
    });
    const used = Math.max(policy.monthlyUncapped ? 0 : utilizationPct, dailyUtilizationPct ?? 0);
    peopleByUsedPct[Math.min(100, Math.max(0, Math.floor(used)))] += 1;
  }
  return { peopleByUsedPct, peopleWithoutCap };
}

export function registerBudgetLimitRoutes(app: FastifyInstance, services: AppServices): void {
  async function describe(unitId: string | null): Promise<BudgetLimitsResponse | null> {
    const { orgPolicy, users, byKey, below } = await readBudgets(services, unitId);
    if (!orgPolicy) return null;
    const rule = ruleOf(orgPolicy);
    const follow = noCounts();
    const own = noCounts();
    for (const p of below) {
      if (p.scopeType === 'org') continue;
      (sameRule(ruleOf(p), rule) ? follow : own)[COUNT_KEY[p.scopeType]] += 1;
    }
    return { rule, people: users.length, ...(await countPeopleByUsedPct(services, users, byKey)), follow, own };
  }
  const NO_ORG = { error: 'There is no organization yet', code: 'NOT_FOUND' };

  app.get('/api/v1/budgets/limits', async (req, reply) => {
    const user = getAuthenticatedUser(req);
    return (await describe(user?.role === 'bu_admin' ? user.buId : null)) ?? reply.code(404).send(NO_ORG);
  });

  app.put('/api/v1/budgets/limits', async (req, reply) => {
    const input = parseOrReply(UpdateBudgetLimitsSchema, req.body, reply);
    if (!input) return;
    const { orgPolicy, below } = await readBudgets(services, null);
    if (!orgPolicy) return reply.code(404).send(NO_ORG);
    const before = ruleOf(orgPolicy);
    if (!sameRule(before, input.expected)) {
      return reply.code(409).send({ error: 'Somebody else changed these limits in the meantime', code: 'STALE_LIMITS' });
    }
    const after: BudgetLimitRule = {
      alertPct1: input.alertPct1,
      downgradePct: input.downgradePct,
      hardStopPct: input.hardStopPct,
    };
    const updatedBy = resolveActorEmail(req, 'ops-admin');
    const changed = noCounts();
    if (!sameRule(before, after)) {
      const targets = below.filter(
        (p): p is BudgetPolicy & { scopeType: 'bu' | 'team' | 'user' } =>
          p.scopeType !== 'org' && sameRule(ruleOf(p), before),
      );
      const savedPolicies = await services.repo.withTransaction(async () => {
        const savedList: BudgetPolicy[] = [];
        for (const p of targets) {
          savedList.push(
            await services.repo.upsertBudgetPolicy(p.scopeType, p.scopeId, {
              monthlyUsdLimit: p.monthlyUsdLimit,
              monthlyUncapped: p.monthlyUncapped,
              ...after,
              // The second reminder stays where it was, as long as it still fits between the other two.
              alertPct2: Math.min(after.downgradePct, Math.max(after.alertPct1, p.alertPct2)),
              updatedBy,
            }),
          );
          changed[COUNT_KEY[p.scopeType]] += 1;
        }
        savedList.push(
          await services.repo.upsertBudgetPolicy(orgPolicy.scopeType, orgPolicy.scopeId, {
            monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
            monthlyUncapped: orgPolicy.monthlyUncapped,
            ...after,
            alertPct2: Math.min(after.downgradePct, Math.max(after.alertPct1, orgPolicy.alertPct2)),
            updatedBy,
          }),
        );
        return savedList;
      });
      const REDIS_BATCH = 25;
      for (let i = 0; i < savedPolicies.length; i += REDIS_BATCH) {
        await Promise.all(
          savedPolicies.slice(i, i + REDIS_BATCH).map((s) => services.budgetEngine.syncPolicyToRedis(s)),
        );
      }
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
      await recordAdminAudit(services, req, {
        action: 'budget.limits_update',
        targetType: 'org',
        targetId: orgPolicy.scopeId,
        summary: `Budget limits set to ${after.alertPct1}%, ${after.downgradePct}% and ${after.hardStopPct}% for ${changed.units} units, ${changed.teams} teams and ${changed.people} people`,
        before,
        after: { ...after, changed },
      });
    }
    const response: UpdateBudgetLimitsResponse = { ...(await describe(null))!, changed };
    return response;
  });

async function getScopedDeveloperAllowanceDefaultsSummary(
  services: AppServices,
  authUser?: User,
): Promise<DeveloperAllowanceDefaultsResponse | null> {
  if (!authUser || (authUser.role !== 'bu_admin' && authUser.role !== 'team_manager')) {
    return getDeveloperAllowanceDefaultsSummary(services);
  }

  const userFilter =
    authUser.role === 'team_manager'
      ? { status: 'active' as const, teamId: authUser.teamId }
      : { status: 'active' as const, buId: authUser.buId };

  const [orgs, units, teams, scopedUsersRaw, policies, opsSettings] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(userFilter),
    services.repo.listBudgetPolicies(),
    services.repo.getOpsSettings(),
  ]);

  const org = orgs[0];
  if (!org) return null;

  const orgUnits = units.filter((u) => u.orgId === org.orgId);
  const orgTeams = teams.filter((t) => t.orgId === org.orgId);
  const scopedUsers = scopedUsersRaw.filter((u) => u.orgId === org.orgId);

  const buById = new Map(orgUnits.map((u) => [u.buId, u]));
  const teamById = new Map(orgTeams.map((t) => [t.teamId, t]));
  const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const orgPolicy = policyByKey.get(`org:${org.orgId}`) ?? null;

  const companyResolved = resolveEffectiveMemberAllowance({
    userPolicy: null,
    orgPolicy,
    opsSettings,
    scopeNames: { orgId: org.orgId, orgName: org.name },
  });

  let inheritingCompanyCount = 0;
  let inheritingScopeOverrideCount = 0;
  let customOverrideCount = 0;

  const activeCountByBu = new Map<string, number>();
  const activeCountByTeam = new Map<string, number>();
  const inheritingCountByScope = new Map<string, number>();

  for (const user of scopedUsers) {
    activeCountByBu.set(user.buId, (activeCountByBu.get(user.buId) ?? 0) + 1);
    activeCountByTeam.set(user.teamId, (activeCountByTeam.get(user.teamId) ?? 0) + 1);

    const userPolicy = policyByKey.get(`user:${user.userId}`) ?? null;
    const teamPolicy = policyByKey.get(`team:${user.teamId}`) ?? null;
    const buPolicy = policyByKey.get(`bu:${user.buId}`) ?? null;
    const resolved = resolveEffectiveMemberAllowance({
      userPolicy,
      teamPolicy,
      buPolicy,
      orgPolicy,
      opsSettings,
      scopeNames: {
        orgId: org.orgId,
        orgName: org.name,
        buId: user.buId,
        buName: buById.get(user.buId)?.name,
        teamId: user.teamId,
        teamName: teamById.get(user.teamId)?.name,
      },
    });

    if (resolved.source === 'custom') {
      customOverrideCount += 1;
    } else if (resolved.source === 'org') {
      inheritingCompanyCount += 1;
    } else {
      inheritingScopeOverrideCount += 1;
      if (resolved.sourceScopeId) {
        const key = `${resolved.source}:${resolved.sourceScopeId}`;
        inheritingCountByScope.set(key, (inheritingCountByScope.get(key) ?? 0) + 1);
      }
    }
  }

  const scopeOverrides: DeveloperAllowanceOverrideScope[] = [];
  if (authUser.role === 'bu_admin') {
    for (const bu of orgUnits) {
      if (bu.buId !== authUser.buId) continue;
      const pol = policyByKey.get(`bu:${bu.buId}`);
      if (!hasScopeMemberDefaultOverride(pol)) continue;
      scopeOverrides.push({
        scopeType: 'bu',
        scopeId: bu.buId,
        scopeName: bu.name,
        parentName: org.name,
        dailyUsdLimit: pol!.defaultMemberDailyUsdLimit ?? null,
        monthlyUsdLimit: pol!.defaultMemberMonthlyUncapped
          ? 0
          : (pol!.defaultMemberMonthlyUsdLimit ?? null),
        monthlyUncapped: Boolean(pol!.defaultMemberMonthlyUncapped),
        activeUserCount: activeCountByBu.get(bu.buId) ?? 0,
        inheritingUserCount: inheritingCountByScope.get(`bu:${bu.buId}`) ?? 0,
      });
    }
    for (const team of orgTeams) {
      if (team.buId !== authUser.buId) continue;
      const pol = policyByKey.get(`team:${team.teamId}`);
      if (!hasScopeMemberDefaultOverride(pol)) continue;
      scopeOverrides.push({
        scopeType: 'team',
        scopeId: team.teamId,
        scopeName: team.name,
        parentName: buById.get(team.buId)?.name,
        dailyUsdLimit: pol!.defaultMemberDailyUsdLimit ?? null,
        monthlyUsdLimit: pol!.defaultMemberMonthlyUncapped
          ? 0
          : (pol!.defaultMemberMonthlyUsdLimit ?? null),
        monthlyUncapped: Boolean(pol!.defaultMemberMonthlyUncapped),
        activeUserCount: activeCountByTeam.get(team.teamId) ?? 0,
        inheritingUserCount: inheritingCountByScope.get(`team:${team.teamId}`) ?? 0,
      });
    }
  } else {
    // team_manager: only expose counts & overrides within their own teamId
    for (const team of orgTeams) {
      if (team.teamId !== authUser.teamId) continue;
      const pol = policyByKey.get(`team:${team.teamId}`);
      if (!hasScopeMemberDefaultOverride(pol)) continue;
      scopeOverrides.push({
        scopeType: 'team',
        scopeId: team.teamId,
        scopeName: team.name,
        parentName: buById.get(team.buId)?.name,
        dailyUsdLimit: pol!.defaultMemberDailyUsdLimit ?? null,
        monthlyUsdLimit: pol!.defaultMemberMonthlyUncapped
          ? 0
          : (pol!.defaultMemberMonthlyUsdLimit ?? null),
        monthlyUncapped: Boolean(pol!.defaultMemberMonthlyUncapped),
        activeUserCount: activeCountByTeam.get(team.teamId) ?? 0,
        inheritingUserCount: inheritingCountByScope.get(`team:${team.teamId}`) ?? 0,
      });
    }
  }

  return {
    orgId: org.orgId,
    orgName: org.name,
    dailyUsdLimit: companyResolved.inheritedDailyUsdLimit,
    monthlyUsdLimit: companyResolved.inheritedMonthlyUncapped
      ? 0
      : companyResolved.inheritedMonthlyUsdLimit,
    monthlyUncapped: companyResolved.inheritedMonthlyUncapped,
    totalActiveUsers: scopedUsers.length,
    inheritingCompanyCount,
    inheritingScopeOverrideCount,
    customOverrideCount,
    scopeOverrides,
  };
}

  app.get('/api/v1/budgets/developer-defaults', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const summary = await getScopedDeveloperAllowanceDefaultsSummary(services, authUser);
    if (!summary) return reply.code(404).send(NO_ORG);
    return summary;
  });

  app.put('/api/v1/budgets/developer-defaults', async (req, reply) => {
    const input = parseOrReply(UpdateDeveloperAllowanceDefaultsSchema, req.body, reply);
    if (!input) return;

    const orgs = await services.repo.listOrganizations();
    const org = orgs[0];
    if (!org) return reply.code(404).send(NO_ORG);

    const orgPolicy =
      (await services.repo.getBudgetPolicy('org', org.orgId)) ?? makeFallbackPolicy('org', org.orgId);
    const nextMonthlyUncapped = Boolean(input.monthlyUncapped);
    const nextMonthlyUsdLimit = nextMonthlyUncapped ? 0 : input.monthlyUsdLimit;
    const nextDailyUsdLimit = input.dailyUsdLimit;
    const actorEmail = resolveActorEmail(req, 'ops-admin');

    if (input.dryRun === true) {
      const [summary, syncPreview] = await Promise.all([
        getDeveloperAllowanceDefaultsSummary(services),
        syncInheritedMemberAllowances(services, {
          scopeType: 'org',
          scopeId: org.orgId,
          dryRun: true,
          resetCustomOverrides: Boolean(input.resetCustomOverrides),
          updatedBy: actorEmail,
          overrideScopeDefaults: {
            defaultMemberDailyUsdLimit: nextDailyUsdLimit,
            defaultMemberMonthlyUsdLimit: nextMonthlyUsdLimit,
            defaultMemberMonthlyUncapped: nextMonthlyUncapped,
          },
        }),
      ]);
      if (!summary) return reply.code(404).send(NO_ORG);
      const response: UpdateDeveloperAllowanceDefaultsResponse = {
        ...summary,
        dailyUsdLimit: nextDailyUsdLimit,
        monthlyUsdLimit: nextMonthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
        dryRun: true,
        affectedCount: syncPreview.affectedCount,
        preservedCustomCount: syncPreview.preservedCustomCount,
        preservedLowerOverrideCount: syncPreview.preservedLowerOverrideCount,
        sampleUsers: syncPreview.sampleUsers,
      };
      return response;
    }

    const beforeOps = await services.repo.getOpsSettings();
    const before = {
      dailyUsdLimit: orgPolicy.defaultMemberDailyUsdLimit ?? beforeOps.defaultUserDailyUsdLimit ?? null,
      monthlyUsdLimit:
        orgPolicy.defaultMemberMonthlyUsdLimit ?? beforeOps.defaultUserMonthlyUsdLimit ?? 200,
      monthlyUncapped: Boolean(orgPolicy.defaultMemberMonthlyUncapped),
    };

    const savedOrgPolicy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
      monthlyUncapped: orgPolicy.monthlyUncapped,
      dailyUsdLimit: orgPolicy.dailyUsdLimit,
      defaultMemberDailyUsdLimit: nextDailyUsdLimit,
      defaultMemberMonthlyUsdLimit: nextMonthlyUsdLimit,
      defaultMemberMonthlyUncapped: nextMonthlyUncapped,
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(savedOrgPolicy);

    const updatedOps = await services.repo.upsertOpsSettings({
      defaultUserDailyUsdLimit: nextDailyUsdLimit,
      ...(nextMonthlyUncapped ? {} : { defaultUserMonthlyUsdLimit: nextMonthlyUsdLimit }),
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncOpsSettingsToRedis(updatedOps);

    const syncResult = await syncInheritedMemberAllowances(services, {
      scopeType: 'org',
      scopeId: org.orgId,
      dryRun: false,
      resetCustomOverrides: Boolean(input.resetCustomOverrides),
      updatedBy: actorEmail,
    });
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    await recordAdminAudit(services, req, {
      action: 'budget.developer_defaults_update',
      targetType: 'org',
      targetId: org.orgId,
      summary: `Updated company developer allowance default to ${nextDailyUsdLimit !== null ? `$${nextDailyUsdLimit}/day` : 'no daily cap'} · ${nextMonthlyUncapped ? 'uncapped monthly' : `$${nextMonthlyUsdLimit}/mo`} (updated ${syncResult.affectedCount} developer(s), preserved ${syncResult.preservedCustomCount} custom override(s))`,
      before,
      after: {
        dailyUsdLimit: nextDailyUsdLimit,
        monthlyUsdLimit: nextMonthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
        resetCustomOverrides: Boolean(input.resetCustomOverrides),
        affectedCount: syncResult.affectedCount,
        preservedCustomCount: syncResult.preservedCustomCount,
        preservedLowerOverrideCount: syncResult.preservedLowerOverrideCount,
      },
    });

    const summary = (await getDeveloperAllowanceDefaultsSummary(services))!;
    const response: UpdateDeveloperAllowanceDefaultsResponse = {
      ...summary,
      dryRun: false,
      affectedCount: syncResult.affectedCount,
      preservedCustomCount: syncResult.preservedCustomCount,
      preservedLowerOverrideCount: syncResult.preservedLowerOverrideCount,
      sampleUsers: syncResult.sampleUsers,
    };
    return response;
  });
}
