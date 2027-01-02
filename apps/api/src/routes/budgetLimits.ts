import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_USER_DAILY_USD_LIMIT,
  DEFAULT_USER_MONTHLY_USD_LIMIT,
  UpdateBudgetLimitsSchema,
  UpdateDeveloperAllowanceDefaultsSchema,
  addDaysToDateKey,
  formatBlockReason,
  microUsdToUsd,
  isEvalClientSurface,
  resolveEffectiveMemberAllowance,
  resolvePersonBudgetStatus,
  type AllowanceSource,
  type BudgetLimitCounts,
  type BudgetLimitRule,
  type BudgetLimitsResponse,
  type BudgetPolicy,
  type BudgetStatus,
  type DeveloperAllowanceAlreadyOverUser,
  type DeveloperAllowanceDefaultsResponse,
  type DeveloperAllowanceOverrideScope,
  type EnforcementScope,
  type FinOpsEvent,
  type LiveCapPoolEntry,
  type LiveCapStatusCounts,
  type LiveCapStatusResponse,
  type LiveCapUserEntry,
  type PendingDeveloperAllowanceDefault,
  type ScopeBudgetMetrics,
  type TopUpRequest,
  type UpdateBudgetLimitsResponse,
  type UpdateDeveloperAllowanceDefaultsResponse,
  type User,
} from '@agy/shared';
import type { ScopeAggregate } from '../db/repository.js';
import {
  getDateKeyInTz,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  allowanceValuesMatch,
  getDeveloperAllowanceDefaultsSummary,
  hasScopeMemberDefaultOverride,
  syncInheritedMemberAllowances,
} from '../services/memberAllowanceSync.js';
import {
  buildMetrics,
  computeEffectiveUserStatus,
  getAuthenticatedUser,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  resolveReportScope,
  syncUserKeyLimitsToLiteLlm,
  type AppServices,
} from './context.js';

const COUNT_KEY = { bu: 'units', team: 'teams', user: 'people' } as const;

interface CapStatusUserRow extends LiveCapUserEntry {
  limitingScopeName: string | null;
  limitingScopePct: number | null;
  personalUtilizationPct: number | null;
  personalStatus: BudgetStatus;
}

interface CapStatusSharedPoolRow extends LiveCapPoolEntry {
  memberCount: number;
}

interface CapStatusCounts extends LiveCapStatusCounts {
  personalNearCapCount: number;
  personalDowngradedCount: number;
  personalAtCapCount: number;
  sharedPoolsNearCapCount: number;
  sharedPoolsDowngradedCount: number;
  sharedPoolsAtCapCount: number;
}

