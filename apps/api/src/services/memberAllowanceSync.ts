import {
  DEFAULT_DOWNGRADE_MAP,
  resolveEffectiveMemberAllowance,
  type BudgetPolicy,
  type DeveloperAllowanceDefaultsResponse,
  type DeveloperAllowanceOverrideScope,
  type DeveloperAllowanceSampleUser,
  type EffectiveMemberAllowance,
  type OpsSettings,
  type User,
} from '@agy/shared';
import type { ControlPlaneRepository } from '../db/repository.js';
import type { AppServices } from '../routes/context.js';

const REDIS_SYNC_BATCH_SIZE = 25;
const MAX_SAMPLE_USERS = 20;

export interface ScopeMemberDefaultOverrideInput {
  defaultMemberDailyUsdLimit?: number | null;
  defaultMemberMonthlyUsdLimit?: number | null;
  defaultMemberMonthlyUncapped?: boolean | null;
}

export interface SyncInheritedMemberAllowancesOptions {
  scopeType: 'org' | 'bu' | 'team';
  scopeId: string;
  dryRun?: boolean;
  resetCustomOverrides?: boolean;
  updatedBy: string;
  /** Optional unsaved scope default preview used when `dryRun: true`. */
  overrideScopeDefaults?: ScopeMemberDefaultOverrideInput;
}

export interface SyncInheritedMemberAllowancesResult {
  dryRun: boolean;
  affectedCount: number;
  preservedCustomCount: number;
  preservedLowerOverrideCount: number;
  syncedRedisCount: number;
  sampleUsers: DeveloperAllowanceSampleUser[];
}

export function hasScopeMemberDefaultOverride(
  policy: Pick<
    BudgetPolicy,
    'defaultMemberDailyUsdLimit' | 'defaultMemberMonthlyUsdLimit' | 'defaultMemberMonthlyUncapped'
  > | null | undefined,
): boolean {
  if (!policy) return false;
  return (
    (policy.defaultMemberDailyUsdLimit !== null &&
      policy.defaultMemberDailyUsdLimit !== undefined) ||
    (policy.defaultMemberMonthlyUsdLimit !== null &&
      policy.defaultMemberMonthlyUsdLimit !== undefined) ||
    policy.defaultMemberMonthlyUncapped === true
  );
}

export function allowanceValuesMatch(
  policy: Pick<BudgetPolicy, 'dailyUsdLimit' | 'monthlyUsdLimit' | 'monthlyUncapped'>,
  target: { dailyUsdLimit: number | null; monthlyUsdLimit: number; monthlyUncapped: boolean },
): boolean {
  const curUncapped = Boolean(policy.monthlyUncapped);
  const nextUncapped = Boolean(target.monthlyUncapped);
  const sameMonthly = nextUncapped
    ? curUncapped
    : !curUncapped && Math.abs(policy.monthlyUsdLimit - target.monthlyUsdLimit) < 1e-6;
  const curDaily = policy.dailyUsdLimit ?? null;
  const nextDaily = target.dailyUsdLimit ?? null;
  const sameDaily =
    nextDaily === null
      ? curDaily === null
      : curDaily !== null && Math.abs(curDaily - nextDaily) < 1e-6;
  return sameMonthly && sameDaily;
}

/**
 * Resolves the inherited per-developer allowance for a given `(orgId, buId, teamId)`
 * scope chain (`Team -> BU -> Org -> ops_settings -> fallback`).
 */
export async function resolveInheritedAllowanceForScope(
  repo: ControlPlaneRepository,
  scope: { orgId: string; buId: string; teamId: string },
): Promise<EffectiveMemberAllowance> {
  const [orgPolicy, buPolicy, teamPolicy, opsSettings] = await Promise.all([
    repo.getBudgetPolicy('org', scope.orgId),
    repo.getBudgetPolicy('bu', scope.buId),
    repo.getBudgetPolicy('team', scope.teamId),
    repo.getOpsSettings(),
  ]);
  return resolveEffectiveMemberAllowance({
    userPolicy: null,
    teamPolicy,
    buPolicy,
    orgPolicy,
    opsSettings,
    scopeNames: {
      orgId: scope.orgId,
      buId: scope.buId,
      teamId: scope.teamId,
    },
  });
}

/**
 * Summarizes the organization's cascading developer allowance defaults, user coverage counts,
 * and any Business Unit / Team scope overrides.
 */
export async function getDeveloperAllowanceDefaultsSummary(
  services: AppServices,
): Promise<DeveloperAllowanceDefaultsResponse | null> {
  const [orgs, units, teams, activeUsers, policies, opsSettings] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers({ status: 'active' }),
    services.repo.listBudgetPolicies(),
    services.repo.getOpsSettings(),
  ]);

  const org = orgs[0];
  if (!org) return null;

  const orgUnits = units.filter((u) => u.orgId === org.orgId);
  const orgTeams = teams.filter((t) => t.orgId === org.orgId);
  const orgUsers = activeUsers.filter((u) => u.orgId === org.orgId);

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

  for (const user of orgUsers) {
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
  for (const bu of orgUnits) {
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

  return {
    orgId: org.orgId,
    orgName: org.name,
    dailyUsdLimit: companyResolved.inheritedDailyUsdLimit,
    monthlyUsdLimit: companyResolved.inheritedMonthlyUncapped
      ? 0
      : companyResolved.inheritedMonthlyUsdLimit,
    monthlyUncapped: companyResolved.inheritedMonthlyUncapped,
    totalActiveUsers: orgUsers.length,
    inheritingCompanyCount,
    inheritingScopeOverrideCount,
    customOverrideCount,
    scopeOverrides,
  };
}

/**
 * Cascades effective per-developer allowances (`Team -> BU -> Org -> ops_settings`)
 * across all active users within the given Org, BU, or Team scope.
 *
 * - Respects lower-level scope overrides (e.g. an Org default update never overwrites a
 *   field controlled by a BU or Team custom member default).
 * - Preserves individual users with `allowanceSource === 'custom'` unless
 *   `resetCustomOverrides: true`.
 * - In `dryRun: true` mode, computes exact impact counts and up to 20 sample users
 *   without mutating the database or Redis.
 * - In live mode, commits changed user policies in a single DB transaction and
 *   batch-syncs Redis in chunks of 25.
 */
export async function syncInheritedMemberAllowances(
  services: AppServices,
  opts: SyncInheritedMemberAllowancesOptions,
): Promise<SyncInheritedMemberAllowancesResult> {
  const dryRun = Boolean(opts.dryRun);
  const resetCustomOverrides = Boolean(opts.resetCustomOverrides);

  const userFilter =
    opts.scopeType === 'bu'
      ? { status: 'active' as const, buId: opts.scopeId }
      : opts.scopeType === 'team'
        ? { status: 'active' as const, teamId: opts.scopeId }
        : { status: 'active' as const };

  const [orgs, units, teams, scopedUsersRaw, policies, opsSettings] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(userFilter),
    services.repo.listBudgetPolicies(),
    services.repo.getOpsSettings(),
  ]);

  const scopedUsers =
    opts.scopeType === 'org'
      ? scopedUsersRaw.filter((u) => u.orgId === opts.scopeId)
      : scopedUsersRaw;

  const orgById = new Map(orgs.map((o) => [o.orgId, o]));
  const buById = new Map(units.map((u) => [u.buId, u]));
  const teamById = new Map(teams.map((t) => [t.teamId, t]));
  const policyByKey = new Map<string, BudgetPolicy>(
    policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]),
  );

  // Overlay unsaved scope default preview for dryRun calculations without mutating DB
  let effectiveOpsSettings: OpsSettings = opsSettings;
  if (opts.overrideScopeDefaults) {
    const targetKey = `${opts.scopeType}:${opts.scopeId}`;
    const existingTarget = policyByKey.get(targetKey);
    const previewPolicy: BudgetPolicy = existingTarget
      ? {
          ...existingTarget,
          ...(opts.overrideScopeDefaults.defaultMemberDailyUsdLimit !== undefined
            ? { defaultMemberDailyUsdLimit: opts.overrideScopeDefaults.defaultMemberDailyUsdLimit }
            : {}),
          ...(opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit !== undefined
            ? {
                defaultMemberMonthlyUsdLimit:
                  opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit,
              }
            : {}),
          ...(opts.overrideScopeDefaults.defaultMemberMonthlyUncapped !== undefined
            ? {
                defaultMemberMonthlyUncapped:
                  opts.overrideScopeDefaults.defaultMemberMonthlyUncapped,
              }
            : {}),
        }
      : {
          policyId: `preview-${opts.scopeType}-${opts.scopeId}`,
          scopeType: opts.scopeType,
          scopeId: opts.scopeId,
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
          defaultMemberDailyUsdLimit:
            opts.overrideScopeDefaults.defaultMemberDailyUsdLimit ?? null,
          defaultMemberMonthlyUsdLimit:
            opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit ?? null,
          defaultMemberMonthlyUncapped:
            opts.overrideScopeDefaults.defaultMemberMonthlyUncapped ?? null,
          allowanceSource: 'inherited',
          updatedBy: opts.updatedBy,
          updatedAt: new Date().toISOString(),
        };
    policyByKey.set(targetKey, previewPolicy);

    if (opts.scopeType === 'org') {
      effectiveOpsSettings = {
        ...opsSettings,
        ...(opts.overrideScopeDefaults.defaultMemberDailyUsdLimit !== undefined
          ? { defaultUserDailyUsdLimit: opts.overrideScopeDefaults.defaultMemberDailyUsdLimit }
          : {}),
        ...(opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit !== undefined &&
        opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit !== null
          ? { defaultUserMonthlyUsdLimit: opts.overrideScopeDefaults.defaultMemberMonthlyUsdLimit }
          : {}),
      };
    }
  }

  let preservedCustomCount = 0;
  let preservedLowerOverrideCount = 0;
  const sampleUsers: DeveloperAllowanceSampleUser[] = [];
  const updatesToApply: Array<{
    user: User;
    existingPolicy: BudgetPolicy | null;
    nextDailyUsdLimit: number | null;
    nextMonthlyUsdLimit: number;
    nextMonthlyUncapped: boolean;
  }> = [];

  for (const user of scopedUsers) {
    const userPolicy = policyByKey.get(`user:${user.userId}`) ?? null;
    const isCustom = userPolicy?.allowanceSource === 'custom';

    if (isCustom && !resetCustomOverrides) {
      preservedCustomCount += 1;
      continue;
    }

    const teamPolicy = policyByKey.get(`team:${user.teamId}`) ?? null;
    const buPolicy = policyByKey.get(`bu:${user.buId}`) ?? null;
    const orgPolicy = policyByKey.get(`org:${user.orgId}`) ?? null;

    const resolved = resolveEffectiveMemberAllowance({
      userPolicy: null,
      teamPolicy,
      buPolicy,
      orgPolicy,
      opsSettings: effectiveOpsSettings,
      scopeNames: {
        orgId: user.orgId,
        orgName: orgById.get(user.orgId)?.name,
        buId: user.buId,
        buName: buById.get(user.buId)?.name,
        teamId: user.teamId,
        teamName: teamById.get(user.teamId)?.name,
      },
    });

    const nextDailyUsdLimit = resolved.dailyUsdLimit;
    const nextMonthlyUncapped = resolved.monthlyUncapped;
    const nextMonthlyUsdLimit = nextMonthlyUncapped ? 0 : resolved.monthlyUsdLimit;

    const curDaily = userPolicy?.dailyUsdLimit ?? null;
    const curMonthly = userPolicy ? (userPolicy.monthlyUncapped ? 0 : userPolicy.monthlyUsdLimit) : 0;

    const limitsDiffer =
      userPolicy === null ||
      !allowanceValuesMatch(userPolicy, {
        dailyUsdLimit: nextDailyUsdLimit,
        monthlyUsdLimit: nextMonthlyUsdLimit,
        monthlyUncapped: nextMonthlyUncapped,
      });
    const sourceChanges = isCustom && resetCustomOverrides;
    const needsUpdate = limitsDiffer || sourceChanges;

    const hasLowerScopeOverride =
      (opts.scopeType === 'org' &&
        (resolved.inheritedFrom === 'bu' || resolved.inheritedFrom === 'team')) ||
      (opts.scopeType === 'bu' && resolved.inheritedFrom === 'team');

    if (hasLowerScopeOverride && !needsUpdate) {
      preservedLowerOverrideCount += 1;
      continue;
    }

    if (!needsUpdate) {
      continue;
    }

    updatesToApply.push({
      user,
      existingPolicy: userPolicy,
      nextDailyUsdLimit,
      nextMonthlyUsdLimit,
      nextMonthlyUncapped,
    });

    if (sampleUsers.length < MAX_SAMPLE_USERS) {
      sampleUsers.push({
        userId: user.userId,
        displayName: user.displayName,
        email: user.email,
        teamName: teamById.get(user.teamId)?.name ?? user.teamId,
        currentDailyUsd: curDaily,
        currentMonthlyUsd: curMonthly,
        nextDailyUsd: nextDailyUsdLimit,
        nextMonthlyUsd: nextMonthlyUsdLimit,
      });
    }
  }

  if (dryRun || updatesToApply.length === 0) {
    return {
      dryRun,
      affectedCount: updatesToApply.length,
      preservedCustomCount,
      preservedLowerOverrideCount,
      syncedRedisCount: 0,
      sampleUsers,
    };
  }

  const savedPolicies = await services.repo.withTransaction(async () => {
    const saved: BudgetPolicy[] = [];
    for (const item of updatesToApply) {
      saved.push(
        await services.repo.upsertBudgetPolicy('user', item.user.userId, {
          monthlyUsdLimit: item.nextMonthlyUsdLimit,
          monthlyUncapped: item.nextMonthlyUncapped,
          dailyUsdLimit: item.nextDailyUsdLimit,
          allowanceSource: 'inherited',
          ...(item.existingPolicy ? {} : { downgradeMap: { ...DEFAULT_DOWNGRADE_MAP } }),
          updatedBy: opts.updatedBy,
        }),
      );
    }
    return saved;
  });

  let syncedRedisCount = 0;
  for (let i = 0; i < savedPolicies.length; i += REDIS_SYNC_BATCH_SIZE) {
    const batchUserIds = savedPolicies
      .slice(i, i + REDIS_SYNC_BATCH_SIZE)
      .map((policy) => policy.scopeId);
    // Re-read each chunk immediately before pushing to Redis so top-ups (stored directly on
    // `budget_policies.active_topup_grants_json` / `temp_topup_usd` inside the approval tx),
    // revocations, or custom cap edits committed during a bulk sync are never overwritten.
    const freshPolicies = await services.repo.listBudgetPoliciesByScopeIds('user', batchUserIds);
    const freshByUserId = new Map(freshPolicies.map((policy) => [policy.scopeId, policy]));
    const syncedFlags = await Promise.all(
      batchUserIds.map(async (userId) => {
        const latest = freshByUserId.get(userId);
        if (!latest) return false;
        await services.budgetEngine.syncPolicyToRedis(latest);
        return true;
      }),
    );
    syncedRedisCount += syncedFlags.filter(Boolean).length;
  }

  return {
    dryRun: false,
    affectedCount: savedPolicies.length,
    preservedCustomCount,
    preservedLowerOverrideCount,
    syncedRedisCount,
    sampleUsers,
  };
}