interface CapStatusResponse extends Omit<LiveCapStatusResponse, 'counts' | 'users'> {
  counts: CapStatusCounts;
  users: CapStatusUserRow[];
  sharedPools: CapStatusSharedPoolRow[];
}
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
    if (
      policy.monthlyUncapped &&
      (policy.dailyUsdLimit === null || policy.dailyUsdLimit === undefined)
    ) {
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
    const after: BudgetLimitRule = {
      alertPct1: input.alertPct1,
      downgradePct: input.downgradePct,
      hardStopPct: input.hardStopPct,
    };
    const updatedBy = resolveActorEmail(req, 'ops-admin');
    const changed = noCounts();

    const txOutcome = await services.repo.withTransaction(async () => {
      const orgs = await services.repo.listOrganizations();
      const org = orgs[0];
      if (!org) return { kind: 'no_org' as const };
      await services.repo.lockBudgetPolicyScope('org', org.orgId);
      const { orgPolicy, below } = await readBudgets(services, null);
      if (!orgPolicy) return { kind: 'no_org' as const };
      const before = ruleOf(orgPolicy);
      if (!sameRule(before, input.expected)) {
        return { kind: 'stale' as const };
      }
      if (sameRule(before, after)) {
        return { kind: 'unchanged' as const };
      }
      const targets = below.filter(
        (p): p is BudgetPolicy & { scopeType: 'bu' | 'team' | 'user' } =>
          p.scopeType !== 'org' && sameRule(ruleOf(p), before),
      );
      const updated = [
        ...(await services.repo.bulkUpdateBudgetPolicyThresholds([...targets, orgPolicy], {
          ...after,
          updatedBy,
        })),
      ];
      if (!updated.some((p) => p.scopeType === 'org' && p.scopeId === orgPolicy.scopeId)) {
        updated.push(
          await services.repo.upsertBudgetPolicy(orgPolicy.scopeType, orgPolicy.scopeId, {
            monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
            monthlyUncapped: orgPolicy.monthlyUncapped,
            ...after,
            alertPct2: Math.min(after.downgradePct, Math.max(after.alertPct1, orgPolicy.alertPct2)),
            updatedBy,
          }),
        );
      }
      return { kind: 'updated' as const, orgPolicy, before, savedPolicies: updated };
    });

    if (txOutcome.kind === 'no_org') return reply.code(404).send(NO_ORG);
    if (txOutcome.kind === 'stale') {
      return reply.code(409).send({ error: 'Somebody else changed these limits in the meantime', code: 'STALE_LIMITS' });
    }
    if (txOutcome.kind === 'updated') {
      const { orgPolicy, before, savedPolicies } = txOutcome;
      for (const p of savedPolicies) {
        if (p.scopeType === 'org') continue;
        changed[COUNT_KEY[p.scopeType]] += 1;
      }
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

const UNDO_WINDOW_MS = 24 * 60 * 60 * 1000;
const UndoDeveloperDefaultsBodySchema = z.object({
  undoToken: z.string().trim().min(1).max(256),
});

interface DeveloperDefaultUserUndoSnapshot {
  userId: string;
  prevDaily: number | null;
  prevMonthly: number;
  prevUncapped: boolean;
  prevSource: AllowanceSource;
  appliedDaily: number | null;
  appliedMonthly: number;
  appliedUncapped: boolean;
}

interface DeveloperDefaultUndoSnapshot {
  token: string;
  createdAt: string;
  orgId: string;
  applied: {
    dailyUsdLimit: number | null;
    monthlyUsdLimit: number;
    monthlyUncapped: boolean;
  };
  previous: {
    dailyUsdLimit: number | null;
    monthlyUsdLimit: number;
    monthlyUncapped: boolean;
  };
  userSnapshots: DeveloperDefaultUserUndoSnapshot[];
}

async function computeAffectedOrgDefaultUsers(
  services: AppServices,
  opts: {
    orgId: string;
    nextDailyUsdLimit: number | null;
    nextMonthlyUsdLimit: number;
    nextMonthlyUncapped: boolean;
    resetCustomOverrides: boolean;
    updatedBy: string;
  },
): Promise<
  Array<{
    user: User;
    existingPolicy: BudgetPolicy | null;
    prevDailyUsdLimit: number | null;
    prevMonthlyUsdLimit: number;
    prevMonthlyUncapped: boolean;
    nextDailyUsdLimit: number | null;
    nextMonthlyUsdLimit: number;
    nextMonthlyUncapped: boolean;
  }>
> {
  const [orgs, units, teams, activeUsers, policies, opsSettings] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers({ status: 'active' }),
    services.repo.listBudgetPolicies(),
    services.repo.getOpsSettings(),
  ]);
  const orgUsers = activeUsers.filter((u) => u.orgId === opts.orgId);
  const policyByKey = new Map<string, BudgetPolicy>(
    policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
  );
  const existingOrg = policyByKey.get(`org:${opts.orgId}`);
  const previewOrgPolicy: BudgetPolicy = existingOrg
    ? {
        ...existingOrg,
        defaultMemberDailyUsdLimit: opts.nextDailyUsdLimit,
        defaultMemberMonthlyUsdLimit: opts.nextMonthlyUsdLimit,
        defaultMemberMonthlyUncapped: opts.nextMonthlyUncapped,
      }
    : {
        policyId: `preview-org-${opts.orgId}`,
        scopeType: 'org',
        scopeId: opts.orgId,
        monthlyUsdLimit: 0,
        dailyUsdLimit: null,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        tempTopupUsd: 0,
        tempTopupExpiresAt: null,
        resetTimezone: opsSettings.defaultResetTimezone || 'UTC',
        defaultMemberDailyUsdLimit: opts.nextDailyUsdLimit,
        defaultMemberMonthlyUsdLimit: opts.nextMonthlyUsdLimit,
        defaultMemberMonthlyUncapped: opts.nextMonthlyUncapped,
        allowanceSource: 'inherited',
        updatedBy: opts.updatedBy,
        updatedAt: new Date().toISOString(),
      };
  policyByKey.set(`org:${opts.orgId}`, previewOrgPolicy);
  const effectiveOps = {
    ...opsSettings,
    defaultUserDailyUsdLimit: opts.nextDailyUsdLimit,
    ...(opts.nextMonthlyUncapped ? {} : { defaultUserMonthlyUsdLimit: opts.nextMonthlyUsdLimit }),
  };
  const orgById = new Map(orgs.map((o) => [o.orgId, o]));
  const buById = new Map(units.map((u) => [u.buId, u]));
  const teamById = new Map(teams.map((t) => [t.teamId, t]));

  const affected: Array<{
    user: User;
    existingPolicy: BudgetPolicy | null;
    prevDailyUsdLimit: number | null;
    prevMonthlyUsdLimit: number;
    prevMonthlyUncapped: boolean;
    nextDailyUsdLimit: number | null;
    nextMonthlyUsdLimit: number;
    nextMonthlyUncapped: boolean;
  }> = [];

  for (const user of orgUsers) {
    const userPolicy = policyByKey.get(`user:${user.userId}`) ?? null;
    const isCustom = userPolicy?.allowanceSource === 'custom';
    if (isCustom && !opts.resetCustomOverrides) continue;
    const scopeNames = {
      orgId: user.orgId,
      orgName: orgById.get(user.orgId)?.name,
      buId: user.buId,
      buName: buById.get(user.buId)?.name,
      teamId: user.teamId,
      teamName: teamById.get(user.teamId)?.name,
    };
    const prevResolved = resolveEffectiveMemberAllowance({
      userPolicy: null,
      teamPolicy: policyByKey.get(`team:${user.teamId}`) ?? null,
      buPolicy: policyByKey.get(`bu:${user.buId}`) ?? null,
      orgPolicy: existingOrg ?? null,
      opsSettings,
      scopeNames,
    });
    const resolved = resolveEffectiveMemberAllowance({
      userPolicy: null,
      teamPolicy: policyByKey.get(`team:${user.teamId}`) ?? null,
      buPolicy: policyByKey.get(`bu:${user.buId}`) ?? null,
      orgPolicy: previewOrgPolicy,
      opsSettings: effectiveOps,
      scopeNames,
    });
    const nextDaily = resolved.dailyUsdLimit;
    const nextUncapped = resolved.monthlyUncapped;
    const nextMonthly = nextUncapped ? 0 : resolved.monthlyUsdLimit;
    const limitsDiffer =
      userPolicy === null ||
      !allowanceValuesMatch(userPolicy, {
        dailyUsdLimit: nextDaily,
        monthlyUsdLimit: nextMonthly,
        monthlyUncapped: nextUncapped,
      });
    const sourceChanges = isCustom && opts.resetCustomOverrides;
    if (!limitsDiffer && !sourceChanges) continue;
    affected.push({
      user,
      existingPolicy: userPolicy,
      prevDailyUsdLimit: prevResolved.dailyUsdLimit,
      prevMonthlyUsdLimit: prevResolved.monthlyUncapped ? 0 : prevResolved.monthlyUsdLimit,
      prevMonthlyUncapped: prevResolved.monthlyUncapped,
      nextDailyUsdLimit: nextDaily,
      nextMonthlyUsdLimit: nextMonthly,
      nextMonthlyUncapped: nextUncapped,
    });
  }
  return affected;
}

  app.get('/api/v1/budgets/developer-defaults', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    const [summary, pendingDefault] = await Promise.all([
      getScopedDeveloperAllowanceDefaultsSummary(services, authUser),
      services.repo.getPendingDeveloperDefault(),
    ]);
    if (!summary) return reply.code(404).send(NO_ORG);
    const visiblePendingDefault =
      pendingDefault && authUser && authUser.role !== 'org_admin'
        ? { ...pendingDefault, updatedBy: null }
        : pendingDefault;
    return { ...summary, pendingDefault: visiblePendingDefault };
  });

  app.put('/api/v1/budgets/developer-defaults', async (req, reply) => {
    const input = parseOrReply(UpdateDeveloperAllowanceDefaultsSchema, req.body, reply);
    if (!input) return;

    const orgs = await services.repo.listOrganizations();
    const org = orgs[0];
    if (!org) return reply.code(404).send(NO_ORG);

    const nextMonthlyUncapped = Boolean(input.monthlyUncapped);
    const nextMonthlyUsdLimit = nextMonthlyUncapped ? 0 : input.monthlyUsdLimit;
    const nextDailyUsdLimit = input.dailyUsdLimit;
    const actorEmail = resolveActorEmail(req, 'ops-admin');

    if (input.dryRun === true) {
      const [summary, syncPreview, pendingDefault, affected] = await Promise.all([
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
        services.repo.getPendingDeveloperDefault(),
        nextDailyUsdLimit !== null && nextDailyUsdLimit >= 0
          ? computeAffectedOrgDefaultUsers(services, {
              orgId: org.orgId,
              nextDailyUsdLimit,
              nextMonthlyUsdLimit,
              nextMonthlyUncapped,
              resetCustomOverrides: Boolean(input.resetCustomOverrides),
              updatedBy: actorEmail,
            })
          : Promise.resolve([]),
      ]);
      if (!summary) return reply.code(404).send(NO_ORG);

      let alreadyOverNewLimitCount = 0;
      const sampleAlreadyOverUsers: DeveloperAllowanceAlreadyOverUser[] = [];
      if (nextDailyUsdLimit !== null && nextDailyUsdLimit >= 0 && affected.length > 0) {
        const now = new Date();
        const settings = await services.repo.getOpsSettings();
        const timeZone = normalizeTimeZone(settings.defaultResetTimezone);
        const cycleStart = normalizeBillingCycleStartDay(settings.billingCycleStartDay);
        const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, cycleStart);
        const affectedUserIds = affected.map((a) => a.user.userId);
        const [stored, exported, redisSnap] = await Promise.all([
          services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
          services.bqTelemetry.isFinOpsEnabled
            ? services.bqTelemetry
                .getScopeSpendSummary({ monthStartIso, dayStartIso })
                .catch(() => null)
            : Promise.resolve(null),
          services.budgetEngine.getLiveRedisSpendSnapshot(
            { orgIds: [], buIds: [], teamIds: [], userIds: affectedUserIds },
            now,
          ),
        ]);
        const overUsers: DeveloperAllowanceAlreadyOverUser[] = [];
        for (const item of affected) {
          if (item.nextDailyUsdLimit === null || item.nextDailyUsdLimit < 0) continue;
          const uid = item.user.userId;
          const dailyMicro = Math.max(
            stored.dailyByUser.get(uid) ?? 0,
            exported?.dailyByUser.get(uid) ?? 0,
            redisSnap.dailyByUser.get(uid) ?? 0,
          );
          const todaySpendUsd = Number(microUsdToUsd(dailyMicro).toFixed(4));
          if (todaySpendUsd >= item.nextDailyUsdLimit) {
            overUsers.push({
              userId: uid,
              email: item.user.email,
              displayName: item.user.displayName,
              todaySpendUsd,
            });
          }
        }
        overUsers.sort((a, b) => b.todaySpendUsd - a.todaySpendUsd);
        alreadyOverNewLimitCount = overUsers.length;
        sampleAlreadyOverUsers.push(...overUsers.slice(0, 5));
      }

      const response: UpdateDeveloperAllowanceDefaultsResponse = {
        ...summary,
        pendingDefault,
        dailyUsdLimit: nextDailyUsdLimit,
        monthlyUsdLimit: nextMonthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
        dryRun: true,
        affectedCount: syncPreview.affectedCount,
        preservedCustomCount: syncPreview.preservedCustomCount,
        preservedLowerOverrideCount: syncPreview.preservedLowerOverrideCount,
        sampleUsers: syncPreview.sampleUsers,
        alreadyOverNewLimitCount,
        sampleAlreadyOverUsers,
      };
      return response;
    }

    const beforeOps = await services.repo.getOpsSettings();
    const effectiveMode = input.effectiveMode ?? 'immediate';

    if (effectiveMode === 'tomorrow') {
      const now = new Date();
      const tz = normalizeTimeZone(beforeOps.defaultResetTimezone);
      const todayKey = getDateKeyInTz(now, tz);
      const scheduledForDate = addDaysToDateKey(todayKey, 1);
      const pendingDefault: PendingDeveloperAllowanceDefault = {
        dailyUsdLimit: nextDailyUsdLimit,
        monthlyUsdLimit: nextMonthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
        resetCustomOverrides: Boolean(input.resetCustomOverrides),
        effectiveDate: scheduledForDate,
        updatedBy: actorEmail,
        setAt: now.toISOString(),
      };
      await services.repo.setPendingDeveloperDefault(pendingDefault);
      const [summary, preview] = await Promise.all([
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
      await recordAdminAudit(services, req, {
        action: 'budget.developer_defaults_scheduled',
        targetType: 'org',
        targetId: org.orgId,
        summary: `Scheduled company developer allowance default (${nextDailyUsdLimit !== null ? `$${nextDailyUsdLimit}/day` : 'no daily cap'}, ${nextMonthlyUncapped ? 'uncapped monthly' : `$${nextMonthlyUsdLimit}/mo`}) to start on ${scheduledForDate}`,
        after: { ...pendingDefault, affectedCount: preview.affectedCount },
      });
      const response: UpdateDeveloperAllowanceDefaultsResponse = {
        ...(summary ?? (await getDeveloperAllowanceDefaultsSummary(services))!),
        pendingDefault,
        scheduledForDate,
        dryRun: false,
        affectedCount: preview.affectedCount,
        preservedCustomCount: preview.preservedCustomCount,
        preservedLowerOverrideCount: preview.preservedLowerOverrideCount,
        sampleUsers: preview.sampleUsers,
      };
      return response;
    }

    const undoToken = crypto.randomUUID();
    const {
      before,
      savedOrgPolicy,
      updatedOps,
      savedUserPolicies,
      syncPreview,
    } = await services.repo.withTransaction(async () => {
      await services.repo.lockBudgetPolicyScope('org', org.orgId);
      const freshOrgPolicy =
        (await services.repo.getBudgetPolicy('org', org.orgId)) ??
        makeFallbackPolicy('org', org.orgId);
      const freshOps = await services.repo.getOpsSettings();
      const txBefore = {
        dailyUsdLimit:
          freshOrgPolicy.defaultMemberDailyUsdLimit !== undefined &&
          freshOrgPolicy.defaultMemberDailyUsdLimit !== null
            ? freshOrgPolicy.defaultMemberDailyUsdLimit
            : freshOps.defaultUserDailyUsdLimit !== undefined
              ? freshOps.defaultUserDailyUsdLimit
              : DEFAULT_USER_DAILY_USD_LIMIT,
        monthlyUsdLimit:
          freshOrgPolicy.defaultMemberMonthlyUsdLimit ??
          freshOps.defaultUserMonthlyUsdLimit ??
          DEFAULT_USER_MONTHLY_USD_LIMIT,
        monthlyUncapped: Boolean(freshOrgPolicy.defaultMemberMonthlyUncapped),
      };

      const affectedBefore = await computeAffectedOrgDefaultUsers(services, {
        orgId: org.orgId,
        nextDailyUsdLimit,
        nextMonthlyUsdLimit,
        nextMonthlyUncapped,
        resetCustomOverrides: Boolean(input.resetCustomOverrides),
        updatedBy: actorEmail,
      });
      const preview = await syncInheritedMemberAllowances(services, {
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
      });
      const userSnapshots: DeveloperDefaultUserUndoSnapshot[] = affectedBefore.map((item) => ({
        userId: item.user.userId,
        prevDaily: item.existingPolicy ? item.existingPolicy.dailyUsdLimit : item.prevDailyUsdLimit,
        prevMonthly: item.existingPolicy
          ? item.existingPolicy.monthlyUncapped
            ? 0
            : item.existingPolicy.monthlyUsdLimit
          : item.prevMonthlyUsdLimit,
        prevUncapped: item.existingPolicy
          ? Boolean(item.existingPolicy.monthlyUncapped)
          : item.prevMonthlyUncapped,
        prevSource: item.existingPolicy?.allowanceSource ?? 'inherited',
        appliedDaily: item.nextDailyUsdLimit,
        appliedMonthly: item.nextMonthlyUsdLimit,
        appliedUncapped: item.nextMonthlyUncapped,
      }));

      const nextOrgPolicy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
        monthlyUsdLimit: freshOrgPolicy.monthlyUsdLimit,
        monthlyUncapped: freshOrgPolicy.monthlyUncapped,
        dailyUsdLimit: freshOrgPolicy.dailyUsdLimit,
        defaultMemberDailyUsdLimit: nextDailyUsdLimit,
        defaultMemberMonthlyUsdLimit: nextMonthlyUsdLimit,
        defaultMemberMonthlyUncapped: nextMonthlyUncapped,
        updatedBy: actorEmail,
      });
      const nextOps = await services.repo.upsertOpsSettings({
        defaultUserDailyUsdLimit: nextDailyUsdLimit,
        ...(nextMonthlyUncapped ? {} : { defaultUserMonthlyUsdLimit: nextMonthlyUsdLimit }),
        updatedBy: actorEmail,
      });
      const updatedUsers =
        affectedBefore.length > 0
          ? await services.repo.bulkUpdateDefaultAllowances(
              affectedBefore.map((item) => ({
                scopeId: item.user.userId,
                monthlyUsdLimit: item.nextMonthlyUncapped ? 0 : item.nextMonthlyUsdLimit,
                monthlyUncapped: item.nextMonthlyUncapped,
                dailyUsdLimit: item.nextDailyUsdLimit,
              })),
              actorEmail,
            )
          : [];
      await services.repo.clearPendingDeveloperDefault();

      const undoSnapshot: DeveloperDefaultUndoSnapshot = {
        token: undoToken,
        createdAt: new Date().toISOString(),
        orgId: org.orgId,
        applied: {
          dailyUsdLimit: nextDailyUsdLimit,
          monthlyUsdLimit: nextMonthlyUsdLimit,
          monthlyUncapped: nextMonthlyUncapped,
        },
        previous: txBefore,
        userSnapshots,
      };
      await services.repo.setLastDeveloperDefaultUndo(JSON.stringify(undoSnapshot));

      return {
        before: txBefore,
        savedOrgPolicy: nextOrgPolicy,
        updatedOps: nextOps,
        savedUserPolicies: updatedUsers,
        syncPreview: preview,
      };
    });

    await services.budgetEngine.syncPolicyToRedis(savedOrgPolicy);
    await services.budgetEngine.syncOpsSettingsToRedis(updatedOps);
    const REDIS_BATCH = 25;
    for (let i = 0; i < savedUserPolicies.length; i += REDIS_BATCH) {
      const batchIds = savedUserPolicies.slice(i, i + REDIS_BATCH).map((p) => p.scopeId);
      const freshPolicies = await services.repo.listBudgetPoliciesByScopeIds('user', batchIds);
      await Promise.all(
        freshPolicies.map(async (p) => {
          await services.budgetEngine.syncPolicyToRedis(p);
          await syncUserKeyLimitsToLiteLlm(services, p.scopeId, p);
        }),
      );
    }
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    const syncResult = {
      affectedCount: savedUserPolicies.length,
      preservedCustomCount: syncPreview.preservedCustomCount,
      preservedLowerOverrideCount: syncPreview.preservedLowerOverrideCount,
      sampleUsers: syncPreview.sampleUsers,
    };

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
      pendingDefault: null,
      undoToken,
      dryRun: false,
      affectedCount: syncResult.affectedCount,
      preservedCustomCount: syncResult.preservedCustomCount,
      preservedLowerOverrideCount: syncResult.preservedLowerOverrideCount,
      sampleUsers: syncResult.sampleUsers,
    };
    return response;
  });

  app.post('/api/v1/budgets/developer-defaults/undo', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization admins can undo a default allowance change.',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const input = parseOrReply(UndoDeveloperDefaultsBodySchema, req.body, reply);
    if (!input) return;

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const undoTxResult = await services.repo.withTransaction(async () => {
      const rawUndo = await services.repo.getLastDeveloperDefaultUndo();
      if (!rawUndo) {
        return {
          ok: false as const,
          statusCode: 404,
          code: 'NOT_FOUND',
          error: 'No recent default change is available to undo.',
        };
      }
      let snapshot: DeveloperDefaultUndoSnapshot;
      try {
        snapshot = JSON.parse(rawUndo) as DeveloperDefaultUndoSnapshot;
      } catch {
        await services.repo.setLastDeveloperDefaultUndo(null);
        return {
          ok: false as const,
          statusCode: 404,
          code: 'NOT_FOUND',
          error: 'No recent default change is available to undo.',
        };
      }
      const expectedBuf = Buffer.from(snapshot.token ?? '');
      const actualBuf = Buffer.from(input.undoToken);
      if (
        expectedBuf.length === 0 ||
        expectedBuf.length !== actualBuf.length ||
        !crypto.timingSafeEqual(expectedBuf, actualBuf)
      ) {
        return {
          ok: false as const,
          statusCode: 409,
          code: 'UNDO_TOKEN_MISMATCH',
          error: 'This undo token does not match the latest default change.',
        };
      }
      const createdMs = Date.parse(snapshot.createdAt);
      if (!Number.isFinite(createdMs) || Date.now() - createdMs > UNDO_WINDOW_MS) {
        await services.repo.claimLastDeveloperDefaultUndo(rawUndo);
        return {
          ok: false as const,
          statusCode: 409,
          code: 'UNDO_EXPIRED',
          error: 'This undo window expired after 24 hours.',
        };
      }

      const claimed = await services.repo.claimLastDeveloperDefaultUndo(rawUndo);
      if (!claimed) {
        return {
          ok: false as const,
          statusCode: 409,
          code: 'UNDO_ALREADY_CONSUMED',
          error: 'This default change was already undone or superseded.',
        };
      }

      await services.repo.lockBudgetPolicyScope('org', snapshot.orgId);
      let orgDefaultRestored = false;
      let restoredOrg: BudgetPolicy | null = null;
      let restoredOps: Awaited<ReturnType<AppServices['repo']['upsertOpsSettings']>> | null = null;
      const orgPolicy = await services.repo.getBudgetPolicy('org', snapshot.orgId);
      if (orgPolicy) {
        const orgDailyMatches =
          snapshot.applied.dailyUsdLimit === null
            ? (orgPolicy.defaultMemberDailyUsdLimit ?? null) === null
            : orgPolicy.defaultMemberDailyUsdLimit !== null &&
              orgPolicy.defaultMemberDailyUsdLimit !== undefined &&
              Math.abs(orgPolicy.defaultMemberDailyUsdLimit - snapshot.applied.dailyUsdLimit) < 1e-6;
        const orgUncappedMatches =
          Boolean(orgPolicy.defaultMemberMonthlyUncapped) === Boolean(snapshot.applied.monthlyUncapped);
        const orgMonthlyMatches = snapshot.applied.monthlyUncapped
          ? orgUncappedMatches
          : orgUncappedMatches &&
            Math.abs((orgPolicy.defaultMemberMonthlyUsdLimit ?? 0) - snapshot.applied.monthlyUsdLimit) < 1e-6;
        if (orgDailyMatches && orgMonthlyMatches) {
          restoredOrg = await services.repo.upsertBudgetPolicy('org', snapshot.orgId, {
            monthlyUsdLimit: orgPolicy.monthlyUsdLimit,
            monthlyUncapped: orgPolicy.monthlyUncapped,
            dailyUsdLimit: orgPolicy.dailyUsdLimit,
            defaultMemberDailyUsdLimit: snapshot.previous.dailyUsdLimit,
            defaultMemberMonthlyUsdLimit: snapshot.previous.monthlyUsdLimit,
            defaultMemberMonthlyUncapped: snapshot.previous.monthlyUncapped,
            updatedBy: actorEmail,
          });
          restoredOps = await services.repo.upsertOpsSettings({
            defaultUserDailyUsdLimit: snapshot.previous.dailyUsdLimit,
            ...(snapshot.previous.monthlyUncapped
              ? {}
              : { defaultUserMonthlyUsdLimit: snapshot.previous.monthlyUsdLimit }),
            updatedBy: actorEmail,
          });
          orgDefaultRestored = true;
        }
      }

      const sortedSnapshots = [...snapshot.userSnapshots].sort((a, b) =>
        a.userId.localeCompare(b.userId),
      );
      let restoredCount = 0;
      let skippedChangedCount = 0;
      const restoredPolicies: BudgetPolicy[] = [];
      for (const snap of sortedSnapshots) {
        await services.repo.lockBudgetPolicyScope('user', snap.userId);
        const cur = await services.repo.getBudgetPolicy('user', snap.userId);
        if (
          !cur ||
          (cur.allowanceSource ?? 'inherited') !== 'inherited' ||
          !allowanceValuesMatch(cur, {
            dailyUsdLimit: snap.appliedDaily,
            monthlyUsdLimit: snap.appliedMonthly,
            monthlyUncapped: snap.appliedUncapped,
          })
        ) {
          skippedChangedCount += 1;
          continue;
        }
        // Update ONLY allowance columns inside the locked tx so concurrent top-ups,
        // rate limits, and model allowlists remain intact.
        const restored = await services.repo.upsertBudgetPolicy('user', snap.userId, {
          monthlyUsdLimit: snap.prevUncapped ? 0 : snap.prevMonthly,
          monthlyUncapped: snap.prevUncapped,
          dailyUsdLimit: snap.prevDaily,
          allowanceSource: snap.prevSource,
          updatedBy: actorEmail,
        });
        restoredPolicies.push(restored);
        restoredCount += 1;
      }

      return {
        ok: true as const,
        snapshot,
        orgDefaultRestored,
        restoredOrg,
        restoredOps,
        restoredPolicies,
        restoredCount,
        skippedChangedCount,
      };
    });

    if (!undoTxResult.ok) {
      return reply.code(undoTxResult.statusCode).send({
        error: undoTxResult.error,
        code: undoTxResult.code,
      });
    }

    const {
      snapshot,
      orgDefaultRestored,
      restoredOrg,
      restoredOps,
      restoredPolicies,
      restoredCount,
      skippedChangedCount,
    } = undoTxResult;

    if (restoredOrg) {
      await services.budgetEngine.syncPolicyToRedis(restoredOrg);
    }
    if (restoredOps) {
      await services.budgetEngine.syncOpsSettingsToRedis(restoredOps);
    }

    const REDIS_BATCH = 25;
    for (let i = 0; i < restoredPolicies.length; i += REDIS_BATCH) {
      const batch = restoredPolicies.slice(i, i + REDIS_BATCH);
      await Promise.all(
        batch.map(async (p) => {
          await services.budgetEngine.syncPolicyToRedis(p);
          await syncUserKeyLimitsToLiteLlm(services, p.scopeId, p);
        }),
      );
    }

    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    await recordAdminAudit(services, req, {
      action: 'budget.developer_defaults_undo',
      targetType: 'org',
      targetId: snapshot.orgId,
      summary: `Undid the latest developer allowance default change (restored ${restoredCount}, skipped ${skippedChangedCount} changed since then)`,
      before: snapshot.applied,
      after: {
        ...snapshot.previous,
        orgDefaultRestored,
        restoredCount,
        skippedChangedCount,
      },
    });

    const summary = await getDeveloperAllowanceDefaultsSummary(services);
    return {
      ok: true,
      orgDefaultRestored,
      restoredCount,
      skippedChangedCount,
      summary,
    };
  });

  app.delete('/api/v1/budgets/developer-defaults/pending', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization admins can cancel a scheduled default allowance change.',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const existing = await services.repo.getPendingDeveloperDefault();
    await services.repo.clearPendingDeveloperDefault();
    if (existing) {
      const orgs = await services.repo.listOrganizations();
      await recordAdminAudit(services, req, {
        action: 'budget.developer_defaults_pending_canceled',
        targetType: 'org',
        targetId: orgs[0]?.orgId ?? 'default',
        summary: `Canceled the developer allowance default scheduled for ${existing.effectiveDate}`,
        before: existing,
      });
    }
    return { ok: true, canceled: Boolean(existing), pendingDefault: null };
  });

  const CapStatusQuerySchema = z.object({
    scopeType: z.enum(['org', 'bu', 'team', 'user']).optional(),
    scopeId: z.string().trim().min(1).max(128).optional(),
    includeHealthy: z
      .union([z.boolean(), z.string()])
      .transform((v) => v === true || v === 'true' || v === '1')
      .optional()
      .default(false),
    limit: z.coerce.number().int().min(1).max(500).optional().default(100),
  });

  const STATUS_SEVERITY_RANK: Record<BudgetStatus, number> = {
    blocked: 3,
    downgraded: 2,
    alert: 1,
    healthy: 0,
  };

  function mergeScopeAgg(
    sqlAgg: ScopeAggregate | undefined,
    bqAgg: ScopeAggregate | undefined,
    redisMicro: number,
  ): ScopeAggregate | undefined {
    const spendMicroUsd = Math.max(
      sqlAgg?.spendMicroUsd ?? 0,
      bqAgg?.spendMicroUsd ?? 0,
      redisMicro,
    );
    const requestCount = Math.max(sqlAgg?.requestCount ?? 0, bqAgg?.requestCount ?? 0);
    const downgradedCount = Math.max(sqlAgg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0);
    const blockedCount = Math.max(sqlAgg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0);
    if (
      !sqlAgg &&
      !bqAgg &&
      spendMicroUsd <= 0 &&
      requestCount <= 0 &&
      downgradedCount <= 0 &&
      blockedCount <= 0
    ) {
      return undefined;
    }
    return { spendMicroUsd, requestCount, downgradedCount, blockedCount };
  }

  // Live budget cap & active block monitor merging Redis daily/inflight counters,
  // SQL/BigQuery rollups, last-24h blocked events, and pending top-up requests.
  app.get('/api/v1/budgets/cap-status', async (req, reply) => {
    const query = parseOrReply(CapStatusQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    const now = new Date();
    const [orgs, bus, teams, allActiveUsers, policies, opsSettings] = await Promise.all([
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listUsers({ status: 'active' }),
      services.repo.listBudgetPolicies(),
      services.repo.getOpsSettings(),
    ]);

    const teamBuById = new Map(teams.map((t) => [t.teamId, t.buId]));
    const userById = new Map(allActiveUsers.map((u) => [u.userId, u]));
    const scopeRes = resolveReportScope(
      { scopeType: query.scopeType, scopeId: query.scopeId },
      authUser,
      {
        teamBuId: (teamId) => teamBuById.get(teamId),
        person: (userId) => {
          const u = userById.get(userId);
          return u ? { teamId: u.teamId, buId: u.buId } : undefined;
        },
        defaultScopeId: (st) => {
          if (st === 'bu') return authUser?.buId || bus[0]?.buId || '';
          if (st === 'team') return authUser?.teamId || teams[0]?.teamId || '';
          if (st === 'user') return authUser?.userId || allActiveUsers[0]?.userId || '';
          return orgs[0]?.orgId || '';
        },
      },
      { widerThanTeam: 'narrow' },
    );
    if (!scopeRes.allowed) {
      return reply.code(403).send({ error: scopeRes.error, code: scopeRes.code });
    }

    const visibleUsers = allActiveUsers.filter((u) => {
      if (scopeRes.scopeType === 'user') return u.userId === scopeRes.scopeId;
      if (scopeRes.scopeType === 'team') return u.teamId === scopeRes.scopeId;
      if (scopeRes.scopeType === 'bu') return u.buId === scopeRes.scopeId;
      return !scopeRes.scopeId || u.orgId === scopeRes.scopeId;
    });

    const canSeePoolTier = (tier: 'org' | 'bu' | 'team'): boolean => {
      if (!authUser) return true;
      if (
        authUser.role === 'org_admin' ||
        authUser.role === 'finops_viewer' ||
        authUser.role === 'security_auditor'
      ) {
        return true;
      }
      if (authUser.role === 'bu_admin') return tier === 'bu' || tier === 'team';
      if (authUser.role === 'team_manager') return tier === 'team';
      return false;
    };

    const visibleTeams = teams.filter((t) => {
      if (!canSeePoolTier('team')) return false;
      if (scopeRes.scopeType === 'user') return false;
      if (scopeRes.scopeType === 'team') return t.teamId === scopeRes.scopeId;
      if (scopeRes.scopeType === 'bu') return t.buId === scopeRes.scopeId;
      return !scopeRes.scopeId || t.orgId === scopeRes.scopeId;
    });

    const visibleBus = bus.filter((b) => {
      if (!canSeePoolTier('bu')) return false;
      if (scopeRes.scopeType === 'team' || scopeRes.scopeType === 'user') return false;
      if (scopeRes.scopeType === 'bu') return b.buId === scopeRes.scopeId;
      return !scopeRes.scopeId || b.orgId === scopeRes.scopeId;
    });

    const visibleOrgs = orgs.filter((o) => {
      if (!canSeePoolTier('org')) return false;
      if (scopeRes.scopeType !== 'org') return false;
      return !scopeRes.scopeId || o.orgId === scopeRes.scopeId;
    });

    const ancestorOrgIds = Array.from(
      new Set([
        ...visibleOrgs.map((o) => o.orgId),
        ...visibleBus.map((b) => b.orgId),
        ...visibleTeams.map((t) => t.orgId),
        ...visibleUsers.map((u) => u.orgId),
      ]),
    );
    const ancestorBuIds = Array.from(
      new Set([
        ...visibleBus.map((b) => b.buId),
        ...visibleTeams.map((t) => t.buId),
        ...visibleUsers.map((u) => u.buId),
      ]),
    );
    const ancestorTeamIds = Array.from(
      new Set([...visibleTeams.map((t) => t.teamId), ...visibleUsers.map((u) => u.teamId)]),
    );
    const visibleUserIds = visibleUsers.map((u) => u.userId);

    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const since24hIso = new Date(now.getTime() - 24 * 3_600_000).toISOString();

    const finopsBlockFilter = {
      sinceIso: since24hIso,
      budgetAction: 'BLOCK' as const,
      limit: 500,
      ...(scopeRes.scopeType === 'bu' ? { buId: scopeRes.scopeId } : {}),
      ...(scopeRes.scopeType === 'team' ? { teamId: scopeRes.scopeId } : {}),
      ...(scopeRes.scopeType === 'user' ? { userId: scopeRes.scopeId } : {}),
    };

    const [sqlRollup, bqRollup, redisSnap, sqlBlocksRes, bqBlocksRes, pendingTopupsRaw] =
      await Promise.all([
        services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
        services.bqTelemetry.isFinOpsEnabled
          ? services.bqTelemetry
              .getScopeSpendSummary({ monthStartIso, dayStartIso })
              .catch(() => null)
          : Promise.resolve(null),
        services.budgetEngine.getLiveRedisSpendSnapshot(
          {
            orgIds: ancestorOrgIds,
            buIds: ancestorBuIds,
            teamIds: ancestorTeamIds,
            userIds: visibleUserIds,
          },
          now,
        ),
        services.repo.listFinOpsEvents(finopsBlockFilter).catch(() => ({ events: [], total: 0 })),
        services.bqTelemetry.isFinOpsEnabled
          ? services.bqTelemetry
              .listFinOpsEvents(finopsBlockFilter)
              .catch(() => ({ events: [], total: 0 }))
          : Promise.resolve({ events: [] as FinOpsEvent[], total: 0 }),
        services.repo.listTopUpRequests({ status: 'pending', limit: 500 }).catch(() => [] as TopUpRequest[]),
      ]);

    const localInflightMicroUsd = (scope: EnforcementScope, scopeId: string): number =>
      services.budgetEngine.getLocalInflightMicroUsd(
        scope,
        scopeId,
        now,
        billingCycleStartDay,
        timeZone,
      );

    const orgById = new Map(orgs.map((o) => [o.orgId, o]));
    const buById = new Map(bus.map((b) => [b.buId, b]));
    const teamById = new Map(teams.map((t) => [t.teamId, t]));
    const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
    const getPolicy = (scopeType: 'org' | 'bu' | 'team' | 'user', scopeId: string): BudgetPolicy =>
      policyByKey.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);

    const orgMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const orgId of ancestorOrgIds) {
      orgMetricsById.set(
        orgId,
        buildMetrics({
          policy: getPolicy('org', orgId),
          agg: mergeScopeAgg(
            sqlRollup.monthlyByOrg.get(orgId),
            bqRollup?.monthlyByOrg.get(orgId),
            redisSnap.monthlyByOrg.get(orgId) ?? 0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: Math.max(
            localInflightMicroUsd('org_monthly', orgId),
            redisSnap.inflightMonthlyByOrg.get(orgId) ?? 0,
          ),
          now,
        }),
      );
    }

    const buMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const buId of ancestorBuIds) {
      buMetricsById.set(
        buId,
        buildMetrics({
          policy: getPolicy('bu', buId),
          agg: mergeScopeAgg(
            sqlRollup.monthlyByBu.get(buId),
            bqRollup?.monthlyByBu.get(buId),
            redisSnap.monthlyByBu.get(buId) ?? 0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: Math.max(
            localInflightMicroUsd('bu_monthly', buId),
            redisSnap.inflightMonthlyByBu.get(buId) ?? 0,
          ),
          now,
        }),
      );
    }

    const teamMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const teamId of ancestorTeamIds) {
      teamMetricsById.set(
        teamId,
        buildMetrics({
          policy: getPolicy('team', teamId),
          agg: mergeScopeAgg(
            sqlRollup.monthlyByTeam.get(teamId),
            bqRollup?.monthlyByTeam.get(teamId),
            redisSnap.monthlyByTeam.get(teamId) ?? 0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: Math.max(
            localInflightMicroUsd('team_monthly', teamId),
            redisSnap.inflightMonthlyByTeam.get(teamId) ?? 0,
          ),
          now,
        }),
      );
    }

    // Latest blocked event per user in the last 24h (merged across SQL + BigQuery)
    const lastBlockByUser = new Map<string, FinOpsEvent>();
    for (const ev of [...sqlBlocksRes.events, ...bqBlocksRes.events]) {
      // Test runs use a person's identity, but a block there did not stop that person.
      if (!ev.userId || isEvalClientSurface(ev.clientSurface)) continue;
      const prev = lastBlockByUser.get(ev.userId);
      if (!prev || Date.parse(ev.eventTs) > Date.parse(prev.eventTs)) {
        lastBlockByUser.set(ev.userId, ev);
      }
    }

    // Scope-filtered pending top-up requests indexed by scopeType:scopeId
    const visibleUserIdSet = new Set(visibleUserIds);
    const visibleTeamIdSet = new Set(visibleTeams.map((t) => t.teamId));
    const visibleBuIdSet = new Set(visibleBus.map((b) => b.buId));
    const visiblePendingRequests = pendingTopupsRaw.filter((r) => {
      if (r.scopeType === 'user') return visibleUserIdSet.has(r.scopeId);
      if (r.scopeType === 'team') return visibleTeamIdSet.has(r.scopeId);
      if (r.scopeType === 'bu') return visibleBuIdSet.has(r.scopeId);
      return false;
    });
    const pendingByScopeKey = new Map<string, TopUpRequest>();
    for (const r of visiblePendingRequests) {
      const k = `${r.scopeType}:${r.scopeId}`;
      const existing = pendingByScopeKey.get(k);
      if (!existing || Date.parse(r.createdAt) > Date.parse(existing.createdAt)) {
        pendingByScopeKey.set(k, r);
      }
    }

    // Count active users under each pool
    const userCountByOrg = new Map<string, number>();
    const userCountByBu = new Map<string, number>();
    const userCountByTeam = new Map<string, number>();
    for (const u of visibleUsers) {
      userCountByOrg.set(u.orgId, (userCountByOrg.get(u.orgId) ?? 0) + 1);
      userCountByBu.set(u.buId, (userCountByBu.get(u.buId) ?? 0) + 1);
      userCountByTeam.set(u.teamId, (userCountByTeam.get(u.teamId) ?? 0) + 1);
    }

    const pools: LiveCapPoolEntry[] = [];
    const pushPoolIfConstrained = (
      scopeType: 'org' | 'bu' | 'team',
      scopeId: string,
      scopeName: string,
      parentName: string | null,
      metrics: ScopeBudgetMetrics | undefined,
      affectedUserCount: number,
    ) => {
      if (!metrics) return;
      if (!query.includeHealthy && metrics.status === 'healthy') return;
      const pending = pendingByScopeKey.get(`${scopeType}:${scopeId}`);
      const redactPool = !canSeePoolTier(scopeType);
      pools.push({
        scopeType,
        scopeId,
        scopeName,
        parentName,
        status: metrics.status,
        monthlySpendUsd: redactPool ? 0 : metrics.monthlySpendUsd,
        inflightUsd: redactPool ? 0 : metrics.inflightUsd,
        effectiveLimitUsd: redactPool ? 0 : metrics.effectiveLimitUsd,
        monthlyUncapped: Boolean(metrics.monthlyUncapped),
        utilizationPct: redactPool ? 0 : metrics.utilizationPct,
        activeTopupUsd: redactPool ? 0 : metrics.activeTopupUsd,
        topupExpiresAt: redactPool ? null : metrics.topupExpiresAt,
        affectedUserCount,
        pendingRequestId: redactPool ? null : (pending?.requestId ?? null),
        pendingRequestedUsd: redactPool ? null : (pending?.requestedUsd ?? null),
      });
    };

    for (const o of visibleOrgs) {
      pushPoolIfConstrained(
        'org',
        o.orgId,
        o.name,
        null,
        orgMetricsById.get(o.orgId),
        userCountByOrg.get(o.orgId) ?? 0,
      );
    }
    for (const b of visibleBus) {
      pushPoolIfConstrained(
        'bu',
        b.buId,
        b.name,
        orgById.get(b.orgId)?.name ?? null,
        buMetricsById.get(b.buId),
        userCountByBu.get(b.buId) ?? 0,
      );
    }
    for (const t of visibleTeams) {
      pushPoolIfConstrained(
        'team',
        t.teamId,
        t.name,
        buById.get(t.buId)?.name ?? null,
        teamMetricsById.get(t.teamId),
        userCountByTeam.get(t.teamId) ?? 0,
      );
    }

    pools.sort((a, b) => {
      const sev = STATUS_SEVERITY_RANK[b.status] - STATUS_SEVERITY_RANK[a.status];
      if (sev !== 0) return sev;
      if (b.utilizationPct !== a.utilizationPct) return b.utilizationPct - a.utilizationPct;
      if (b.monthlySpendUsd !== a.monthlySpendUsd) return b.monthlySpendUsd - a.monthlySpendUsd;
      return a.scopeName.localeCompare(b.scopeName);
    });

    let blockedUsers = 0;
    let downgradedUsers = 0;
    let nearCapUsers = 0;
    let personalNearCapCount = 0;
    let personalDowngradedCount = 0;
    let personalAtCapCount = 0;
    const users: CapStatusUserRow[] = [];

    for (const u of visibleUsers) {
      const settledDailyMicro = Math.max(
        sqlRollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup?.dailyByUser.get(u.userId) ?? 0,
        redisSnap.dailyByUser.get(u.userId) ?? 0,
      );
      const dailyInflightMicro = Math.max(
        localInflightMicroUsd('user_daily', u.userId),
        redisSnap.inflightDailyByUser.get(u.userId) ?? 0,
      );
      const effectiveDailyMicro = settledDailyMicro + dailyInflightMicro;
      const metrics = buildMetrics({
        policy: getPolicy('user', u.userId),
        agg: mergeScopeAgg(
          sqlRollup.monthlyByUser.get(u.userId),
          bqRollup?.monthlyByUser.get(u.userId),
          redisSnap.monthlyByUser.get(u.userId) ?? 0,
        ),
        dailyMicroUsd: effectiveDailyMicro,
        inflightMicroUsd: Math.max(
          localInflightMicroUsd('user_monthly', u.userId),
          redisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
        ),
        now,
      });

      const { effectiveStatus, limitingScope } = computeEffectiveUserStatus({
        userMetrics: metrics,
        teamMetrics: teamMetricsById.get(u.teamId),
        buMetrics: buMetricsById.get(u.buId),
        orgMetrics: orgMetricsById.get(u.orgId),
      });

      // Blocked and downgraded count by effect (a shared pool really stops/downgrades the person),
      // while near-cap counts only the person's own limits so a near-cap pool does not inflate people counts.
      const personalStatus = metrics.status;
      const displayStatus = resolvePersonBudgetStatus(effectiveStatus, personalStatus);

      if (displayStatus === 'blocked') blockedUsers += 1;
      else if (displayStatus === 'downgraded') downgradedUsers += 1;
      else if (displayStatus === 'alert') nearCapUsers += 1;

      if (personalStatus === 'blocked') personalAtCapCount += 1;
      else if (personalStatus === 'downgraded') personalDowngradedCount += 1;
      else if (personalStatus === 'alert') personalNearCapCount += 1;

      const lastBlock = lastBlockByUser.get(u.userId);
      if (!query.includeHealthy && displayStatus === 'healthy' && !lastBlock) {
        continue;
      }

      const personalPctCandidates = [
        metrics.dailyUtilizationPct !== null && Number.isFinite(metrics.dailyUtilizationPct)
          ? metrics.dailyUtilizationPct
          : null,
        !metrics.monthlyUncapped && Number.isFinite(metrics.utilizationPct)
          ? metrics.utilizationPct
          : null,
      ].filter((v): v is number => v !== null);
      const personalUtilizationPct =
        personalPctCandidates.length > 0 ? Math.max(...personalPctCandidates) : null;

      const buName = buById.get(u.buId)?.name ?? u.buId;
      const teamName = teamById.get(u.teamId)?.name ?? u.teamId;
      const orgName = orgById.get(u.orgId)?.name ?? u.orgId;
      let limitingScopeName: string | null = null;
      let limitingScopePct: number | null = null;
      if (limitingScope === 'user_daily') {
        limitingScopeName = 'Daily allowance';
        limitingScopePct = metrics.dailyUtilizationPct;
      } else if (limitingScope === 'user_monthly') {
        limitingScopeName = 'Monthly allowance';
        limitingScopePct = metrics.monthlyUncapped ? null : metrics.utilizationPct;
      } else if (limitingScope === 'team_monthly') {
        limitingScopeName = teamName;
        limitingScopePct = canSeePoolTier('team')
          ? (teamMetricsById.get(u.teamId)?.utilizationPct ?? null)
          : null;
      } else if (limitingScope === 'bu_monthly') {
        limitingScopeName = buName;
        limitingScopePct = canSeePoolTier('bu')
          ? (buMetricsById.get(u.buId)?.utilizationPct ?? null)
          : null;
      } else if (limitingScope === 'org_monthly') {
        limitingScopeName = orgName;
        limitingScopePct = canSeePoolTier('org')
          ? (orgMetricsById.get(u.orgId)?.utilizationPct ?? null)
          : null;
      }

      let lastBlockCategory: LiveCapUserEntry['lastBlockCategory'] = null;
      let lastBlockReason: string | null = null;
      let lastBlockErrorCode: string | null = null;
      let lastBlockScope: string | null = null;
      let lastBlockAt: string | null = null;

      if (lastBlock) {
        lastBlockAt = lastBlock.eventTs;
        lastBlockErrorCode = lastBlock.errorCode?.trim() || null;
        lastBlockScope = lastBlock.triggeredScope?.trim() || null;
        const formatted = formatBlockReason({
          errorCode: lastBlockErrorCode,
          triggeredScope: lastBlockScope,
          httpStatus: lastBlock.httpStatus,
          budgetAction: lastBlock.budgetAction,
        });
        lastBlockCategory = formatted.category;
        lastBlockReason = formatted.label;
      } else if (effectiveStatus === 'blocked' && limitingScope) {
        const formatted = formatBlockReason({
          errorCode: 'BUDGET_EXCEEDED',
          triggeredScope: limitingScope,
          httpStatus: 429,
          budgetAction: 'BLOCK',
        });
        lastBlockScope = limitingScope;
        lastBlockCategory = formatted.category;
        lastBlockReason = formatted.label;
      }

      const pending = pendingByScopeKey.get(`user:${u.userId}`);
      users.push({
        userId: u.userId,
        email: u.email,
        displayName: u.displayName,
        role: u.role,
        buId: u.buId,
        buName,
        teamId: u.teamId,
        teamName,
        status: personalStatus,
        effectiveStatus,
        limitingScope,
        limitingScopeName,
        limitingScopePct,
        personalUtilizationPct,
        personalStatus,
        dailySpendUsd: microUsdToUsd(settledDailyMicro),
        dailyInflightUsd: microUsdToUsd(dailyInflightMicro),
        dailyLimitUsd: metrics.dailyLimitUsd,
        dailyUtilizationPct: metrics.dailyUtilizationPct,
        monthlySpendUsd: metrics.monthlySpendUsd,
        monthlyLimitUsd: metrics.effectiveLimitUsd,
        monthlyUncapped: Boolean(metrics.monthlyUncapped),
        monthlyUtilizationPct: metrics.utilizationPct,
        activeTopupUsd: metrics.activeTopupUsd,
        topupExpiresAt: metrics.topupExpiresAt,
        lastBlockAt,
        lastBlockErrorCode,
        lastBlockScope,
        lastBlockCategory,
        lastBlockReason,
        pendingRequestId: pending?.requestId ?? null,
        pendingRequestedUsd: pending?.requestedUsd ?? null,
      });
    }

    users.sort((a, b) => {
      const sev =
        STATUS_SEVERITY_RANK[b.effectiveStatus] - STATUS_SEVERITY_RANK[a.effectiveStatus];
      if (sev !== 0) return sev;
      const personalSev =
        STATUS_SEVERITY_RANK[b.personalStatus] - STATUS_SEVERITY_RANK[a.personalStatus];
      if (personalSev !== 0) return personalSev;
      const aDaily = a.dailyUtilizationPct ?? -1;
      const bDaily = b.dailyUtilizationPct ?? -1;
      if (bDaily !== aDaily) return bDaily - aDaily;
      if (b.monthlyUtilizationPct !== a.monthlyUtilizationPct) {
        return b.monthlyUtilizationPct - a.monthlyUtilizationPct;
      }
      const aBlockMs = a.lastBlockAt ? Date.parse(a.lastBlockAt) : 0;
      const bBlockMs = b.lastBlockAt ? Date.parse(b.lastBlockAt) : 0;
      if (bBlockMs !== aBlockMs) return bBlockMs - aBlockMs;
      if (b.dailySpendUsd !== a.dailySpendUsd) return b.dailySpendUsd - a.dailySpendUsd;
      return a.displayName.localeCompare(b.displayName);
    });

    const constrainedPoolsList = pools.filter((p) => p.status !== 'healthy');
    const sharedPoolsNearCapCount = constrainedPoolsList.filter((p) => p.status === 'alert').length;
    const sharedPoolsDowngradedCount = constrainedPoolsList.filter(
      (p) => p.status === 'downgraded',
    ).length;
    const sharedPoolsAtCapCount = constrainedPoolsList.filter((p) => p.status === 'blocked').length;
    const sharedPools: CapStatusSharedPoolRow[] = constrainedPoolsList.map((p) => ({
      ...p,
      memberCount: p.affectedUserCount,
    }));

    const response: CapStatusResponse = {
      updatedAt: now.toISOString(),
      counts: {
        blockedUsers,
        downgradedUsers,
        nearCapUsers,
        constrainedPools: constrainedPoolsList.length,
        pendingRequests: visiblePendingRequests.length,
        totalActiveUsers: visibleUsers.length,
        personalNearCapCount,
        personalDowngradedCount,
        personalAtCapCount,
        sharedPoolsNearCapCount,
        sharedPoolsDowngradedCount,
        sharedPoolsAtCapCount,
      },
      users: users.slice(0, query.limit),
      pools,
      sharedPools,
    };
    return response;
  });
}