/**
 * Resolves and applies the inherited allowance (`Team -> BU -> Org -> ops_settings`)
 * for a single user (used on user creation, JIT/IdP provisioning, and team transfers).
 * Preserves existing `allowanceSource === 'custom'` caps unless `force: true`.
 */
export async function applyInheritedAllowanceForUser(
  services: AppServices,
  user: Pick<User, 'userId' | 'orgId' | 'buId' | 'teamId'>,
  updatedBy: string,
  opts?: { force?: boolean },
): Promise<BudgetPolicy> {
  const [existingPolicy, orgPolicy, buPolicy, teamPolicy, opsSettings] = await Promise.all([
    services.repo.getBudgetPolicy('user', user.userId),
    services.repo.getBudgetPolicy('org', user.orgId),
    services.repo.getBudgetPolicy('bu', user.buId),
    services.repo.getBudgetPolicy('team', user.teamId),
    services.repo.getOpsSettings(),
  ]);

  if (existingPolicy?.allowanceSource === 'custom' && !opts?.force) {
    return existingPolicy;
  }

  const resolved = resolveEffectiveMemberAllowance({
    userPolicy: null,
    teamPolicy,
    buPolicy,
    orgPolicy,
    opsSettings,
    scopeNames: {
      orgId: user.orgId,
      buId: user.buId,
      teamId: user.teamId,
    },
  });

  const saved = await services.repo.upsertBudgetPolicy('user', user.userId, {
    monthlyUsdLimit: resolved.monthlyUncapped ? 0 : resolved.monthlyUsdLimit,
    monthlyUncapped: resolved.monthlyUncapped,
    dailyUsdLimit: resolved.dailyUsdLimit,
    allowanceSource: 'inherited',
    ...(existingPolicy ? {} : { downgradeMap: { ...DEFAULT_DOWNGRADE_MAP } }),
    updatedBy,
  });
  await services.budgetEngine.syncPolicyToRedis(saved);
  return saved;
}
