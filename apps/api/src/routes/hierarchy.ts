import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AddUserMembershipInputSchema,
  AdminSetUserPasswordInputSchema,
  BulkApplyBudgetInputSchema,
  BulkAssignUsersInputSchema,
  CreateBUInputSchema,
  CreateOrgInputSchema,
  CreateTeamInputSchema,
  CreateUserInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  DEFAULT_USER_DAILY_USD_LIMIT,
  DEFAULT_USER_MONTHLY_USD_LIMIT,
  DeleteBuInputSchema,
  DeleteTeamInputSchema,
  ScopeTypeSchema,
  UpdateBUInputSchema,
  UpdateOrgInputSchema,
  UpdateTeamInputSchema,
  UpdateUserInputSchema,
  UpsertBudgetPolicyInputSchema,
  UsersQuerySchema,
  resolveEffectiveMemberAllowance,
  resolveModelAlias,
  resolvePersonBudgetStatus,
  type AllowanceSource,
  type BudgetPolicy,
  type BudgetStatus,
  type BulkApplyBudgetResponse,
  type BulkAssignUsersResponse,
  type BusinessUnit,
  type DeleteScopeResponse,
  type EnforcementScope,
  type IdpConfig,
  type IdpProvider,
  type IdpSourceConfig,
  type PaginatedUsersFacets,
  type PaginatedUsersResponse,
  type ScopeBudgetMetrics,
  type ScopeType,
  type Team,
  type UpdateUserInput,
  type User,
  type UserIdentityLink,
  type UserRole,
  type UserStatus,
  type UserTeamMembership,
} from '@agy/shared';
import {
  hasConfiguredExternalIdp,
  isStandaloneIdpProvider,
} from '../config.js';
import { getTopUpLimitUsd } from './topups.js';

const BulkApplyExtraInputSchema = z.object({
  onlyLower: z.boolean().optional(),
});
const MAX_BULK_SKIPPED_USERS = 500;
const IDENTITY_BINDING_FIELDS = [
  'idpProvider',
  'idpSubject',
  'citizenIdHash',
  'authoritativeSourceId',
  'statusSource',
] as const;
import type { ScopeAggregate, ScopeSpendRollup } from '../db/repository.js';
import {
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  allowanceValuesMatch,
  applyInheritedAllowanceForUser,
  resolveInheritedAllowanceForScope,
  syncInheritedMemberAllowances,
} from '../services/memberAllowanceSync.js';
import {
  offboardUserLifecycle,
  reactivateUserLifecycle,
} from '../services/offboardingLifecycle.js';
import { hashPassword } from '../services/sessionAuth.js';
import { validateLocalPasswordStrength } from '../services/totp.js';
import {
  buildHierarchyTree,
  buildMetrics,
  computeEffectiveUserStatus,
  getAuthenticatedUser,
  isBuAdminAllowedRole,
  isOrgWideRole,
  isSameActorOrOwner,
  makeFallbackPolicy,
  parseOrReply,
  recordAdminAudit,
  resolveActorEmail,
  syncTeamToLiteLlm,
  syncUserKeyLimitsToLiteLlm,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

const BULK_CONCURRENCY_BATCH_SIZE = 25;

async function runInBatches<T, R>(
  items: readonly T[],
  batchSize: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const size = Math.max(1, Math.floor(batchSize));
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    const chunk = items.slice(i, i + size);
    const chunkResults = await Promise.all(chunk.map((item) => fn(item)));
    results.push(...chunkResults);
  }
  return results;
}

interface ParsedUsersQuery {
  q?: string;
  buId?: string;
  teamId?: string;
  role?: UserRole;
  userStatus?: UserStatus;
  budgetStatus?: BudgetStatus;
  idpProvider?: IdpProvider;
  sourceId?: string;
  hasConflict?: boolean;
  minSpendUsd?: number;
  maxSpendUsd?: number;
  sortBy:
    | 'spend_desc'
    | 'utilization_desc'
    | 'requests_desc'
    | 'name_asc'
    | 'role_asc'
    | 'offboarded_desc';
  page: number;
  pageSize: number;
}

const ROLE_SORT_PRIORITY: Record<UserRole, number> = {
  org_admin: 0,
  bu_admin: 1,
  team_manager: 2,
  finops_viewer: 3,
  security_auditor: 4,
  developer: 5,
};

function parseOffboardedTimestampMs(offboardedAt: string | null | undefined): number | null {
  if (!offboardedAt) return null;
  const ts = Date.parse(offboardedAt);
  return Number.isFinite(ts) ? ts : null;
}

function compareDirectoryUserRows(
  a: { user: User; metrics: ScopeBudgetMetrics },
  b: { user: User; metrics: ScopeBudgetMetrics },
  sortBy: ParsedUsersQuery['sortBy'],
): number {
  switch (sortBy) {
    case 'utilization_desc':
      return (
        b.metrics.utilizationPct - a.metrics.utilizationPct ||
        b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd ||
        a.user.displayName.localeCompare(b.user.displayName)
      );
    case 'requests_desc':
      return (
        b.metrics.requestCount - a.metrics.requestCount ||
        b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd ||
        a.user.displayName.localeCompare(b.user.displayName)
      );
    case 'name_asc':
      return a.user.displayName.localeCompare(b.user.displayName);
    case 'role_asc':
      return (
        (ROLE_SORT_PRIORITY[a.user.role] ?? 99) - (ROLE_SORT_PRIORITY[b.user.role] ?? 99) ||
        a.user.displayName.localeCompare(b.user.displayName)
      );
    case 'offboarded_desc': {
      const aInactiveBucket = a.user.status === 'active' ? 1 : 0;
      const bInactiveBucket = b.user.status === 'active' ? 1 : 0;
      if (aInactiveBucket !== bInactiveBucket) return aInactiveBucket - bInactiveBucket;
      const aTs = parseOffboardedTimestampMs(a.user.offboardedAt);
      const bTs = parseOffboardedTimestampMs(b.user.offboardedAt);
      if (aTs !== null && bTs !== null && aTs !== bTs) return bTs - aTs;
      if (aTs !== null && bTs === null) return -1;
      if (aTs === null && bTs !== null) return 1;
      return a.user.displayName.localeCompare(b.user.displayName);
    }
    case 'spend_desc':
    default:
      return (
        b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd ||
        b.metrics.utilizationPct - a.metrics.utilizationPct ||
        a.user.displayName.localeCompare(b.user.displayName)
      );
  }
}

function emptyRollup(): ScopeSpendRollup {
  return {
    monthlyByUser: new Map(),
    dailyByUser: new Map(),
    monthlyByTeam: new Map(),
    monthlyByBu: new Map(),
    monthlyByOrg: new Map(),
  };
}

function mergeScopeAggregate(
  agg: ScopeAggregate | undefined,
  bqAgg: ScopeAggregate | undefined,
  redisSpendMicro: number,
): ScopeAggregate | undefined {
  const spendMicroUsd = Math.max(
    agg?.spendMicroUsd ?? 0,
    bqAgg?.spendMicroUsd ?? 0,
    redisSpendMicro,
  );
  const requestCount = Math.max(agg?.requestCount ?? 0, bqAgg?.requestCount ?? 0);
  const downgradedCount = Math.max(agg?.downgradedCount ?? 0, bqAgg?.downgradedCount ?? 0);
  const blockedCount = Math.max(agg?.blockedCount ?? 0, bqAgg?.blockedCount ?? 0);
  if (
    !agg &&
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

interface MultiIdpEnrichmentIndex {
  sourceById: Map<string, IdpSourceConfig>;
  allSources: IdpSourceConfig[];
  allIdentitiesByUserId: Map<string, UserIdentityLink[]>;
  activeIdentitiesByUserId: Map<string, UserIdentityLink[]>;
}

function buildMultiIdpIndex(
  identities: UserIdentityLink[],
  sources: IdpSourceConfig[],
): MultiIdpEnrichmentIndex {
  const sourceById = new Map<string, IdpSourceConfig>(sources.map((s) => [s.sourceId, s]));
  const allIdentitiesByUserId = new Map<string, UserIdentityLink[]>();
  const activeIdentitiesByUserId = new Map<string, UserIdentityLink[]>();
  for (const ui of identities) {
    const allList = allIdentitiesByUserId.get(ui.userId) ?? [];
    allList.push(ui);
    allIdentitiesByUserId.set(ui.userId, allList);
    if (ui.status === 'active') {
      const activeList = activeIdentitiesByUserId.get(ui.userId) ?? [];
      activeList.push(ui);
      activeIdentitiesByUserId.set(ui.userId, activeList);
    }
  }
  return {
    sourceById,
    allSources: sources,
    allIdentitiesByUserId,
    activeIdentitiesByUserId,
  };
}

function buildUserMultiIdpFields(
  u: Pick<
    User,
    'userId' | 'idpProvider' | 'authoritativeSourceId' | 'identityConflict' | 'identityConflictDetail'
  >,
  index: MultiIdpEnrichmentIndex,
): {
  linkedIdentitiesCount: number;
  linkedProviders: IdpProvider[];
  authoritativeSourceId: string | null;
  authoritativeSourceName: string | null;
  identityConflict: boolean;
  identityConflictDetail: string | null;
} {
  const allIds = index.allIdentitiesByUserId.get(u.userId) ?? [];
  const activeIds = index.activeIdentitiesByUserId.get(u.userId) ?? [];
  const linkedIdentitiesCount = allIds.length === 0 ? 1 : activeIds.length;
  const linkedProviders: IdpProvider[] =
    allIds.length === 0
      ? [u.idpProvider]
      : Array.from(new Set(activeIds.map((id) => id.idpProvider)));
  const authoritativeSourceId =
    u.authoritativeSourceId ??
    activeIds.find((id) => id.isAuthoritative && Boolean(id.sourceId))?.sourceId ??
    null;
  const authoritativeSourceName = authoritativeSourceId
    ? (index.sourceById.get(authoritativeSourceId)?.name ??
      activeIds.find((id) => id.sourceId === authoritativeSourceId)?.sourceName ??
      allIds.find((id) => id.sourceId === authoritativeSourceId)?.sourceName ??
      null)
    : null;
  return {
    linkedIdentitiesCount,
    linkedProviders,
    authoritativeSourceId,
    authoritativeSourceName,
    identityConflict: Boolean(u.identityConflict),
    identityConflictDetail: u.identityConflictDetail ?? null,
  };
}

function matchesMultiIdpFilters(
  u: User,
  query: Pick<ParsedUsersQuery, 'idpProvider' | 'sourceId' | 'hasConflict'>,
  index: MultiIdpEnrichmentIndex,
): boolean {
  const activeIds = index.activeIdentitiesByUserId.get(u.userId) ?? [];
  if (query.idpProvider) {
    const matchesProvider =
      u.idpProvider === query.idpProvider ||
      activeIds.some((id) => id.idpProvider === query.idpProvider);
    if (!matchesProvider) return false;
  }
  if (query.sourceId) {
    const targetSource = index.sourceById.get(query.sourceId);
    const sameProviderCount = targetSource
      ? index.allSources.filter((s) => s.provider === targetSource.provider).length
      : 0;
    const isPrimaryOrSoleForProvider = Boolean(
      targetSource && (targetSource.isPrimary || sameProviderCount <= 1),
    );
    const matchesSource =
      u.authoritativeSourceId === query.sourceId ||
      activeIds.some((id) => {
        if (id.sourceId === query.sourceId) return true;
        if (id.sourceId === null && targetSource && id.idpProvider === targetSource.provider) {
          return isPrimaryOrSoleForProvider;
        }
        return false;
      }) ||
      (activeIds.length === 0 &&
        Boolean(targetSource && u.idpProvider === targetSource.provider && isPrimaryOrSoleForProvider));
    if (!matchesSource) return false;
  }
  if (query.hasConflict !== undefined) {
    if (Boolean(u.identityConflict) !== query.hasConflict) return false;
  }
  return true;
}

async function queryUsersWithMultiIdp(
  services: AppServices,
  query: ParsedUsersQuery,
  authUser?: User,
): Promise<PaginatedUsersResponse> {
  const now = new Date();
  const opsSettings = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
  const billingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
  const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
  const localInflightMicroUsd = (scope: EnforcementScope, scopeId: string): number =>
    services.budgetEngine.getLocalInflightMicroUsd(scope, scopeId, now, billingCycleStartDay);

  const effectiveTeamId =
    authUser?.role === 'team_manager' ? authUser.teamId : query.teamId || undefined;
  const effectiveBuId =
    authUser?.role === 'team_manager'
      ? undefined
      : authUser?.role === 'bu_admin'
        ? authUser.buId
        : query.buId || undefined;

  const needsAllIdentitiesUpfront = Boolean(query.idpProvider || query.sourceId);
  const canQueryFacetsUpfront = !effectiveTeamId || !effectiveBuId;
  const [
    orgs,
    bus,
    teams,
    primaryUsers,
    policies,
    rollup,
    bqRollup,
    upfrontIdentities,
    allSources,
    upfrontDirectoryFacets,
  ] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers({
      buId: effectiveBuId,
      teamId: effectiveTeamId,
    }),
    services.repo.listBudgetPolicies(),
    services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getScopeSpendSummary({ monthStartIso, dayStartIso })
          .catch(() => emptyRollup())
      : Promise.resolve(emptyRollup()),
    needsAllIdentitiesUpfront
      ? services.repo.listUserIdentities()
      : Promise.resolve([] as UserIdentityLink[]),
    services.repo.listIdpSources(),
    canQueryFacetsUpfront
      ? services.repo.getUserDirectoryFacetSummary({
          buId: effectiveBuId,
          teamId: effectiveTeamId,
          includeSecondaryTeamMembers: Boolean(effectiveTeamId),
        })
      : Promise.resolve(null),
  ]);

  const selectedTeam = effectiveTeamId
    ? teams.find((t) => t.teamId === effectiveTeamId)
    : undefined;
  const includeSecondaryTeamMembers = Boolean(
    effectiveTeamId && (!effectiveBuId || selectedTeam?.buId === effectiveBuId),
  );

  // Include secondary team members when scoped/filtered to a specific team (read-only visibility for secondary team managers)
  let users = primaryUsers;
  const [secondaryTeamMemberships, deferredDirectoryFacets] = await Promise.all([
    includeSecondaryTeamMembers && effectiveTeamId
      ? services.repo.listTeamMemberships(effectiveTeamId)
      : Promise.resolve(null),
    upfrontDirectoryFacets
      ? Promise.resolve(upfrontDirectoryFacets)
      : services.repo.getUserDirectoryFacetSummary({
          buId: effectiveBuId,
          teamId: effectiveTeamId,
          includeSecondaryTeamMembers,
        }),
  ]);
  if (secondaryTeamMemberships) {
    const existingIds = new Set(primaryUsers.map((u) => u.userId));
    const secondaryUserIds = secondaryTeamMemberships
      .filter((m) => m.membershipType === 'secondary' && !existingIds.has(m.userId))
      .map((m) => m.userId);
    if (secondaryUserIds.length > 0) {
      const secondaryUsers = await services.repo.listUsersByIdsOrEmails({
        userIds: secondaryUserIds,
      });
      users = [...primaryUsers, ...secondaryUsers];
    }
  }
  const directoryFacets = deferredDirectoryFacets;

  const upfrontIndex = buildMultiIdpIndex(upfrontIdentities, allSources);
  const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
  const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));
  const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
  const getPolicy = (scopeType: ScopeType, scopeId: string): BudgetPolicy =>
    policyByKey.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);

  // Merge live Redis daily/monthly spend & inflight BEFORE facet counting and budgetStatus filtering
  // so `GET /api/v1/users?budgetStatus=blocked|downgraded|alert|healthy` reflects live blocks immediately.
  const liveRedisSnap = await services.budgetEngine.getLiveRedisSpendSnapshot(
    {
      orgIds: orgs.map((o) => o.orgId),
      buIds: bus.map((b) => b.buId),
      teamIds: teams.map((t) => t.teamId),
      userIds: users.map((u) => u.userId),
    },
    now,
  );

  const orgMetricsById = new Map<string, ScopeBudgetMetrics>();
  for (const o of orgs) {
    orgMetricsById.set(
      o.orgId,
      buildMetrics({
        policy: getPolicy('org', o.orgId),
        agg: mergeScopeAggregate(
          rollup.monthlyByOrg.get(o.orgId),
          bqRollup.monthlyByOrg.get(o.orgId),
          liveRedisSnap.monthlyByOrg.get(o.orgId) ?? 0,
        ),
        dailyMicroUsd: 0,
        inflightMicroUsd: Math.max(
          localInflightMicroUsd('org_monthly', o.orgId),
          liveRedisSnap.inflightMonthlyByOrg.get(o.orgId) ?? 0,
        ),
        now,
      }),
    );
  }
  const buMetricsById = new Map<string, ScopeBudgetMetrics>();
  for (const b of bus) {
    buMetricsById.set(
      b.buId,
      buildMetrics({
        policy: getPolicy('bu', b.buId),
        agg: mergeScopeAggregate(
          rollup.monthlyByBu.get(b.buId),
          bqRollup.monthlyByBu.get(b.buId),
          liveRedisSnap.monthlyByBu.get(b.buId) ?? 0,
        ),
        dailyMicroUsd: 0,
        inflightMicroUsd: Math.max(
          localInflightMicroUsd('bu_monthly', b.buId),
          liveRedisSnap.inflightMonthlyByBu.get(b.buId) ?? 0,
        ),
        now,
      }),
    );
  }
  const teamMetricsById = new Map<string, ScopeBudgetMetrics>();
  for (const t of teams) {
    teamMetricsById.set(
      t.teamId,
      buildMetrics({
        policy: getPolicy('team', t.teamId),
        agg: mergeScopeAggregate(
          rollup.monthlyByTeam.get(t.teamId),
          bqRollup.monthlyByTeam.get(t.teamId),
          liveRedisSnap.monthlyByTeam.get(t.teamId) ?? 0,
        ),
        dailyMicroUsd: 0,
        inflightMicroUsd: Math.max(
          localInflightMicroUsd('team_monthly', t.teamId),
          liveRedisSnap.inflightMonthlyByTeam.get(t.teamId) ?? 0,
        ),
        now,
      }),
    );
  }

  const facets: PaginatedUsersFacets = {
    total: directoryFacets.total,
    active: directoryFacets.active,
    suspended: directoryFacets.suspended,
    offboarded: directoryFacets.offboarded,
    healthy: 0,
    alert: 0,
    downgraded: 0,
    blocked: 0,
    conflictCount: directoryFacets.conflictCount,
    customCapCount: directoryFacets.customCapCount,
    mfaEnrolledCount: directoryFacets.mfaEnrolledCount,
    byRole: directoryFacets.byRole,
    byProvider: directoryFacets.byProvider,
    byBu: directoryFacets.byBu,
  };

  const qLower = query.q?.trim().toLowerCase() ?? '';
  const candidates: Array<{
    user: User;
    buName: string;
    teamName: string;
    metrics: ScopeBudgetMetrics;
    effectiveStatus: BudgetStatus;
    limitingScope: EnforcementScope | null;
  }> = [];

  for (const u of users) {
    const metrics = buildMetrics({
      policy: getPolicy('user', u.userId),
      agg: mergeScopeAggregate(
        rollup.monthlyByUser.get(u.userId),
        bqRollup.monthlyByUser.get(u.userId),
        liveRedisSnap.monthlyByUser.get(u.userId) ?? 0,
      ),
      dailyMicroUsd: Math.max(
        rollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup.dailyByUser.get(u.userId) ?? 0,
        liveRedisSnap.dailyByUser.get(u.userId) ?? 0,
      ),
      inflightMicroUsd: Math.max(
        localInflightMicroUsd('user_monthly', u.userId),
        liveRedisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
      ),
      now,
    });
    const { effectiveStatus, limitingScope } = computeEffectiveUserStatus({
      userMetrics: metrics,
      teamMetrics: teamMetricsById.get(u.teamId),
      buMetrics: buMetricsById.get(u.buId),
      orgMetrics: orgMetricsById.get(u.orgId),
    });
    const budgetStatus = resolvePersonBudgetStatus(effectiveStatus, metrics.status);

    if (query.userStatus && u.status !== query.userStatus) continue;
    // Counted for the chosen account status, so each count is what its filter returns.
    facets[budgetStatus] += 1;

    if (query.role && u.role !== query.role) continue;
    if (query.budgetStatus && budgetStatus !== query.budgetStatus) continue;
    if (query.minSpendUsd !== undefined && metrics.monthlySpendUsd < query.minSpendUsd) continue;
    if (query.maxSpendUsd !== undefined && metrics.monthlySpendUsd >= query.maxSpendUsd) continue;
    if (!matchesMultiIdpFilters(u, query, upfrontIndex)) continue;

    const buName = buNameById.get(u.buId) ?? u.buId;
    const teamName = teamNameById.get(u.teamId) ?? u.teamId;
    if (qLower) {
      const hay = `${u.displayName} ${u.email} ${u.userId} ${teamName} ${buName}`.toLowerCase();
      if (!hay.includes(qLower)) continue;
    }

    candidates.push({ user: u, buName, teamName, metrics, effectiveStatus, limitingScope });
  }

  candidates.sort((a, b) => compareDirectoryUserRows(a, b, query.sortBy));

  const total = candidates.length;
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
  const safePage = Math.min(Math.max(1, query.page), totalPages);
  const startIdx = (safePage - 1) * query.pageSize;
  const pageSlice = candidates.slice(startIdx, startIdx + query.pageSize);

  const sliceIds = pageSlice.map((c) => c.user.userId);
  const [activeKeyCountByUser, activeDeviceCountByUser, sliceIdentities, sliceMembershipsByUser] =
    await Promise.all([
      sliceIds.length > 0
        ? services.repo.countActiveKeysByUser({ userIds: sliceIds })
        : Promise.resolve(new Map<string, number>()),
      sliceIds.length > 0
        ? services.repo.countActiveDevicesByUser(sliceIds)
        : Promise.resolve(new Map<string, number>()),
      !needsAllIdentitiesUpfront && sliceIds.length > 0
        ? services.repo.listUserIdentities({ userIds: sliceIds })
        : Promise.resolve(upfrontIdentities),
      sliceIds.length > 0
        ? services.repo.listMembershipsForUsers(sliceIds)
        : Promise.resolve(new Map<string, UserTeamMembership[]>()),
    ]);

  const pageIndex = needsAllIdentitiesUpfront
    ? upfrontIndex
    : buildMultiIdpIndex(sliceIdentities, allSources);

  const items = pageSlice.map((entry) => {
    const u = entry.user;
    const { status: userStatus, ...userRest } = u;
    const userMemberships = sliceMembershipsByUser.get(u.userId) ?? [];
    const secondaryTeamIds = userMemberships
      .filter((m) => m.membershipType === 'secondary' && m.teamId !== u.teamId)
      .map((m) => m.teamId);
    const activeKeyCount = activeKeyCountByUser.get(u.userId) ?? 0;
    const activeDeviceCount = activeDeviceCountByUser.get(u.userId) ?? 0;
    return {
      ...userRest,
      ...entry.metrics,
      ...buildUserMultiIdpFields(u, pageIndex),
      userStatus,
      memberships: userMemberships,
      secondaryTeamIds,
      activeKeyCount,
      activeDeviceCount,
      hasActiveWorkstation: activeDeviceCount > 0 || activeKeyCount > 0,
      status: resolvePersonBudgetStatus(entry.effectiveStatus, entry.metrics.status),
      // These two include the caps above the person, so a screen can add "Team at 72%".
      limitingScope: entry.limitingScope,
      effectiveStatus: entry.effectiveStatus,
      buName: entry.buName,
      teamName: entry.teamName,
    };
  });

  return {
    billingMonth,
    generatedAt: now.toISOString(),
    items,
    total,
    page: safePage,
    pageSize: query.pageSize,
    totalPages,
    facets,
  };
}

import { isLocalAuthEnabledForDeployment } from './models.js';

/**
 * Strips leading spreadsheet formula trigger prefixes (`=`, `+`, `-`, `@`, tab, CR)
 * and optional single-quote formula escape prefixes to neutralize CSV formula injection.
 */
function stripCsvFormulaPrefix(raw: string): string {
  let val = raw.trim();
  if (val.startsWith("'") && val.length > 1 && /^[=+\-@\t\r]/.test(val.slice(1))) {
    val = val.slice(1);
  }
  while (val.length > 0 && /^[=+\-@\t\r]/.test(val)) {
    val = val.slice(1).trimStart();
  }
  return val.trim();
}

/**
 * RFC 4180 CSV parser supporting quoted fields, escaped quotes (`""`), embedded commas,
 * CRLF/LF newlines, and UTF-8 BOM stripping.
 */
function parseCsvMatrix(csvText: string): string[][] {
  const text = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

interface BudgetPolicyAuditSnapshot {
  monthlyUsdLimit: number;
  monthlyUncapped: boolean;
  dailyUsdLimit: number | null;
  defaultMemberDailyUsdLimit: number | null;
  defaultMemberMonthlyUsdLimit: number | null;
  defaultMemberMonthlyUncapped: boolean | null;
  allowanceSource: AllowanceSource | null;
  enforcementMode: 'enforce' | 'shadow';
  alertPct1: number;
  alertPct2: number;
  downgradePct: number;
  hardStopPct: number;
  downgradeMap: Record<string, string>;
  resetTimezone: string;
  tpmLimit: number | null;
  rpmLimit: number | null;
  maxParallelRequests: number | null;
  allowedModelIds: string[] | null;
  allowedMcpServers: string[] | null;
  blockedMcpServers: string[] | null;
  blockedTools: string[] | null;
  maxToolSchemaEstTokens: number | null;
  maxInputTokensPerRequest: number | null;
  maxCostUsdPerRequest: number | null;
}

function snapshotBudgetPolicyForAudit(p: BudgetPolicy): BudgetPolicyAuditSnapshot {
  return {
    monthlyUsdLimit: p.monthlyUsdLimit,
    monthlyUncapped: Boolean(p.monthlyUncapped),
    dailyUsdLimit: p.dailyUsdLimit ?? null,
    defaultMemberDailyUsdLimit: p.defaultMemberDailyUsdLimit ?? null,
    defaultMemberMonthlyUsdLimit: p.defaultMemberMonthlyUsdLimit ?? null,
    defaultMemberMonthlyUncapped: p.defaultMemberMonthlyUncapped ?? null,
    allowanceSource: p.allowanceSource ?? null,
    enforcementMode: p.enforcementMode === 'shadow' ? 'shadow' : 'enforce',
    alertPct1: p.alertPct1,
    alertPct2: p.alertPct2,
    downgradePct: p.downgradePct,
    hardStopPct: p.hardStopPct,
    downgradeMap: p.downgradeMap ? { ...p.downgradeMap } : {},
    resetTimezone: p.resetTimezone ?? 'UTC',
    tpmLimit: p.tpmLimit ?? null,
    rpmLimit: p.rpmLimit ?? null,
    maxParallelRequests: p.maxParallelRequests ?? null,
    allowedModelIds: p.allowedModelIds ? [...p.allowedModelIds] : null,
    allowedMcpServers: p.allowedMcpServers ? [...p.allowedMcpServers] : null,
    blockedMcpServers: p.blockedMcpServers ? [...p.blockedMcpServers] : null,
    blockedTools: p.blockedTools ? [...p.blockedTools] : null,
    maxToolSchemaEstTokens: p.maxToolSchemaEstTokens ?? null,
    maxInputTokensPerRequest: p.maxInputTokensPerRequest ?? null,
    maxCostUsdPerRequest: p.maxCostUsdPerRequest ?? null,
  };
}

function formatAuditUsdAmount(value: number): string {
  if (Number.isInteger(value)) {
    return `$${value.toLocaleString('en-US')}`;
  }
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

function formatAuditOptUsd(value: number | null, emptyLabel: string): string {
  return value === null ? emptyLabel : formatAuditUsdAmount(value);
}

function formatAuditMonthly(limit: number, uncapped: boolean): string {
  return uncapped ? 'uncapped' : formatAuditUsdAmount(limit);
}

function formatAuditMemberMonthly(limit: number | null, uncapped: boolean | null): string {
  if (uncapped === true) return 'uncapped';
  if (limit === null) return 'not set';
  return formatAuditUsdAmount(limit);
}

function formatAuditEnforcementMode(mode: 'enforce' | 'shadow'): string {
  return mode === 'shadow' ? 'Monitor only' : 'Enforce';
}

function formatAuditList(values: string[] | null, emptyLabel: string): string {
  if (!values || values.length === 0) return emptyLabel;
  if (values.length <= 3) return values.join(', ');
  return `${values.slice(0, 3).join(', ')} and ${values.length - 3} more`;
}

function equalStringLists(a: string[] | null, b: string[] | null): boolean {
  const la = a && a.length > 0 ? a : [];
  const lb = b && b.length > 0 ? b : [];
  if (la.length !== lb.length) return false;
  for (let i = 0; i < la.length; i += 1) {
    if (la[i] !== lb[i]) return false;
  }
  return true;
}

function equalStringRecords(a: Record<string, string>, b: Record<string, string>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i += 1) {
    if (keysA[i] !== keysB[i] || a[keysA[i]] !== b[keysB[i]]) return false;
  }
  return true;
}

function formatBudgetPolicyAuditSummary(
  entityLabel: string,
  before: BudgetPolicyAuditSnapshot | null,
  after: BudgetPolicyAuditSnapshot,
): string {
  if (!before) {
    const parts: string[] = [
      `monthly limit ${formatAuditMonthly(after.monthlyUsdLimit, after.monthlyUncapped)}`,
    ];
    if (after.dailyUsdLimit !== null) {
      parts.push(`daily limit ${formatAuditUsdAmount(after.dailyUsdLimit)}`);
    }
    if (after.defaultMemberDailyUsdLimit !== null) {
      parts.push(
        `daily allowance for members ${formatAuditUsdAmount(after.defaultMemberDailyUsdLimit)}`,
      );
    }
    if (after.enforcementMode === 'shadow') {
      parts.push('enforcement mode Monitor only');
    }
    return `${entityLabel}: policy set (${parts.join(', ')})`;
  }

  const changes: string[] = [];
  if (
    before.monthlyUncapped !== after.monthlyUncapped ||
    (!after.monthlyUncapped && before.monthlyUsdLimit !== after.monthlyUsdLimit)
  ) {
    changes.push(
      `monthly limit ${formatAuditMonthly(before.monthlyUsdLimit, before.monthlyUncapped)} to ${formatAuditMonthly(after.monthlyUsdLimit, after.monthlyUncapped)}`,
    );
  }
  if (before.dailyUsdLimit !== after.dailyUsdLimit) {
    changes.push(
      `daily limit ${formatAuditOptUsd(before.dailyUsdLimit, 'none')} to ${formatAuditOptUsd(after.dailyUsdLimit, 'none')}`,
    );
  }
  if (before.defaultMemberDailyUsdLimit !== after.defaultMemberDailyUsdLimit) {
    changes.push(
      `daily allowance for members ${formatAuditOptUsd(before.defaultMemberDailyUsdLimit, 'not set')} to ${formatAuditOptUsd(after.defaultMemberDailyUsdLimit, 'not set')}`,
    );
  }
  const beforeMemberMonthly = formatAuditMemberMonthly(
    before.defaultMemberMonthlyUsdLimit,
    before.defaultMemberMonthlyUncapped,
  );
  const afterMemberMonthly = formatAuditMemberMonthly(
    after.defaultMemberMonthlyUsdLimit,
    after.defaultMemberMonthlyUncapped,
  );
  if (beforeMemberMonthly !== afterMemberMonthly) {
    changes.push(`monthly allowance for members ${beforeMemberMonthly} to ${afterMemberMonthly}`);
  }
  if (before.enforcementMode !== after.enforcementMode) {
    changes.push(
      `enforcement mode ${formatAuditEnforcementMode(before.enforcementMode)} to ${formatAuditEnforcementMode(after.enforcementMode)}`,
    );
  }
  if (before.alertPct1 !== after.alertPct1 || before.alertPct2 !== after.alertPct2) {
    changes.push(
      `alert thresholds ${before.alertPct1}%/${before.alertPct2}% to ${after.alertPct1}%/${after.alertPct2}%`,
    );
  }
  if (before.downgradePct !== after.downgradePct) {
    changes.push(`downgrade threshold ${before.downgradePct}% to ${after.downgradePct}%`);
  }
  if (before.hardStopPct !== after.hardStopPct) {
    changes.push(`hard stop threshold ${before.hardStopPct}% to ${after.hardStopPct}%`);
  }
  if (before.resetTimezone !== after.resetTimezone) {
    changes.push(`reset timezone ${before.resetTimezone} to ${after.resetTimezone}`);
  }
  if (before.tpmLimit !== after.tpmLimit) {
    changes.push(
      `tokens per minute limit ${before.tpmLimit?.toLocaleString('en-US') ?? 'none'} to ${after.tpmLimit?.toLocaleString('en-US') ?? 'none'}`,
    );
  }
  if (before.rpmLimit !== after.rpmLimit) {
    changes.push(
      `requests per minute limit ${before.rpmLimit?.toLocaleString('en-US') ?? 'none'} to ${after.rpmLimit?.toLocaleString('en-US') ?? 'none'}`,
    );
  }
  if (before.maxParallelRequests !== after.maxParallelRequests) {
    changes.push(
      `max parallel requests ${before.maxParallelRequests ?? 'none'} to ${after.maxParallelRequests ?? 'none'}`,
    );
  }
  if (before.maxToolSchemaEstTokens !== after.maxToolSchemaEstTokens) {
    changes.push(
      `max tool schema tokens ${before.maxToolSchemaEstTokens?.toLocaleString('en-US') ?? 'none'} to ${after.maxToolSchemaEstTokens?.toLocaleString('en-US') ?? 'none'}`,
    );
  }
  if (before.maxInputTokensPerRequest !== after.maxInputTokensPerRequest) {
    changes.push(
      `max input tokens per request ${before.maxInputTokensPerRequest?.toLocaleString('en-US') ?? 'none'} to ${after.maxInputTokensPerRequest?.toLocaleString('en-US') ?? 'none'}`,
    );
  }
  if (before.maxCostUsdPerRequest !== after.maxCostUsdPerRequest) {
    changes.push(
      `max cost per request ${formatAuditOptUsd(before.maxCostUsdPerRequest, 'none')} to ${formatAuditOptUsd(after.maxCostUsdPerRequest, 'none')}`,
    );
  }
  if (!equalStringLists(before.allowedModelIds, after.allowedModelIds)) {
    changes.push(
      `allowed models ${formatAuditList(before.allowedModelIds, 'all')} to ${formatAuditList(after.allowedModelIds, 'all')}`,
    );
  }
  if (!equalStringLists(before.allowedMcpServers, after.allowedMcpServers)) {
    changes.push(
      `allowed tool servers ${formatAuditList(before.allowedMcpServers, 'all')} to ${formatAuditList(after.allowedMcpServers, 'all')}`,
    );
  }
  if (!equalStringLists(before.blockedMcpServers, after.blockedMcpServers)) {
    changes.push(
      `blocked tool servers ${formatAuditList(before.blockedMcpServers, 'none')} to ${formatAuditList(after.blockedMcpServers, 'none')}`,
    );
  }
  if (!equalStringLists(before.blockedTools, after.blockedTools)) {
    changes.push(
      `blocked tools ${formatAuditList(before.blockedTools, 'none')} to ${formatAuditList(after.blockedTools, 'none')}`,
    );
  }
  if (!equalStringRecords(before.downgradeMap, after.downgradeMap)) {
    changes.push('downgrade map updated');
  }
  if (changes.length === 0 && before.allowanceSource !== after.allowanceSource) {
    changes.push(
      `allowance source ${before.allowanceSource ?? 'default'} to ${after.allowanceSource ?? 'default'}`,
    );
  }

  if (changes.length === 0) {
    return `${entityLabel}: policy saved with no changes`;
  }
  return `${entityLabel}: ${changes.join(', ')}`;
}

export function registerHierarchyRoutes(app: FastifyInstance, services: AppServices): void {
  // Live Org -> BU -> Team (-> optional User) hierarchy.
  // Pass ?includeUsers=false for O(1)-size structure loads on 1,000+ user deployments.
  app.get('/api/v1/hierarchy', async (req) => {
    const q = (req.query ?? {}) as Record<string, unknown>;
    const includeUsers = String(q.includeUsers ?? 'true').toLowerCase() !== 'false';
    return buildHierarchyTree(services, {
      includeUsers,
      authUser: getAuthenticatedUser(req),
    });
  });

  // High-scale server-paginated, searchable user directory (designed for 1,000–50,000+ users)
  // Supports Multi-IdP filters (idpProvider, sourceId, hasConflict) and batch identity enrichment.
  app.get('/api/v1/users', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers cannot list the organization user directory',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const parsed = parseOrReply(UsersQuerySchema, req.query ?? {}, reply);
    if (!parsed) return;
    return queryUsersWithMultiIdp(services, parsed, authUser);
  });

  // Single-pass streaming People & Budgets CSV export (1 BigQuery rollup + 1 GROUP BY active-key count; zero N+1)
  app.get('/api/v1/users/export.csv', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'developer') {
      return reply.code(403).send({
        error: 'Developers cannot export the organization user directory',
        code: 'FORBIDDEN_ROLE',
      });
    }
    const parsed = parseOrReply(UsersQuerySchema, req.query ?? {}, reply);
    if (!parsed) return;

    const escapeCsv = (raw: string | number | null | undefined): string => {
      const s = raw === null || raw === undefined ? '' : String(raw);
      const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
      return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
    };

    const now = new Date();
    const opsSettings = await services.repo.getOpsSettings();
    const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
    const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
    const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);
    const localInflightMicroUsd = (scope: EnforcementScope, scopeId: string): number =>
      services.budgetEngine.getLocalInflightMicroUsd(scope, scopeId, now, billingCycleStartDay);

    const effectiveTeamId =
      authUser?.role === 'team_manager' ? authUser.teamId : parsed.teamId || undefined;
    const effectiveBuId =
      authUser?.role === 'team_manager'
        ? undefined
        : authUser?.role === 'bu_admin'
          ? authUser.buId
          : parsed.buId || undefined;
    const needsMultiIdpFilter = Boolean(parsed.idpProvider || parsed.sourceId);

    const [
      orgs,
      bus,
      teams,
      users,
      policies,
      rollup,
      bqRollup,
      activeKeyCountByUser,
      allIdentities,
      allSources,
    ] = await Promise.all([
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      services.repo.listUsers({
        buId: effectiveBuId,
        teamId: effectiveTeamId,
        status: parsed.userStatus,
      }),
      services.repo.listBudgetPolicies(),
      services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      services.bqTelemetry.isFinOpsEnabled
        ? services.bqTelemetry
            .getScopeSpendSummary({ monthStartIso, dayStartIso })
            .catch(() => emptyRollup())
        : Promise.resolve(emptyRollup()),
      services.repo.countActiveKeysByUser(),
      needsMultiIdpFilter
        ? services.repo.listUserIdentities()
        : Promise.resolve([] as UserIdentityLink[]),
      needsMultiIdpFilter
        ? services.repo.listIdpSources()
        : Promise.resolve([] as IdpSourceConfig[]),
    ]);

    const multiIdpIndex = needsMultiIdpFilter
      ? buildMultiIdpIndex(allIdentities, allSources)
      : null;
    const buNameById = new Map(bus.map((b) => [b.buId, b.name]));
    const teamNameById = new Map(teams.map((t) => [t.teamId, t.name]));
    const policyByKey = new Map(policies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));
    const getPolicy = (scopeType: ScopeType, scopeId: string): BudgetPolicy =>
      policyByKey.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);

    const orgMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const o of orgs) {
      orgMetricsById.set(
        o.orgId,
        buildMetrics({
          policy: getPolicy('org', o.orgId),
          agg: mergeScopeAggregate(
            rollup.monthlyByOrg.get(o.orgId),
            bqRollup.monthlyByOrg.get(o.orgId),
            0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: localInflightMicroUsd('org_monthly', o.orgId),
          now,
        }),
      );
    }
    const buMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const b of bus) {
      buMetricsById.set(
        b.buId,
        buildMetrics({
          policy: getPolicy('bu', b.buId),
          agg: mergeScopeAggregate(
            rollup.monthlyByBu.get(b.buId),
            bqRollup.monthlyByBu.get(b.buId),
            0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: localInflightMicroUsd('bu_monthly', b.buId),
          now,
        }),
      );
    }
    const teamMetricsById = new Map<string, ScopeBudgetMetrics>();
    for (const t of teams) {
      teamMetricsById.set(
        t.teamId,
        buildMetrics({
          policy: getPolicy('team', t.teamId),
          agg: mergeScopeAggregate(
            rollup.monthlyByTeam.get(t.teamId),
            bqRollup.monthlyByTeam.get(t.teamId),
            0,
          ),
          dailyMicroUsd: 0,
          inflightMicroUsd: localInflightMicroUsd('team_monthly', t.teamId),
          now,
        }),
      );
    }

    const redisSnap =
      users.length > 0
        ? await services.budgetEngine.getLiveRedisSpendSnapshot(
            {
              orgIds: [],
              buIds: [],
              teamIds: [],
              userIds: users.map((u) => u.userId),
            },
            now,
          )
        : {
            monthlyByOrg: new Map<string, number>(),
            monthlyByBu: new Map<string, number>(),
            monthlyByTeam: new Map<string, number>(),
            monthlyByUser: new Map<string, number>(),
            dailyByUser: new Map<string, number>(),
            inflightMonthlyByOrg: new Map<string, number>(),
            inflightMonthlyByBu: new Map<string, number>(),
            inflightMonthlyByTeam: new Map<string, number>(),
            inflightMonthlyByUser: new Map<string, number>(),
          };

    const qLower = parsed.q?.trim().toLowerCase() ?? '';
    const exportRows: Array<{
      user: User;
      buName: string;
      teamName: string;
      metrics: ScopeBudgetMetrics;
      status: BudgetStatus;
      limitingScope: EnforcementScope | null;
      activeKeyCount: number;
    }> = [];

    for (const u of users) {
      if (parsed.userStatus && u.status !== parsed.userStatus) continue;
      if (parsed.role && u.role !== parsed.role) continue;
      if (parsed.hasConflict !== undefined && Boolean(u.identityConflict) !== parsed.hasConflict) {
        continue;
      }
      if (multiIdpIndex && !matchesMultiIdpFilters(u, parsed, multiIdpIndex)) continue;

      const buName = buNameById.get(u.buId) ?? u.buId;
      const teamName = teamNameById.get(u.teamId) ?? u.teamId;
      if (qLower) {
        const hay = `${u.displayName} ${u.email} ${u.userId} ${teamName} ${buName}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }

      const metrics = buildMetrics({
        policy: getPolicy('user', u.userId),
        agg: mergeScopeAggregate(
          rollup.monthlyByUser.get(u.userId),
          bqRollup.monthlyByUser.get(u.userId),
          redisSnap.monthlyByUser.get(u.userId) ?? 0,
        ),
        dailyMicroUsd: Math.max(
          rollup.dailyByUser.get(u.userId) ?? 0,
          bqRollup.dailyByUser.get(u.userId) ?? 0,
          redisSnap.dailyByUser.get(u.userId) ?? 0,
        ),
        inflightMicroUsd: Math.max(
          localInflightMicroUsd('user_monthly', u.userId),
          redisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
        ),
        now,
      });

      const effective = computeEffectiveUserStatus({
        userMetrics: metrics,
        teamMetrics: teamMetricsById.get(u.teamId),
        buMetrics: buMetricsById.get(u.buId),
        orgMetrics: orgMetricsById.get(u.orgId),
      });
      const status = resolvePersonBudgetStatus(effective.effectiveStatus, metrics.status);

      if (parsed.budgetStatus && status !== parsed.budgetStatus) continue;
      if (parsed.minSpendUsd !== undefined && metrics.monthlySpendUsd < parsed.minSpendUsd) continue;
      if (parsed.maxSpendUsd !== undefined && metrics.monthlySpendUsd >= parsed.maxSpendUsd) continue;

      exportRows.push({
        user: u,
        buName,
        teamName,
        metrics,
        status,
        limitingScope: effective.limitingScope,
        activeKeyCount: activeKeyCountByUser.get(u.userId) ?? 0,
      });
    }

    exportRows.sort((a, b) => compareDirectoryUserRows(a, b, parsed.sortBy));

    const cappedRows = exportRows.slice(0, 25_000);
    const header = [
      'user_id',
      'display_name',
      'email',
      'role',
      'account_status',
      'business_unit',
      'team',
      'budget_status',
      'limiting_scope',
      'monthly_spend_usd',
      'effective_monthly_limit_usd',
      'utilization_pct',
      'daily_spend_usd',
      'daily_limit_usd',
      'requests_mtd',
      'active_keys',
    ].join(',');

    const today = now.toISOString().slice(0, 10);
    await recordAdminAudit(services, req, {
      action: 'logs.export',
      targetType: 'users_csv',
      targetId:
        authUser?.role === 'team_manager'
          ? authUser.teamId
          : authUser?.role === 'bu_admin'
            ? authUser.buId
            : 'org',
      summary: `Exported People & Budgets CSV (${cappedRows.length} rows)`,
      after: {
        rows: cappedRows.length,
        buId: authUser?.role === 'bu_admin' ? authUser.buId : (parsed.buId ?? null),
        teamId: authUser?.role === 'team_manager' ? authUser.teamId : (parsed.teamId ?? null),
      },
    });

    function* csvChunkGenerator(): Generator<string> {
      yield `${header}\n`;
      const BATCH_LINES = 250;
      for (let i = 0; i < cappedRows.length; i += BATCH_LINES) {
        const end = Math.min(i + BATCH_LINES, cappedRows.length);
        const chunkLines: string[] = [];
        for (let j = i; j < end; j += 1) {
          const row = cappedRows[j];
          chunkLines.push(
            [
              row.user.userId,
              row.user.displayName,
              row.user.email,
              row.user.role,
              row.user.status,
              row.buName,
              row.teamName,
              row.status,
              row.limitingScope ?? '',
              row.metrics.monthlySpendUsd.toFixed(4),
              row.metrics.policy.monthlyUncapped
                ? 'UNCAPPED'
                : row.metrics.effectiveLimitUsd.toFixed(2),
              row.metrics.utilizationPct.toFixed(1),
              row.metrics.dailySpendUsd.toFixed(4),
              row.metrics.dailyLimitUsd !== null ? row.metrics.dailyLimitUsd.toFixed(2) : '',
              row.metrics.requestCount,
              row.activeKeyCount,
            ]
              .map(escapeCsv)
              .join(','),
          );
        }
        yield `${chunkLines.join('\n')}\n`;
      }
    }

    reply.header('Content-Type', 'text/csv; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="agy-people-budgets-${today}.csv"`);
    return reply.send(Readable.from(csvChunkGenerator()));
  });

  // Wave 3: Bulk CSV User & Budget Importer (org_admin / BU-scoped bu_admin)
  if (!app.hasContentTypeParser('text/csv')) {
    app.addContentTypeParser('text/csv', { parseAs: 'string' }, (_req, body, done) => {
      done(null, typeof body === 'string' ? body : body.toString('utf8'));
    });
  }

  app.post<{ Querystring: { dryRun?: string } }>(
    '/api/v1/users/import.csv',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can bulk import users via CSV',
          code: 'FORBIDDEN_ROLE',
        });
      }

      let csvText = '';
      let bodyDryRun = false;
      if (typeof req.body === 'string') {
        csvText = req.body;
      } else if (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) {
        const obj = req.body as Record<string, unknown>;
        if (typeof obj.csv === 'string') {
          csvText = obj.csv;
        }
        if (obj.dryRun === true) {
          bodyDryRun = true;
        }
      }

      const queryDryRun = String(req.query?.dryRun ?? '').trim().toLowerCase() === 'true';
      const dryRun = queryDryRun || bodyDryRun;

      if (!csvText.trim()) {
        return reply.code(400).send({
          error: 'CSV payload is required (provide text/csv body or JSON { csv })',
          code: 'VALIDATION_ERROR',
        });
      }

      const parsedRows = parseCsvMatrix(csvText);
      if (parsedRows.length === 0) {
        return reply.code(400).send({
          error: 'CSV payload is empty',
          code: 'VALIDATION_ERROR',
        });
      }

      const rawHeaders = parsedRows[0].map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]/g, ''));
      const headerIdx = (aliases: string[]): number => {
        for (const a of aliases) {
          const i = rawHeaders.indexOf(a);
          if (i >= 0) return i;
        }
        return -1;
      };

      const emailIdx = headerIdx(['email', 'useremail']);
      const displayNameIdx = headerIdx(['displayname', 'name', 'fullname']);
      const teamIdIdx = headerIdx(['teamid', 'team']);
      const roleIdx = headerIdx(['role', 'userrole']);
      const monthlyIdx = headerIdx(['monthlyusdlimit', 'monthlylimit', 'monthlycap']);
      const dailyIdx = headerIdx(['dailyusdlimit', 'dailylimit', 'dailycap']);

      if (emailIdx < 0) {
        return reply.code(400).send({
          error: 'CSV header must include an "email" column',
          code: 'VALIDATION_ERROR',
        });
      }

      const dataRows = parsedRows
        .slice(1)
        .filter((cols) => cols.some((c) => c.trim().length > 0));
      const MAX_CSV_IMPORT_ROWS = 5_000;
      if (dataRows.length > MAX_CSV_IMPORT_ROWS) {
        return reply.code(400).send({
          error: `CSV import exceeds maximum of ${MAX_CSV_IMPORT_ROWS} rows per request`,
          code: 'TOO_MANY_ROWS',
        });
      }

      const VALID_ROLES = new Set<UserRole>([
        'developer',
        'team_manager',
        'bu_admin',
        'org_admin',
        'finops_viewer',
        'security_auditor',
      ]);
      const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

      const [allTeams, opsSettings, idpConfig, allSources] = await Promise.all([
        services.repo.listTeams(),
        services.repo.getOpsSettings(),
        services.repo.getIdpConfig(),
        services.repo.listIdpSources(),
      ]);
      const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
      const idpProviderIdx = headerIdx(['idpprovider', 'provider']);
      const teamById = new Map<string, Team>(allTeams.map((t) => [t.teamId, t]));
      const primaryEnabledExternal = allSources.find(
        (s) => s.enabled && !isStandaloneIdpProvider(s.provider),
      );
      const resolvedIdpProvider: IdpProvider =
        isStandaloneIdpProvider(idpConfig.activeProvider) && !primaryEnabledExternal
          ? 'standalone_local'
          : services.config.authMode === 'local_pilot' &&
              !hasConfiguredExternalIdp(idpConfig, allSources)
            ? 'standalone_local'
            : isStandaloneIdpProvider(idpConfig.activeProvider) && primaryEnabledExternal
              ? primaryEnabledExternal.provider
              : idpConfig.activeProvider;
      if (!localAuthEnabled && isStandaloneIdpProvider(resolvedIdpProvider)) {
        return reply.code(403).send({
          error:
            'Platform password authentication is disabled. Configure an external identity provider before bulk-creating users.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
      const actorEmail = resolveActorEmail(req, 'ops-admin');

      interface ValidatedCsvAction {
        kind: 'create' | 'update';
        rowNumber: number;
        email: string;
        displayName?: string;
        team?: Team;
        role?: UserRole;
        monthlyUsdLimit?: number;
        dailyUsdLimit?: number | null;
        existingUser?: User;
      }

      const errors: Array<{ row: number; email?: string; code: string; message: string }> = [];
      const actions: ValidatedCsvAction[] = [];
      const seenEmails = new Set<string>();
      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;

      // Batch-fetch all existing users referenced in CSV once instead of N sequential lookups
      const csvEmails = dataRows
        .map((cols) =>
          emailIdx >= 0 && emailIdx < cols.length
            ? stripCsvFormulaPrefix(cols[emailIdx].trim()).toLowerCase()
            : '',
        )
        .filter((e) => e.length > 0 && EMAIL_RE.test(e));
      const existingUsersList =
        csvEmails.length > 0
          ? await services.repo.listUsersByIdsOrEmails({ emails: csvEmails })
          : [];
      const existingUserByEmail = new Map(
        existingUsersList.map((u) => [u.email.toLowerCase(), u]),
      );
      const activeOrgAdminIds = new Set(
        (await services.repo.listUsers({ status: 'active' }))
          .filter((u) => u.role === 'org_admin')
          .map((u) => u.userId),
      );

      for (let i = 0; i < dataRows.length; i += 1) {
        const cols = dataRows[i];
        const rowNumber = i + 2; // 1-indexed line number including header
        const cell = (idx: number): string => (idx >= 0 && idx < cols.length ? cols[idx].trim() : '');

        const email = stripCsvFormulaPrefix(cell(emailIdx)).toLowerCase();
        const rawDisplayName = stripCsvFormulaPrefix(cell(displayNameIdx));
        const rawTeamId = stripCsvFormulaPrefix(cell(teamIdIdx));
        const rawRole = stripCsvFormulaPrefix(cell(roleIdx)).toLowerCase();
        const rawRowProvider =
          idpProviderIdx >= 0 ? stripCsvFormulaPrefix(cell(idpProviderIdx)).toLowerCase() : '';
        if (
          !localAuthEnabled &&
          (rawRowProvider === 'standalone_local' || rawRowProvider === 'self_serve')
        ) {
          errors.push({
            row: rowNumber,
            email: email || undefined,
            code: 'LOCAL_AUTH_DISABLED',
            message:
              'Cannot create standalone local accounts while Platform Auth is disabled',
          });
          skippedCount += 1;
          continue;
        }
        const rawMonthly = cell(monthlyIdx);
        const rawDaily = cell(dailyIdx);

        if (!email || !EMAIL_RE.test(email)) {
          errors.push({
            row: rowNumber,
            email: email || undefined,
            code: 'INVALID_EMAIL',
            message: `Invalid email address '${email}'`,
          });
          skippedCount += 1;
          continue;
        }
        if (seenEmails.has(email)) {
          errors.push({
            row: rowNumber,
            email,
            code: 'DUPLICATE_EMAIL',
            message: `Duplicate email '${email}' in CSV batch`,
          });
          skippedCount += 1;
          continue;
        }
        seenEmails.add(email);

        let parsedRole: UserRole | undefined;
        if (rawRole) {
          if (!VALID_ROLES.has(rawRole as UserRole)) {
            errors.push({
              row: rowNumber,
              email,
              code: 'INVALID_ROLE',
              message: `Unknown role '${rawRole}'`,
            });
            skippedCount += 1;
            continue;
          }
          parsedRole = rawRole as UserRole;
        }

        let parsedMonthly: number | undefined;
        if (rawMonthly !== '') {
          const val = Number(rawMonthly);
          if (!Number.isFinite(val) || val < 0 || val > 10_000_000) {
            errors.push({
              row: rowNumber,
              email,
              code: 'INVALID_MONTHLY_LIMIT',
              message: `monthlyUsdLimit must be a non-negative number (got '${rawMonthly}')`,
            });
            skippedCount += 1;
            continue;
          }
          parsedMonthly = val;
        }

        let parsedDaily: number | null | undefined;
        if (rawDaily !== '') {
          if (rawDaily.toLowerCase() === 'null' || rawDaily.toLowerCase() === 'none') {
            parsedDaily = null;
          } else {
            const val = Number(rawDaily);
            if (!Number.isFinite(val) || val < 0 || val > 1_000_000) {
              errors.push({
                row: rowNumber,
                email,
                code: 'INVALID_DAILY_LIMIT',
                message: `dailyUsdLimit must be a non-negative number (got '${rawDaily}')`,
              });
              skippedCount += 1;
              continue;
            }
            parsedDaily = val;
          }
        }

        const existingUser = existingUserByEmail.get(email) ?? null;

        if (existingUser) {
          if (authUser?.role === 'bu_admin') {
            if (existingUser.buId !== authUser.buId) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_BU_SCOPE',
                message: `BU admin cannot modify user '${email}' outside their business unit`,
              });
              skippedCount += 1;
              continue;
            }
            if (existingUser.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, existingUser.userId)) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_ROLE_ESCALATION',
                message: 'BU admins cannot modify peer BU administrator accounts',
              });
              skippedCount += 1;
              continue;
            }
            if (
              isOrgWideRole(existingUser.role) ||
              (parsedRole && !isBuAdminAllowedRole(parsedRole))
            ) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_ROLE_ESCALATION',
                message:
                  'BU admins can only manage bu_admin, team_manager, and developer roles and cannot modify or assign org-wide roles',
              });
              skippedCount += 1;
              continue;
            }
          }

          let targetTeam: Team | undefined;
          if (rawTeamId) {
            targetTeam = teamById.get(rawTeamId);
            if (!targetTeam || !targetTeam.active) {
              errors.push({
                row: rowNumber,
                email,
                code: 'TEAM_NOT_FOUND',
                message: `Active team '${rawTeamId}' not found`,
              });
              skippedCount += 1;
              continue;
            }
            if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_BU_SCOPE',
                message: `BU admin cannot reassign user '${email}' to team '${rawTeamId}' outside their business unit`,
              });
              skippedCount += 1;
              continue;
            }
          }

          const demotesTrackedOrgAdmin =
            Boolean(parsedRole) &&
            parsedRole !== 'org_admin' &&
            existingUser.status === 'active' &&
            activeOrgAdminIds.has(existingUser.userId);
          if (demotesTrackedOrgAdmin && activeOrgAdminIds.size <= 1) {
            errors.push({
              row: rowNumber,
              email,
              code: 'LAST_ORG_ADMIN_PROTECTED',
              message: 'Cannot demote the last active organization administrator',
            });
            skippedCount += 1;
            continue;
          }
          if (demotesTrackedOrgAdmin) {
            activeOrgAdminIds.delete(existingUser.userId);
          }

          actions.push({
            kind: 'update',
            rowNumber,
            email,
            displayName: rawDisplayName.length >= 2 ? rawDisplayName.slice(0, 120) : undefined,
            team: targetTeam,
            role: parsedRole,
            monthlyUsdLimit: parsedMonthly,
            dailyUsdLimit: parsedDaily,
            existingUser,
          });
          updatedCount += 1;
        } else {
          if (!rawTeamId) {
            errors.push({
              row: rowNumber,
              email,
              code: 'MISSING_TEAM_ID',
              message: `teamId is required when creating new user '${email}'`,
            });
            skippedCount += 1;
            continue;
          }
          const targetTeam = teamById.get(rawTeamId);
          if (!targetTeam || !targetTeam.active) {
            errors.push({
              row: rowNumber,
              email,
              code: 'TEAM_NOT_FOUND',
              message: `Active team '${rawTeamId}' not found`,
            });
            skippedCount += 1;
            continue;
          }

          const effectiveRole: UserRole = parsedRole ?? 'developer';
          if (authUser?.role === 'bu_admin') {
            if (targetTeam.buId !== authUser.buId) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_BU_SCOPE',
                message: `BU admin cannot create user '${email}' in team '${rawTeamId}' outside their business unit`,
              });
              skippedCount += 1;
              continue;
            }
            if (!isBuAdminAllowedRole(effectiveRole)) {
              errors.push({
                row: rowNumber,
                email,
                code: 'FORBIDDEN_ROLE_ESCALATION',
                message: 'BU admins can only assign bu_admin, team_manager, or developer roles',
              });
              skippedCount += 1;
              continue;
            }
          }

          const fallbackName = email.split('@')[0]?.replace(/[._+-]+/g, ' ').trim() || email;
          const safeDisplayName = (
            rawDisplayName.length >= 2 ? rawDisplayName : fallbackName
          ).slice(0, 120);

          actions.push({
            kind: 'create',
            rowNumber,
            email,
            displayName: safeDisplayName,
            team: targetTeam,
            role: effectiveRole,
            monthlyUsdLimit: parsedMonthly,
            dailyUsdLimit: parsedDaily,
          });
          createdCount += 1;
        }
      }

      if (!dryRun && actions.length > 0) {
        const policiesToSync: BudgetPolicy[] = [];
        const usersToSync: User[] = [];
        const litellmKeySyncTargets: Array<{ userId: string; policy: BudgetPolicy }> = [];

        const updateActionUserIds = actions
          .filter((a) => a.kind === 'update' && a.existingUser)
          .map((a) => a.existingUser!.userId);
        const existingPoliciesByUserId = new Map(
          (
            await services.repo.listBudgetPoliciesByScopeIds('user', updateActionUserIds)
          ).map((p) => [p.scopeId, p]),
        );

        for (const act of actions) {
          if (act.kind === 'create' && act.team) {
            const createdUser = await services.repo.createUser({
              email: act.email,
              displayName: act.displayName ?? act.email,
              orgId: act.team.orgId,
              buId: act.team.buId,
              teamId: act.team.teamId,
              role: act.role ?? 'developer',
              status: 'active',
              idpProvider: resolvedIdpProvider,
              idpSubject: `${resolvedIdpProvider}:${act.email}`,
            });
            const inherited = await resolveInheritedAllowanceForScope(services.repo, {
              orgId: createdUser.orgId,
              buId: createdUser.buId,
              teamId: createdUser.teamId,
            });
            const hasExplicitCap =
              act.monthlyUsdLimit !== undefined || act.dailyUsdLimit !== undefined;
            const monthlyUsdLimit =
              act.monthlyUsdLimit !== undefined
                ? act.monthlyUsdLimit
                : inherited.monthlyUncapped
                  ? 0
                  : inherited.monthlyUsdLimit;
            const monthlyUncapped =
              act.monthlyUsdLimit === undefined ? inherited.monthlyUncapped : false;
            const dailyUsdLimit =
              act.dailyUsdLimit !== undefined ? act.dailyUsdLimit : inherited.dailyUsdLimit;
            const allowanceSource: AllowanceSource =
              hasExplicitCap &&
              !allowanceValuesMatch(
                { monthlyUsdLimit, monthlyUncapped, dailyUsdLimit },
                {
                  monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                  monthlyUncapped: inherited.monthlyUncapped,
                  dailyUsdLimit: inherited.dailyUsdLimit,
                },
              )
                ? 'custom'
                : 'inherited';
            const policy = await services.repo.upsertBudgetPolicy('user', createdUser.userId, {
              monthlyUsdLimit,
              monthlyUncapped,
              dailyUsdLimit,
              allowanceSource,
              downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
              updatedBy: actorEmail,
            });
            policiesToSync.push(policy);
            usersToSync.push(createdUser);
          } else if (act.kind === 'update' && act.existingUser) {
            if (
              act.role &&
              act.role !== act.existingUser.role &&
              (await wouldLeaveZeroActiveOrgAdmins(
                services,
                act.existingUser.userId,
                act.role,
                act.existingUser.status,
              ))
            ) {
              errors.push({
                row: act.rowNumber,
                email: act.email,
                code: 'LAST_ORG_ADMIN_PROTECTED',
                message: 'Cannot demote the last active organization administrator',
              });
              updatedCount = Math.max(0, updatedCount - 1);
              skippedCount += 1;
              continue;
            }
            const patch: UpdateUserInput = {};
            if (act.displayName !== undefined) patch.displayName = act.displayName;
            if (act.role !== undefined) patch.role = act.role;
            if (act.team !== undefined) {
              patch.teamId = act.team.teamId;
              patch.buId = act.team.buId;
            }
            const updatedUser =
              Object.keys(patch).length > 0
                ? ((await services.repo.updateUser(act.existingUser.userId, patch)) ??
                  act.existingUser)
                : act.existingUser;
            usersToSync.push(updatedUser);

            const existingPol = existingPoliciesByUserId.get(updatedUser.userId);
            let effectivePol = existingPol ?? makeFallbackPolicy('user', updatedUser.userId);
            const inherited = await resolveInheritedAllowanceForScope(services.repo, {
              orgId: updatedUser.orgId,
              buId: updatedUser.buId,
              teamId: updatedUser.teamId,
            });
            if (act.monthlyUsdLimit !== undefined || act.dailyUsdLimit !== undefined) {
              const nextMonthly =
                act.monthlyUsdLimit ??
                existingPol?.monthlyUsdLimit ??
                (inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit);
              const nextUncapped =
                act.monthlyUsdLimit !== undefined
                  ? false
                  : Boolean(existingPol?.monthlyUncapped);
              const nextDaily =
                act.dailyUsdLimit !== undefined
                  ? act.dailyUsdLimit
                  : (existingPol?.dailyUsdLimit ?? inherited.dailyUsdLimit);
              const nextSource: AllowanceSource = allowanceValuesMatch(
                { monthlyUsdLimit: nextMonthly, monthlyUncapped: nextUncapped, dailyUsdLimit: nextDaily },
                {
                  monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                  monthlyUncapped: inherited.monthlyUncapped,
                  dailyUsdLimit: inherited.dailyUsdLimit,
                },
              )
                ? 'inherited'
                : 'custom';
              effectivePol = await services.repo.upsertBudgetPolicy('user', updatedUser.userId, {
                monthlyUsdLimit: nextMonthly,
                monthlyUncapped: nextUncapped,
                dailyUsdLimit: nextDaily,
                allowanceSource: nextSource,
                downgradeMap: existingPol?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
                tpmLimit: existingPol?.tpmLimit ?? null,
                rpmLimit: existingPol?.rpmLimit ?? null,
                maxParallelRequests: existingPol?.maxParallelRequests ?? null,
                allowedModelIds: existingPol?.allowedModelIds ?? null,
                updatedBy: actorEmail,
              });
              policiesToSync.push(effectivePol);
            } else if (
              act.team !== undefined &&
              existingPol?.allowanceSource !== 'custom' &&
              updatedUser.status === 'active'
            ) {
              effectivePol = await services.repo.upsertBudgetPolicy('user', updatedUser.userId, {
                monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                monthlyUncapped: inherited.monthlyUncapped,
                dailyUsdLimit: inherited.dailyUsdLimit,
                allowanceSource: 'inherited',
                downgradeMap: existingPol?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
                updatedBy: actorEmail,
              });
              policiesToSync.push(effectivePol);
            }
            if (
              act.team !== undefined ||
              act.monthlyUsdLimit !== undefined ||
              act.dailyUsdLimit !== undefined
            ) {
              litellmKeySyncTargets.push({ userId: updatedUser.userId, policy: effectivePol });
            }
          }
        }

        await runInBatches(policiesToSync, BULK_CONCURRENCY_BATCH_SIZE, (pol) =>
          services.budgetEngine.syncPolicyToRedis(pol),
        );
        await runInBatches(usersToSync, BULK_CONCURRENCY_BATCH_SIZE, (u) =>
          services.budgetEngine.syncUserIdentityToRedis(u),
        );
        if (litellmKeySyncTargets.length > 0) {
          await runInBatches(litellmKeySyncTargets, BULK_CONCURRENCY_BATCH_SIZE, ({ userId, policy }) =>
            syncUserKeyLimitsToLiteLlm(services, userId, policy),
          );
        }

        await recordAdminAudit(services, req, {
          action: 'users.bulk_csv_import',
          targetType: 'users_csv',
          targetId: authUser?.role === 'bu_admin' ? authUser.buId : 'org',
          buId: authUser?.role === 'bu_admin' ? authUser.buId : null,
          summary: `Bulk CSV user import applied: created=${createdCount}, updated=${updatedCount}, skipped=${skippedCount} (totalRows=${dataRows.length})`,
          after: {
            totalRows: dataRows.length,
            created: createdCount,
            updated: updatedCount,
            skipped: skippedCount,
            errorCount: errors.length,
          },
        });
      }

      return reply.code(200).send({
        dryRun,
        totalRows: dataRows.length,
        created: createdCount,
        updated: updatedCount,
        skipped: skippedCount,
        errors,
      });
    },
  );

  // Organization CRUD
  app.post('/api/v1/hierarchy/orgs', async (req, reply) => {
    const input = parseOrReply(CreateOrgInputSchema, req.body, reply);
    if (!input) return;
    if (input.orgId && (await services.repo.getOrganization(input.orgId))) {
      return reply
        .code(409)
        .send({ error: `Organization '${input.orgId}' already exists`, code: 'ORG_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const org = await services.repo.createOrganization(input);
    const policy = await services.repo.upsertBudgetPolicy('org', org.orgId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 25_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await recordAdminAudit(services, req, {
      action: 'org.create',
      targetType: 'org',
      targetId: org.orgId,
      summary: `Created organization '${org.name}' with $${policy.monthlyUsdLimit}/mo cap`,
      after: { org, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ organization: org, policy });
  });

  app.patch<{ Params: { orgId: string } }>('/api/v1/hierarchy/orgs/:orgId', async (req, reply) => {
    const input = parseOrReply(UpdateOrgInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getOrganization(req.params.orgId);
    const updated = await services.repo.updateOrganization(req.params.orgId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'org.update',
      targetType: 'org',
      targetId: updated.orgId,
      summary: `Updated organization '${updated.name}'`,
      before,
      after: updated,
    });
    return updated;
  });

  app.delete<{ Params: { orgId: string } }>(
    '/api/v1/hierarchy/orgs/:orgId',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only organization administrators can delete organizations',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const org = await services.repo.getOrganization(req.params.orgId);
      if (!org) {
        return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
      }

      const orgs = await services.repo.listOrganizations();
      const activeOrgs = orgs.filter((o) => o.active);
      if (orgs.length <= 1 || (org.active && activeOrgs.length <= 1)) {
        return reply.code(409).send({
          error: 'Cannot delete the last remaining active organization.',
          code: 'LAST_ORG_PROTECTED',
        });
      }

      const bus = await services.repo.listBusinessUnits(org.orgId);
      if (bus.length > 0) {
        return reply.code(409).send({
          error: `Cannot delete organization '${org.name}' while it still contains ${bus.length} business ${bus.length === 1 ? 'unit' : 'units'}. Delete or reassign business units first.`,
          code: 'ORG_NOT_EMPTY',
          buCount: bus.length,
        });
      }

      const deleted = await services.repo.deleteOrganization(org.orgId);
      if (!deleted) {
        return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
      }
      await services.budgetEngine.deletePolicyFromRedis('org', org.orgId);
      await recordAdminAudit(services, req, {
        action: 'org.delete',
        targetType: 'org',
        targetId: org.orgId,
        summary: `Deleted organization '${org.name}'`,
        before: org,
      });

      const response: DeleteScopeResponse = {
        deleted: true,
        scopeType: 'org',
        scopeId: org.orgId,
      };
      return reply.code(200).send(response);
    },
  );

  // Business Unit CRUD
  app.post('/api/v1/hierarchy/bus', async (req, reply) => {
    const input = parseOrReply(CreateBUInputSchema, req.body, reply);
    if (!input) return;
    const org = await services.repo.getOrganization(input.orgId);
    if (!org) {
      return reply.code(404).send({ error: `Organization '${input.orgId}' not found`, code: 'ORG_NOT_FOUND' });
    }
    if (input.buId && (await services.repo.getBusinessUnit(input.buId))) {
      return reply
        .code(409)
        .send({ error: `Business unit '${input.buId}' already exists`, code: 'BU_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const businessUnit = await services.repo.createBusinessUnit(input);
    const policy = await services.repo.upsertBudgetPolicy('bu', businessUnit.buId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 5_000,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await recordAdminAudit(services, req, {
      action: 'bu.create',
      targetType: 'bu',
      targetId: businessUnit.buId,
      summary: `Created business unit '${businessUnit.name}' with $${policy.monthlyUsdLimit}/mo cap`,
      after: { businessUnit, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ businessUnit, policy });
  });

  app.patch<{ Params: { buId: string } }>('/api/v1/hierarchy/bus/:buId', async (req, reply) => {
    const input = parseOrReply(UpdateBUInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getBusinessUnit(req.params.buId);
    const updated = await services.repo.updateBusinessUnit(req.params.buId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
    }
    await recordAdminAudit(services, req, {
      action: 'bu.update',
      targetType: 'bu',
      targetId: updated.buId,
      summary: `Updated business unit '${updated.name}'`,
      before,
      after: updated,
    });
    return updated;
  });

  app.delete<{ Params: { buId: string } }>('/api/v1/hierarchy/bus/:buId', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization administrators can delete business units',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const rawQuery =
      req.query && typeof req.query === 'object' && !Array.isArray(req.query)
        ? (req.query as Record<string, unknown>)
        : {};
    const rawReassignToBuId =
      rawBody.reassignToBuId !== undefined ? rawBody.reassignToBuId : rawQuery.reassignToBuId;
    const input = parseOrReply(
      DeleteBuInputSchema,
      rawReassignToBuId !== undefined ? { reassignToBuId: rawReassignToBuId } : {},
      reply,
    );
    if (!input) return;
    const reassignToBuId = input.reassignToBuId;

    const bu = await services.repo.getBusinessUnit(req.params.buId);
    if (!bu) {
      return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
    }

    const busInOrg = await services.repo.listBusinessUnits(bu.orgId);
    const activeBusInOrg = busInOrg.filter((b) => b.active);
    if (busInOrg.length <= 1 || (bu.active && activeBusInOrg.length <= 1)) {
      return reply.code(409).send({
        error: 'Cannot delete the last remaining active business unit in this organization.',
        code: 'LAST_BU_PROTECTED',
      });
    }

    const [teams, users, allMappings, serviceAccounts] = await Promise.all([
      services.repo.listTeams(bu.buId),
      services.repo.listUsers({ buId: bu.buId }),
      services.repo.listIdpGroupMappings(),
      services.repo.listServiceAccounts({ buId: bu.buId }),
    ]);
    const mappings = allMappings.filter((m) => m.buId === bu.buId);

    if (
      (teams.length > 0 ||
        users.length > 0 ||
        mappings.length > 0 ||
        serviceAccounts.length > 0) &&
      !reassignToBuId
    ) {
      return reply.code(409).send({
        error: `Business unit '${bu.name}' is not empty (${teams.length} teams, ${users.length} users, ${mappings.length} IdP mappings, ${serviceAccounts.length} service accounts). Specify reassignToBuId to reassign them before deleting.`,
        code: 'BU_NOT_EMPTY',
        teamCount: teams.length,
        userCount: users.length,
        mappingCount: mappings.length,
        serviceAccountCount: serviceAccounts.length,
      });
    }

    let targetBu: BusinessUnit | null = null;
    if (reassignToBuId) {
      if (reassignToBuId === bu.buId) {
        return reply.code(400).send({
          error: 'Cannot reassign a business unit to itself.',
          code: 'INVALID_REASSIGN_TARGET',
        });
      }
      targetBu = await services.repo.getBusinessUnit(reassignToBuId);
      if (!targetBu) {
        return reply.code(404).send({
          error: `Target business unit '${reassignToBuId}' not found`,
          code: 'BU_NOT_FOUND',
        });
      }
      if (targetBu.orgId !== bu.orgId) {
        return reply.code(400).send({
          error: 'Target business unit must belong to the same organization.',
          code: 'INVALID_REASSIGN_TARGET',
        });
      }
      if (!targetBu.active) {
        return reply.code(400).send({
          error: `Target business unit '${targetBu.name}' is inactive.`,
          code: 'INVALID_REASSIGN_TARGET',
        });
      }
    }

    const deleteResult = await services.repo.deleteBusinessUnit(bu.buId, { reassignToBuId });
    if (!deleteResult.deleted) {
      return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
    }

    if (deleteResult.affectedUserIds.length > 0) {
      const actorEmail = resolveActorEmail(req, 'ops-admin');
      const affectedUsers = await services.repo.listUsersByIdsOrEmails({
        userIds: deleteResult.affectedUserIds,
      });
      await runInBatches(affectedUsers, BULK_CONCURRENCY_BATCH_SIZE, async (u) => {
        await services.budgetEngine.syncUserIdentityToRedis(u);
        if (u.status === 'active') {
          await applyInheritedAllowanceForUser(services, u, actorEmail);
        }
      });
    }
    if (deleteResult.affectedServiceAccountIds.length > 0) {
      await runInBatches(
        deleteResult.affectedServiceAccountIds,
        BULK_CONCURRENCY_BATCH_SIZE,
        async (saId) => {
          const sa = await services.repo.getServiceAccount(saId);
          if (sa) {
            await services.budgetEngine.syncServiceAccountIdentityToRedis(sa).catch(() => {});
          }
        },
      );
    }
    await services.budgetEngine.deletePolicyFromRedis('bu', bu.buId);
    await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

    await recordAdminAudit(services, req, {
      action: 'bu.delete',
      targetType: 'bu',
      targetId: bu.buId,
      summary: reassignToBuId
        ? `Deleted business unit '${bu.name}' and reassigned ${deleteResult.reassignedTeams} team(s), ${deleteResult.reassignedUsers} user(s), ${deleteResult.reassignedMappings} mapping(s), and ${deleteResult.reassignedServiceAccounts} service account(s) to '${targetBu?.name ?? reassignToBuId}'`
        : `Deleted empty business unit '${bu.name}'`,
      before: bu,
      after: {
        deleted: true,
        reassignToBuId: reassignToBuId ?? null,
        reassignToBuName: targetBu?.name ?? null,
        reassignedTeams: deleteResult.reassignedTeams,
        reassignedUsers: deleteResult.reassignedUsers,
        reassignedMappings: deleteResult.reassignedMappings,
        reassignedServiceAccounts: deleteResult.reassignedServiceAccounts,
      },
    });

    const response: DeleteScopeResponse = {
      deleted: true,
      scopeType: 'bu',
      scopeId: bu.buId,
      reassignedTeams: deleteResult.reassignedTeams,
      reassignedUsers: deleteResult.reassignedUsers,
      reassignedMappings: deleteResult.reassignedMappings,
      ...(deleteResult.reassignedServiceAccounts > 0
        ? { reassignedServiceAccounts: deleteResult.reassignedServiceAccounts }
        : {}),
    };
    return reply.code(200).send(response);
  });

  app.get<{ Params: { buId: string } }>(
    '/api/v1/hierarchy/bus/:buId/delete-impact',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only organization administrators can inspect business unit deletion impact',
          code: 'FORBIDDEN_ROLE',
        });
      }
      const impact = await services.repo.getBuDeleteImpact(req.params.buId);
      if (!impact) {
        return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
      }
      return impact;
    },
  );

  // Team CRUD
  app.post('/api/v1/hierarchy/teams', async (req, reply) => {
    const input = parseOrReply(CreateTeamInputSchema, req.body, reply);
    if (!input) return;
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin' && input.buId !== authUser.buId) {
      return reply.code(403).send({
        error: 'BU admins can only create teams within their own business unit',
        code: 'FORBIDDEN_BU_SCOPE',
      });
    }
    const bu = await services.repo.getBusinessUnit(input.buId);
    if (!bu) {
      return reply.code(404).send({ error: `Business unit '${input.buId}' not found`, code: 'BU_NOT_FOUND' });
    }
    if (input.teamId && (await services.repo.getTeam(input.teamId))) {
      return reply
        .code(409)
        .send({ error: `Team '${input.teamId}' already exists`, code: 'TEAM_EXISTS' });
    }
    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const team = await services.repo.createTeam({
      ...input,
      orgId: bu.orgId,
    });
    const policy = await services.repo.upsertBudgetPolicy('team', team.teamId, {
      monthlyUsdLimit: input.monthlyUsdLimit ?? 2_500,
      dailyUsdLimit: null,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: actorEmail,
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await syncTeamToLiteLlm(services, team.teamId, policy);
    const refreshedTeam = (await services.repo.getTeam(team.teamId)) ?? team;
    await services.budgetEngine.syncTeamStatusToRedis(refreshedTeam);
    await recordAdminAudit(services, req, {
      action: 'team.create',
      targetType: 'team',
      targetId: team.teamId,
      summary: `Created team '${team.name}' in BU '${bu.name}' ($${policy.monthlyUsdLimit}/mo)`,
      after: { team: refreshedTeam, monthlyUsdLimit: policy.monthlyUsdLimit },
    });
    return reply.code(201).send({ team: refreshedTeam, policy });
  });

  app.patch<{ Params: { teamId: string } }>('/api/v1/hierarchy/teams/:teamId', async (req, reply) => {
    const input = parseOrReply(UpdateTeamInputSchema, req.body, reply);
    if (!input) return;
    const before = await services.repo.getTeam(req.params.teamId);
    if (!before) {
      return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
    }
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin') {
      if (before.buId !== authUser.buId || (input.buId && input.buId !== authUser.buId)) {
        return reply.code(403).send({
          error: 'BU admins can only modify teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
    }
    let targetBu: BusinessUnit | null = null;
    if (input.buId) {
      targetBu = await services.repo.getBusinessUnit(input.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${input.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
    }
    if (before.active && input.active === false) {
      const [allTeams, primaryMembers, memberships, allActiveUsers] = await Promise.all([
        services.repo.listTeams(),
        services.repo.listUsers({ teamId: before.teamId }),
        services.repo.listTeamMemberships(before.teamId),
        services.repo.listUsers({ status: 'active' }),
      ]);
      const activeTeamsInOrg = allTeams.filter((t) => t.orgId === before.orgId && t.active);
      if (activeTeamsInOrg.length <= 1) {
        return reply.code(409).send({
          error: 'Cannot deactivate the last remaining active team in this organization.',
          code: 'LAST_TEAM_PROTECTED',
        });
      }
      if (authUser?.role === 'bu_admin') {
        const activeTeamsInBu = allTeams.filter(
          (t) => t.orgId === before.orgId && t.buId === authUser.buId && t.active,
        );
        if (activeTeamsInBu.length <= 1) {
          return reply.code(409).send({
            error: 'Cannot deactivate the last remaining active team in your business unit.',
            code: 'LAST_TEAM_PROTECTED',
          });
        }
      }
      const actorUserId = req.authContext?.ownerUserId ?? authUser?.userId;
      if (actorUserId && primaryMembers.some((u) => u.userId === actorUserId)) {
        return reply.code(409).send({
          error: 'Administrators cannot deactivate their own primary team.',
          code: 'SELF_OFFBOARD_FORBIDDEN',
        });
      }
      const memberIds = new Set<string>([
        ...primaryMembers.map((u) => u.userId),
        ...memberships.map((m) => m.userId),
      ]);
      const activePrimaryIds = new Set(
        primaryMembers.filter((u) => u.status === 'active').map((u) => u.userId),
      );
      const activeOrgAdminsInTeam = allActiveUsers.filter(
        (u) => u.role === 'org_admin' && memberIds.has(u.userId),
      );
      if (authUser?.role === 'bu_admin') {
        if (activeOrgAdminsInTeam.length > 0) {
          return reply.code(403).send({
            error:
              'BU admins cannot deactivate a team that holds an active organization administrator.',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        const activeOrgWidePrimary = allActiveUsers.some(
          (u) => isOrgWideRole(u.role) && activePrimaryIds.has(u.userId),
        );
        if (activeOrgWidePrimary) {
          return reply.code(403).send({
            error:
              'BU admins cannot deactivate a team that is the primary team of an active org-wide account.',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      const allActiveOrgAdmins = allActiveUsers.filter((u) => u.role === 'org_admin');
      if (
        allActiveOrgAdmins.length > 0 &&
        allActiveOrgAdmins.every((u) => activePrimaryIds.has(u.userId))
      ) {
        return reply.code(409).send({
          error:
            'Cannot deactivate a team containing the last active organization administrator.',
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }
    }
    const updated = await services.repo.updateTeam(req.params.teamId, input);
    if (!updated) {
      return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
    }
    await syncTeamToLiteLlm(services, updated.teamId);
    const refreshed = (await services.repo.getTeam(updated.teamId)) ?? updated;
    const movedBu = before.buId !== refreshed.buId;
    const teamResponse: Team = {
      ...refreshed,
      movedFromBuId: refreshed.movedFromBuId ?? updated.movedFromBuId ?? null,
      movedFromBuName: refreshed.movedFromBuName ?? updated.movedFromBuName ?? null,
      movedAt: refreshed.movedAt ?? updated.movedAt ?? null,
    };
    let keysRevokedOnDeactivate = 0;
    let devicesRevokedOnDeactivate = 0;
    const teamScopeOrStatusChanged =
      before.buId !== refreshed.buId ||
      (before.expiresAt ?? null) !== (refreshed.expiresAt ?? null) ||
      before.active !== refreshed.active;
    if (!teamScopeOrStatusChanged && before.name !== refreshed.name) {
      await services.budgetEngine.syncTeamStatusToRedis(refreshed);
    }

    if (teamScopeOrStatusChanged) {
      await services.budgetEngine.syncTeamStatusToRedis(refreshed);
      const actorEmail = resolveActorEmail(req, 'ops-admin');
      const [teamUsers, teamMemberships, teamServiceAccounts] = await Promise.all([
        services.repo.listUsers({ teamId: refreshed.teamId }),
        services.repo.listTeamMemberships(refreshed.teamId),
        services.repo.listServiceAccounts({ teamId: refreshed.teamId }),
      ]);

      // Sync primary team members + secondary members whose team_bu_map includes this team
      const secondaryOnlyUserIds = Array.from(
        new Set(
          teamMemberships
            .filter((m) => m.membershipType === 'secondary')
            .map((m) => m.userId),
        ),
      ).filter((uid) => !teamUsers.some((u) => u.userId === uid));
      const secondaryUsers =
        secondaryOnlyUserIds.length > 0
          ? await services.repo.listUsersByIdsOrEmails({ userIds: secondaryOnlyUserIds })
          : [];
      const activeTeamUsers = teamUsers.filter((u) => u.status === 'active');

      await runInBatches([...activeTeamUsers, ...secondaryUsers], BULK_CONCURRENCY_BATCH_SIZE, async (u) => {
        await services.budgetEngine.syncUserIdentityToRedis(u);
        if (before.buId !== refreshed.buId && u.teamId === refreshed.teamId && u.status === 'active') {
          const userPol = await applyInheritedAllowanceForUser(services, u, actorEmail);
          await syncUserKeyLimitsToLiteLlm(services, u.userId, userPol);
        }
      });

      // Sync workload service accounts (and revoke active SA JWTs in Redis if team deactivated or moved BU)
      await runInBatches(teamServiceAccounts, BULK_CONCURRENCY_BATCH_SIZE, async (sa) => {
        await services.budgetEngine.syncServiceAccountIdentityToRedis(sa).catch(() => {});
        if (before.active && !refreshed.active) {
          await services.budgetEngine.revokeServiceAccountInRedis(sa.saId);
        } else if (!before.active && refreshed.active && sa.status === 'active') {
          await services.budgetEngine.clearRevokedServiceAccountInRedis(sa.saId);
        }
      });

      if (before.active && !refreshed.active) {
        const revokedAt = new Date().toISOString();
        for (const member of teamUsers) {
          const revokedDevices = await services.repo.revokeAllDevicesForUser(
            member.userId,
            'team_deactivated',
            revokedAt,
          );
          devicesRevokedOnDeactivate += revokedDevices.length;
          await services.budgetEngine.revokeUserInRedis(
            member.userId,
            revokedDevices.map((d) => d.deviceId),
          );
          const revokedKeys = await services.repo.revokeAllUserKeys(
            member.userId,
            'team_deactivated',
            revokedAt,
          );
          keysRevokedOnDeactivate += revokedKeys.length;
          for (const k of revokedKeys) {
            try {
              await services.litellmClient.deleteKey(k.litellmKeyHash);
            } catch (err) {
              req.log.warn(
                {
                  teamId: refreshed.teamId,
                  userId: member.userId,
                  keyId: k.keyId,
                  err: err instanceof Error ? err.message : String(err),
                },
                'Non-fatal LiteLLM /key/delete failure during team deactivation (DB key and Redis identity already suspended)',
              );
            }
          }
        }
      } else if (!before.active && refreshed.active) {
        await runInBatches(activeTeamUsers, BULK_CONCURRENCY_BATCH_SIZE, (u) =>
          services.budgetEngine.restoreUserInRedis(u.userId),
        );
      }

      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
    }
    await recordAdminAudit(services, req, {
      action: 'team.update',
      targetType: 'team',
      targetId: updated.teamId,
      summary:
        keysRevokedOnDeactivate > 0 || devicesRevokedOnDeactivate > 0
          ? `Updated team '${teamResponse.name}' (deactivated; revoked ${keysRevokedOnDeactivate} virtual ${keysRevokedOnDeactivate === 1 ? 'key' : 'keys'} & ${devicesRevokedOnDeactivate} ${devicesRevokedOnDeactivate === 1 ? 'device' : 'devices'})`
          : movedBu
            ? `Moved team '${teamResponse.name}' from '${teamResponse.movedFromBuName ?? before.buId}' to '${targetBu?.name ?? teamResponse.buId}'`
            : `Updated team '${teamResponse.name}'`,
      before,
      after: {
        ...teamResponse,
        ...(keysRevokedOnDeactivate > 0 ? { keysRevoked: keysRevokedOnDeactivate } : {}),
        ...(devicesRevokedOnDeactivate > 0 ? { devicesRevoked: devicesRevokedOnDeactivate } : {}),
      },
    });
    return teamResponse;
  });

  app.delete<{ Params: { teamId: string } }>(
    '/api/v1/hierarchy/teams/:teamId',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can delete teams',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const rawBody =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const rawQuery =
        req.query && typeof req.query === 'object' && !Array.isArray(req.query)
          ? (req.query as Record<string, unknown>)
          : {};
      const rawReassignToTeamId =
        rawBody.reassignToTeamId !== undefined
          ? rawBody.reassignToTeamId
          : rawQuery.reassignToTeamId;
      const input = parseOrReply(
        DeleteTeamInputSchema,
        rawReassignToTeamId !== undefined ? { reassignToTeamId: rawReassignToTeamId } : {},
        reply,
      );
      if (!input) return;
      const reassignToTeamId = input.reassignToTeamId;

      const team = await services.repo.getTeam(req.params.teamId);
      if (!team) {
        return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      }

      if (authUser?.role === 'bu_admin' && team.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only delete teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }

      const allTeams = await services.repo.listTeams();
      const teamsInOrg = allTeams.filter((t) => t.orgId === team.orgId);
      const activeTeamsInOrg = teamsInOrg.filter((t) => t.active);
      if (teamsInOrg.length <= 1 || (team.active && activeTeamsInOrg.length <= 1)) {
        return reply.code(409).send({
          error: 'Cannot delete the last remaining active team in this organization.',
          code: 'LAST_TEAM_PROTECTED',
        });
      }
      if (authUser?.role === 'bu_admin') {
        const teamsInBu = teamsInOrg.filter((t) => t.buId === authUser.buId);
        const activeTeamsInBu = teamsInBu.filter((t) => t.active);
        if (teamsInBu.length <= 1 || (team.active && activeTeamsInBu.length <= 1)) {
          return reply.code(409).send({
            error: 'Cannot delete the last remaining active team in your business unit.',
            code: 'LAST_TEAM_PROTECTED',
          });
        }
      }

      const [users, allMappings, serviceAccounts] = await Promise.all([
        services.repo.listUsers({ teamId: team.teamId }),
        services.repo.listIdpGroupMappings(),
        services.repo.listServiceAccounts({ teamId: team.teamId }),
      ]);
      const mappings = allMappings.filter((m) => m.teamId === team.teamId);

      if (
        (users.length > 0 || mappings.length > 0 || serviceAccounts.length > 0) &&
        !reassignToTeamId
      ) {
        return reply.code(409).send({
          error: `Team '${team.name}' is not empty (${users.length} users, ${mappings.length} IdP mappings, ${serviceAccounts.length} service accounts). Specify reassignToTeamId to reassign them before deleting.`,
          code: 'TEAM_NOT_EMPTY',
          userCount: users.length,
          mappingCount: mappings.length,
          serviceAccountCount: serviceAccounts.length,
        });
      }

      let targetTeam: Team | null = null;
      if (reassignToTeamId) {
        if (reassignToTeamId === team.teamId) {
          return reply.code(400).send({
            error: 'Cannot reassign a team to itself.',
            code: 'INVALID_REASSIGN_TARGET',
          });
        }
        targetTeam = await services.repo.getTeam(reassignToTeamId);
        if (!targetTeam) {
          return reply.code(404).send({
            error: `Target team '${reassignToTeamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
        if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
          return reply.code(403).send({
            error:
              'BU admins can only reassign team members to another team within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (!targetTeam.active) {
          return reply.code(400).send({
            error: `Target team '${targetTeam.name}' is inactive.`,
            code: 'INVALID_REASSIGN_TARGET',
          });
        }
      }

      const deleteResult = await services.repo.deleteTeam(team.teamId, { reassignToTeamId });
      if (!deleteResult.deleted) {
        return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      }

      if (deleteResult.affectedUserIds.length > 0) {
        const actorEmail = resolveActorEmail(req, 'ops-admin');
        const affectedUsers = await services.repo.listUsersByIdsOrEmails({
          userIds: deleteResult.affectedUserIds,
        });
        await runInBatches(affectedUsers, BULK_CONCURRENCY_BATCH_SIZE, async (u) => {
          await services.budgetEngine.syncUserIdentityToRedis(u);
          if (u.status === 'active') {
            const userPol = await applyInheritedAllowanceForUser(services, u, actorEmail);
            await syncUserKeyLimitsToLiteLlm(services, u.userId, userPol);
          }
        });
      }
      if (deleteResult.affectedServiceAccountIds.length > 0) {
        await runInBatches(
          deleteResult.affectedServiceAccountIds,
          BULK_CONCURRENCY_BATCH_SIZE,
          async (saId) => {
            const sa = await services.repo.getServiceAccount(saId);
            if (sa) {
              await services.budgetEngine.syncServiceAccountIdentityToRedis(sa).catch(() => {});
            }
          },
        );
      }
      await services.budgetEngine.deletePolicyFromRedis('team', team.teamId);
      await services.budgetEngine.syncAllModelsToRedis();
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

      await recordAdminAudit(services, req, {
        action: 'team.delete',
        targetType: 'team',
        targetId: team.teamId,
        summary: reassignToTeamId
          ? `Deleted team '${team.name}' and reassigned ${deleteResult.reassignedUsers} user(s), ${deleteResult.reassignedMappings} mapping(s), and ${deleteResult.reassignedServiceAccounts} service account(s) to '${targetTeam?.name ?? reassignToTeamId}'`
          : `Deleted empty team '${team.name}'`,
        before: team,
        after: {
          deleted: true,
          reassignToTeamId: reassignToTeamId ?? null,
          reassignToTeamName: targetTeam?.name ?? null,
          reassignedUsers: deleteResult.reassignedUsers,
          reassignedMappings: deleteResult.reassignedMappings,
          reassignedServiceAccounts: deleteResult.reassignedServiceAccounts,
        },
      });

      const response: DeleteScopeResponse = {
        deleted: true,
        scopeType: 'team',
        scopeId: team.teamId,
        reassignedUsers: deleteResult.reassignedUsers,
        reassignedMappings: deleteResult.reassignedMappings,
        ...(deleteResult.reassignedServiceAccounts > 0
          ? { reassignedServiceAccounts: deleteResult.reassignedServiceAccounts }
          : {}),
      };
      return reply.code(200).send(response);
    },
  );

  app.get<{ Params: { teamId: string } }>(
    '/api/v1/hierarchy/teams/:teamId/delete-impact',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can inspect team deletion impact',
          code: 'FORBIDDEN_ROLE',
        });
      }
      const team = await services.repo.getTeam(req.params.teamId);
      if (!team) {
        return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      }
      if (authUser?.role === 'bu_admin' && team.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only inspect teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      const impact = await services.repo.getTeamDeleteImpact(req.params.teamId);
      if (!impact) {
        return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
      }
      if (authUser?.role === 'bu_admin' && !impact.isLastProtected) {
        const teamsInBu = await services.repo.listTeams(authUser.buId);
        const activeTeamsInBu = teamsInBu.filter((t) => t.active);
        if (teamsInBu.length <= 1 || (team.active && activeTeamsInBu.length <= 1)) {
          return {
            ...impact,
            isLastProtected: true,
            protectedReason: 'Cannot delete the last remaining active team in your business unit.',
          };
        }
      }
      return impact;
    },
  );

  // User CRUD
  app.post('/api/v1/hierarchy/users', async (req, reply) => {
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const explicitIdpProvider =
      typeof rawBody?.idpProvider === 'string' && rawBody.idpProvider.trim().length > 0;

    const input = parseOrReply(CreateUserInputSchema, req.body, reply);
    if (!input) return;
    const team = await services.repo.getTeam(input.teamId);
    if (!team) {
      return reply.code(404).send({ error: `Team '${input.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
    }
    const authUser = getAuthenticatedUser(req);
    if (authUser?.role === 'bu_admin') {
      if (team.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only create users within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (!isBuAdminAllowedRole(input.role)) {
        return reply.code(403).send({
          error: 'BU admins can only assign bu_admin, team_manager, or developer roles',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      if (
        rawBody &&
        IDENTITY_BINDING_FIELDS.some(
          (field) => field !== 'idpProvider' && rawBody[field] !== undefined,
        )
      ) {
        return reply.code(403).send({
          error: 'Only organization administrators can set identity-binding fields.',
          code: 'FORBIDDEN_IDENTITY_FIELD_UPDATE',
        });
      }
      if (explicitIdpProvider) {
        return reply.code(403).send({
          error: 'Only organization administrators can set identity-binding fields.',
          code: 'FORBIDDEN_IDENTITY_FIELD_UPDATE',
        });
      }
    }
    const existingByEmail = await services.repo.getUserByEmail(input.email);
    if (existingByEmail) {
      return reply.code(409).send({ error: `User with email '${input.email}' already exists`, code: 'EMAIL_EXISTS' });
    }

    const [opsSettings, idpConfig, allSources] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);

    const localAuthEnabled = isLocalAuthEnabledForDeployment(services.config, idpConfig);
    const primaryEnabledExternal = allSources.find(
      (s) => s.enabled && !isStandaloneIdpProvider(s.provider),
    );
    const resolvedIdpProvider: IdpProvider = explicitIdpProvider
      ? input.idpProvider
      : !localAuthEnabled && primaryEnabledExternal
        ? primaryEnabledExternal.provider
        : isStandaloneIdpProvider(idpConfig.activeProvider) ||
            (services.config.authMode === 'local_pilot' &&
              !hasConfiguredExternalIdp(idpConfig, allSources))
          ? 'standalone_local'
          : idpConfig.activeProvider;

    const {
      password,
      mustChangePassword,
      allowanceSource: requestedAllowanceSource,
      ...createUserInput
    } = input;
    if (!localAuthEnabled && (isStandaloneIdpProvider(resolvedIdpProvider) || password !== undefined)) {
      return reply.code(403).send({
        error:
          'Platform password authentication is disabled. Provision corporate SSO accounts through your enterprise identity provider instead.',
        code: 'LOCAL_AUTH_DISABLED',
      });
    }
    if (password !== undefined && !isStandaloneIdpProvider(resolvedIdpProvider)) {
      return reply.code(400).send({
        error:
          'Local passwords are only permitted for standalone_local or self_serve accounts. External IdP users authenticate via SSO.',
        code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
      });
    }
    if (password !== undefined) {
      const passwordError = validateLocalPasswordStrength(password);
      if (passwordError) {
        return reply.code(400).send({
          error: passwordError,
          code: 'WEAK_PASSWORD',
        });
      }
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const created = await services.repo.createUser({
      ...createUserInput,
      idpProvider: resolvedIdpProvider,
      orgId: team.orgId,
      buId: team.buId,
    });

    let user: User = created;
    if (password !== undefined) {
      await services.repo.setUserPasswordHash(created.userId, hashPassword(password));
      const requireChange = mustChangePassword === true;
      if (requireChange) {
        await services.repo.setUserMustChangePassword(created.userId, true);
      }
      user = {
        ...created,
        hasLocalPassword: true,
        ...(requireChange ? { mustChangePassword: true } : {}),
      };
    }

    let policy: BudgetPolicy;
    if (
      requestedAllowanceSource === 'inherited' ||
      (input.monthlyUsdLimit === undefined &&
        input.dailyUsdLimit === undefined &&
        requestedAllowanceSource !== 'custom')
    ) {
      policy = await applyInheritedAllowanceForUser(services, user, actorEmail);
    } else {
      const inherited = await resolveInheritedAllowanceForScope(services.repo, {
        orgId: user.orgId,
        buId: user.buId,
        teamId: user.teamId,
      });
      const monthlyUsdLimit =
        input.monthlyUsdLimit !== undefined
          ? input.monthlyUsdLimit
          : inherited.monthlyUncapped
            ? 0
            : inherited.monthlyUsdLimit;
      const monthlyUncapped =
        input.monthlyUsdLimit === undefined ? inherited.monthlyUncapped : false;
      const dailyUsdLimit =
        input.dailyUsdLimit !== undefined ? input.dailyUsdLimit : inherited.dailyUsdLimit;
      const allowanceSource: AllowanceSource =
        requestedAllowanceSource === 'custom'
          ? 'custom'
          : allowanceValuesMatch(
                { monthlyUsdLimit, monthlyUncapped, dailyUsdLimit },
                {
                  monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
                  monthlyUncapped: inherited.monthlyUncapped,
                  dailyUsdLimit: inherited.dailyUsdLimit,
                },
              )
            ? 'inherited'
            : 'custom';
      policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
        monthlyUsdLimit,
        monthlyUncapped,
        dailyUsdLimit,
        allowanceSource,
        downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
        updatedBy: actorEmail,
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
    }
    await services.budgetEngine.syncUserIdentityToRedis(user);
    await recordAdminAudit(services, req, {
      action: 'user.create',
      targetType: 'user',
      targetId: user.userId,
      summary: `Created user '${user.email}' (${user.role}) in team '${team.name}'`,
      after: {
        email: user.email,
        role: user.role,
        teamId: user.teamId,
        idpProvider: user.idpProvider,
        hasLocalPassword: Boolean(password),
        monthlyUsdLimit: policy.monthlyUsdLimit,
        dailyUsdLimit: policy.dailyUsdLimit,
        allowanceSource: policy.allowanceSource,
      },
    });
    return reply.code(201).send({ user, policy });
  });

  // Admin password reset / set for local accounts (org_admin all local users + non-retired bootstrap admin; bu_admin own BU non-org_admin local users)
  app.post<{ Params: { userId: string } }>(
    '/api/v1/hierarchy/users/:userId/password',
    async (req, reply) => {
      const input = parseOrReply(AdminSetUserPasswordInputSchema, req.body, reply);
      if (!input) return;

      const passwordError = validateLocalPasswordStrength(input.password);
      if (passwordError) {
        return reply.code(400).send({
          error: passwordError,
          code: 'WEAK_PASSWORD',
        });
      }

      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can reset user passwords',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const target = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!target || target.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(target.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot reset passwords for org-wide accounts',
            code: 'FORBIDDEN_ROLE',
          });
        }
        if (target.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, target.userId)) {
          return reply.code(403).send({
            error: 'BU admins cannot reset passwords for peer BU administrators',
            code: 'FORBIDDEN_ROLE',
          });
        }
      }
      if (!target) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      const idpConfig = await services.repo.getIdpConfig();
      if (!isLocalAuthEnabledForDeployment(services.config, idpConfig)) {
        return reply.code(403).send({
          error:
            'Platform password authentication has been disabled. Manage user credentials in your enterprise identity provider.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }

      const isLocalUser = isStandaloneIdpProvider(target.idpProvider);
      const isBootstrapAdmin =
        target.role === 'org_admin' &&
        (target.idpSubject.includes(':bootstrap:') ||
          (Boolean(services.config.bootstrapAdminEmail) &&
            target.email.toLowerCase() === services.config.bootstrapAdminEmail.toLowerCase()));
      const isNonRetiredBootstrapAdmin = isBootstrapAdmin && !idpConfig.bootstrapAdminRetired;

      if (!isLocalUser && !isNonRetiredBootstrapAdmin) {
        return reply.code(400).send({
          error:
            'Local passwords cannot be set on external IdP-managed accounts. Manage credentials in your enterprise identity provider.',
          code: 'PASSWORD_NOT_ALLOWED_FOR_IDP_USER',
        });
      }

      await services.repo.setUserPasswordHash(target.userId, hashPassword(input.password));
      if (input.mustChangePassword !== undefined) {
        await services.repo.setUserMustChangePassword(target.userId, input.mustChangePassword);
      }
      await services.repo.bumpUserSessionVersion(target.userId);

      await recordAdminAudit(services, req, {
        action: 'user.password_reset',
        targetType: 'user',
        targetId: target.userId,
        summary: `Reset local password for user '${target.email}'`,
        after: {
          userId: target.userId,
          email: target.email,
          hasLocalPassword: true,
          ...(input.mustChangePassword !== undefined
            ? { mustChangePassword: input.mustChangePassword }
            : {}),
        },
      });

      return reply.code(200).send({
        updated: true,
        userId: target.userId,
        ...(input.mustChangePassword !== undefined
          ? { mustChangePassword: input.mustChangePassword }
          : {}),
      });
    },
  );

  // Organization Admin MFA Reset (clears TOTP secret + recovery codes + bumps sessionVersion + audits)
  app.post<{ Params: { userId: string } }>(
    '/api/v1/hierarchy/users/:userId/mfa/reset',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin') {
        return reply.code(403).send({
          error: 'Only organization administrators can reset user MFA',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const target = await services.repo.getUser(req.params.userId);
      if (!target) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      await services.repo.clearUserMfa(target.userId);
      await services.repo.bumpUserSessionVersion(target.userId);

      await recordAdminAudit(services, req, {
        action: 'auth.mfa_reset',
        targetType: 'user',
        targetId: target.userId,
        buId: target.buId,
        summary: `Organization administrator reset TOTP MFA and recovery codes for '${target.email}'`,
        before: {
          userId: target.userId,
          email: target.email,
          mfaEnabled: Boolean(target.mfaEnabled),
        },
        after: {
          userId: target.userId,
          email: target.email,
          mfaEnabled: false,
          recoveryCodesCleared: true,
          sessionRevoked: true,
        },
      });

      return reply.code(200).send({
        reset: true,
        mfaEnabled: false,
        userId: target.userId,
      });
    },
  );

  app.patch<{ Params: { userId: string } }>('/api/v1/hierarchy/users/:userId', async (req, reply) => {
    const input = parseOrReply(UpdateUserInputSchema, req.body, reply);
    if (!input) return;

    const authUser = getAuthenticatedUser(req);
    const existing = await services.repo.getUser(req.params.userId);
    const authEnforced = services.config.authMode !== 'dev_open' || Boolean(authUser);
    const isOrgAdmin = !authEnforced || authUser?.role === 'org_admin';
    if (authUser?.role === 'bu_admin') {
      if (!existing || existing.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'User not found or outside your business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (isOrgWideRole(existing.role) || (input.role && !isBuAdminAllowedRole(input.role))) {
        return reply.code(403).send({
          error:
            'BU admins can only manage bu_admin, team_manager, and developer roles and cannot modify or assign org-wide roles',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      if (existing.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, existing.userId)) {
        return reply.code(403).send({
          error: 'BU admins cannot modify peer BU administrator accounts',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
    }
    if (!existing) {
      return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
    }

    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    if (
      !isOrgAdmin &&
      IDENTITY_BINDING_FIELDS.some((field) => input[field] !== undefined || rawBody[field] !== undefined)
    ) {
      return reply.code(403).send({
        error: 'Only organization administrators can modify identity-binding fields.',
        code: 'FORBIDDEN_IDENTITY_FIELD_UPDATE',
      });
    }

    if (
      input.idpProvider &&
      isStandaloneIdpProvider(input.idpProvider) &&
      !isStandaloneIdpProvider(existing.idpProvider)
    ) {
      const idpConfig = await services.repo.getIdpConfig();
      if (!isLocalAuthEnabledForDeployment(services.config, idpConfig)) {
        return reply.code(400).send({
          error:
            'Cannot switch a user to local authentication while local authentication is disabled.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
    }

    if (
      authUser &&
      isSameActorOrOwner(req, authUser, existing.userId) &&
      (input.status === 'offboarded' || input.status === 'suspended')
    ) {
      return reply.code(409).send({
        error: 'Administrators cannot suspend or offboard their own account.',
        code: 'SELF_OFFBOARD_FORBIDDEN',
      });
    }

    const nextRole = input.role ?? existing.role;
    const nextStatus = input.status ?? existing.status;
    if (
      await wouldLeaveZeroActiveOrgAdmins(services, existing.userId, nextRole, nextStatus)
    ) {
      return reply.code(409).send({
        error:
          'Cannot demote, suspend, or offboard the last active organization administrator.',
        code: 'LAST_ORG_ADMIN_PROTECTED',
      });
    }

    const patch: UpdateUserInput = {};
    if (input.displayName !== undefined) patch.displayName = input.displayName;
    if (input.buId !== undefined) patch.buId = input.buId;
    if (input.teamId !== undefined) patch.teamId = input.teamId;
    if (input.role !== undefined) patch.role = input.role;
    if (input.status !== undefined) patch.status = input.status;
    if (input.offboardedReason !== undefined) patch.offboardedReason = input.offboardedReason;
    if (isOrgAdmin) {
      if (input.identityConflict !== undefined) patch.identityConflict = input.identityConflict;
      if (input.identityConflictDetail !== undefined) {
        patch.identityConflictDetail = input.identityConflictDetail;
      }
      if (input.mustChangePassword !== undefined) {
        patch.mustChangePassword = input.mustChangePassword;
      }
      if (input.idpProvider !== undefined) patch.idpProvider = input.idpProvider;
      if (input.idpSubject !== undefined) patch.idpSubject = input.idpSubject;
      if (input.citizenIdHash !== undefined) patch.citizenIdHash = input.citizenIdHash;
      if (input.authoritativeSourceId !== undefined) {
        patch.authoritativeSourceId = input.authoritativeSourceId;
      }
      if (input.statusSource !== undefined) patch.statusSource = input.statusSource;
    }
    if (patch.status === 'suspended' || patch.status === 'offboarded') {
      patch.statusSource = (isOrgAdmin ? input.statusSource : undefined) ?? 'admin';
    } else if (patch.status === 'active' && existing.status !== 'active') {
      patch.statusSource = (isOrgAdmin ? input.statusSource : undefined) ?? 'idp';
    }
    if (patch.teamId) {
      const targetTeam = await services.repo.getTeam(patch.teamId);
      if (!targetTeam) {
        return reply.code(404).send({ error: `Team '${patch.teamId}' not found`, code: 'TEAM_NOT_FOUND' });
      }
      if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move users to teams in another business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      // Keep BU consistent with reassigned team
      patch.buId = targetTeam.buId;
    } else if (patch.buId) {
      if (authUser?.role === 'bu_admin' && patch.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move users to another business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      const targetBu = await services.repo.getBusinessUnit(patch.buId);
      if (!targetBu) {
        return reply.code(404).send({ error: `Business unit '${patch.buId}' not found`, code: 'BU_NOT_FOUND' });
      }
      const currentTeam = await services.repo.getTeam(existing.teamId);
      if (currentTeam && currentTeam.buId !== targetBu.buId) {
        return reply.code(400).send({
          error: `Cannot assign buId '${targetBu.buId}' while user remains in team '${currentTeam.teamId}' (belongs to '${currentTeam.buId}'). Reassign teamId as well.`,
          code: 'BU_TEAM_MISMATCH',
        });
      }
    }

    let updated: User | null = null;
    let offboardResult: Awaited<ReturnType<typeof offboardUserLifecycle>> | null = null;
    let reactivatedIdentitiesCount = 0;

    if (patch.status === 'offboarded' || patch.status === 'suspended') {
      const reason =
        patch.offboardedReason?.trim() ||
        (patch.status === 'offboarded' ? 'user_status_offboarded' : 'user_status_suspended');
      offboardResult = await offboardUserLifecycle({
        repo: services.repo,
        budgetEngine: services.budgetEngine,
        litellmClient: services.litellmClient,
        user: existing,
        targetStatus: patch.status,
        statusSource: patch.statusSource ?? 'admin',
        reason,
        extraUserPatch: patch,
        logger: req.log,
      });
      updated = offboardResult.user;
    } else if (existing.status !== 'active' && patch.status === 'active') {
      const reactivated = await reactivateUserLifecycle({
        repo: services.repo,
        budgetEngine: services.budgetEngine,
        user: existing,
        statusSource: patch.statusSource ?? 'idp',
        extraUserPatch: patch,
      });
      updated = reactivated.user;
      reactivatedIdentitiesCount = reactivated.reactivatedIdentitiesCount;
    } else {
      updated = await services.repo.updateUser(req.params.userId, patch);
      if (!updated) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }
      await services.budgetEngine.syncUserIdentityToRedis(updated);
    }

    // Re-inherit allowance for non-custom users & propagate updated team_id onto LiteLLM keys
    if (updated.teamId !== existing.teamId && updated.status === 'active') {
      const userPolicy = await applyInheritedAllowanceForUser(
        services,
        updated,
        resolveActorEmail(req, 'ops-admin'),
      );
      await syncUserKeyLimitsToLiteLlm(services, updated.userId, userPolicy);
    }

    const partialFailure = Boolean(offboardResult && offboardResult.litellmDeleteErrors.length > 0);
    const auditAction =
      patch.status === 'offboarded'
        ? 'user.offboard'
        : patch.status === 'suspended'
          ? 'user.suspend'
          : existing.status !== 'active' && updated.status === 'active'
            ? 'user.reactivated'
            : 'user.update';

    const identityBindingBefore: Record<string, unknown> = {};
    const identityBindingAfter: Record<string, unknown> = {};
    if (patch.idpProvider !== undefined && existing.idpProvider !== updated.idpProvider) {
      identityBindingBefore.idpProvider = existing.idpProvider;
      identityBindingAfter.idpProvider = updated.idpProvider;
    }
    if (patch.idpSubject !== undefined && existing.idpSubject !== updated.idpSubject) {
      identityBindingBefore.idpSubject = existing.idpSubject;
      identityBindingAfter.idpSubject = updated.idpSubject;
    }
    if (patch.citizenIdHash !== undefined && existing.citizenIdHash !== updated.citizenIdHash) {
      identityBindingBefore.hasCitizenIdHash = Boolean(existing.citizenIdHash);
      identityBindingAfter.hasCitizenIdHash = Boolean(updated.citizenIdHash);
      identityBindingAfter.citizenIdHashChanged = true;
    }
    if (
      patch.authoritativeSourceId !== undefined &&
      (existing.authoritativeSourceId ?? null) !== (updated.authoritativeSourceId ?? null)
    ) {
      identityBindingBefore.authoritativeSourceId = existing.authoritativeSourceId ?? null;
      identityBindingAfter.authoritativeSourceId = updated.authoritativeSourceId ?? null;
    }

    await recordAdminAudit(services, req, {
      action: auditAction,
      targetType: 'user',
      targetId: updated.userId,
      buId: updated.buId,
      summary: offboardResult
        ? `${patch.status === 'offboarded' ? 'Offboarded' : 'Suspended'} user '${updated.email}' (revoked ${offboardResult.revokedKeysCount} key(s), ${offboardResult.revokedDevicesCount} device(s), ${offboardResult.revokedAdminTokensCount} PAT(s), canceled ${offboardResult.canceledTopupRequestsCount} pending top-up(s)${partialFailure ? '; partialFailure during LiteLLM key deletion' : ''})`
        : auditAction === 'user.reactivated'
          ? `Reactivated user '${updated.email}' from '${existing.status}' (restored ${reactivatedIdentitiesCount} IdP link(s))`
          : `Updated user '${updated.email}' (role=${updated.role}, status=${updated.status})`,
      before: {
        role: existing.role,
        status: existing.status,
        statusSource: existing.statusSource ?? 'idp',
        teamId: existing.teamId,
        buId: existing.buId,
        ...identityBindingBefore,
      },
      after: {
        role: updated.role,
        status: updated.status,
        statusSource: updated.statusSource ?? 'idp',
        offboardedAt: updated.offboardedAt ?? null,
        offboardedReason: updated.offboardedReason ?? null,
        teamId: updated.teamId,
        buId: updated.buId,
        ...identityBindingAfter,
        ...(offboardResult
          ? {
              revokedKeysCount: offboardResult.revokedKeysCount,
              revokedDevicesCount: offboardResult.revokedDevicesCount,
              revokedAdminTokensCount: offboardResult.revokedAdminTokensCount,
              canceledTopupRequestsCount: offboardResult.canceledTopupRequestsCount,
            }
          : {}),
        ...(auditAction === 'user.reactivated' ? { reactivatedIdentitiesCount } : {}),
        ...(partialFailure
          ? {
              partialFailure: true,
              litellmDeleteError: offboardResult!.litellmDeleteErrors.join('; '),
            }
          : {}),
      },
    });

    return updated;
  });

  // Pre-flight offboarding impact summary for a user
  app.get<{ Params: { userId: string } }>(
    '/api/v1/hierarchy/users/:userId/offboard-impact',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can inspect offboarding impact',
          code: 'FORBIDDEN_ROLE',
        });
      }
      const user = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!user || user.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(user.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot offboard org-wide accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (user.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, user.userId)) {
          return reply.code(403).send({
            error: 'BU admins cannot inspect offboarding impact for peer BU administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }
      const impact = await services.repo.getUserOffboardImpact(user.userId);
      if (!impact) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }
      return impact;
    },
  );

  // Add or promote a user's Primary / Secondary team membership (multi-team / multi-BU)
  app.post<{ Params: { userId: string } }>(
    '/api/v1/hierarchy/users/:userId/memberships',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can manage team memberships',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const input = parseOrReply(AddUserMembershipInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const user = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!user || user.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(user.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot modify team memberships for org-wide accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (user.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, user.userId)) {
          return reply.code(403).send({
            error: 'BU admins cannot modify team memberships for peer BU administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (input.scopeRole && !isBuAdminAllowedRole(input.scopeRole)) {
          return reply.code(403).send({
            error: 'BU admins cannot assign org-wide scope roles on team memberships',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
      }

      const targetTeam = await services.repo.getTeam(input.teamId);
      if (!targetTeam) {
        return reply.code(404).send({
          error: `Team '${input.teamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
      if (!targetTeam.active) {
        return reply.code(400).send({
          error: `Target team '${targetTeam.name}' is inactive.`,
          code: 'TEAM_INACTIVE',
        });
      }

      const membershipType = input.membershipType ?? 'secondary';
      if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only add team memberships for teams within their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }

      if (membershipType === 'secondary' && targetTeam.teamId === user.teamId) {
        return reply.code(400).send({
          error: `Team '${targetTeam.name}' is already this user's primary home team.`,
          code: 'CANNOT_DEMOTE_PRIMARY_MEMBERSHIP',
        });
      }

      const membership = await services.repo.upsertUserMembership({
        userId: user.userId,
        orgId: targetTeam.orgId,
        buId: targetTeam.buId,
        teamId: targetTeam.teamId,
        membershipType,
        scopeRole: input.scopeRole ?? null,
        source: 'manual',
      });

      const updatedUser = (await services.repo.getUser(user.userId)) ?? user;
      const memberships = await services.repo.listUserMemberships(user.userId);
      const secondaryTeamIds = memberships
        .filter((m) => m.membershipType === 'secondary' && m.teamId !== updatedUser.teamId)
        .map((m) => m.teamId);

      await services.budgetEngine.syncUserIdentityToRedis(updatedUser);
      if (
        membershipType === 'primary' &&
        updatedUser.teamId !== user.teamId &&
        updatedUser.status === 'active'
      ) {
        const userPolicy = await applyInheritedAllowanceForUser(
          services,
          updatedUser,
          resolveActorEmail(req, 'ops-admin'),
        );
        await syncUserKeyLimitsToLiteLlm(services, updatedUser.userId, userPolicy);
      }
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

      await recordAdminAudit(services, req, {
        action: 'user.membership_upsert',
        targetType: 'user',
        targetId: user.userId,
        buId: targetTeam.buId,
        summary:
          membershipType === 'primary'
            ? `Promoted '${targetTeam.name}' to primary home team for '${user.email}'`
            : `Added '${user.email}' as a secondary member of team '${targetTeam.name}'`,
        before: { teamId: user.teamId, buId: user.buId },
        after: {
          teamId: updatedUser.teamId,
          buId: updatedUser.buId,
          membershipTeamId: targetTeam.teamId,
          membershipType,
          secondaryTeamIds,
        },
      });

      return reply.code(201).send({
        membership,
        memberships,
        secondaryTeamIds,
        user: {
          ...updatedUser,
          memberships,
          secondaryTeamIds,
        },
      });
    },
  );

  // Remove a secondary team membership (never removes a user's primary home team)
  app.delete<{ Params: { userId: string; teamId: string } }>(
    '/api/v1/hierarchy/users/:userId/memberships/:teamId',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (
        authUser &&
        authUser.role !== 'org_admin' &&
        authUser.role !== 'bu_admin' &&
        authUser.role !== 'team_manager'
      ) {
        return reply.code(403).send({
          error: 'Insufficient permissions to remove team memberships',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const user = await services.repo.getUser(req.params.userId);
      const targetTeamId = req.params.teamId;
      if (authUser?.role === 'bu_admin') {
        const targetTeam = await services.repo.getTeam(targetTeamId);
        if (
          !user ||
          (targetTeam
            ? targetTeam.buId !== authUser.buId && user.buId !== authUser.buId
            : user.buId !== authUser.buId)
        ) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      if (!user) {
        return reply.code(404).send({ error: 'User not found', code: 'USER_NOT_FOUND' });
      }
      if (authUser?.role === 'team_manager' && targetTeamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only remove secondary members from their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }

      const removal = await services.repo.removeUserSecondaryMembership(
        user.userId,
        targetTeamId,
      );
      if (!removal.removed) {
        if (removal.reason === 'cannot_remove_primary') {
          return reply.code(409).send({
            error:
              'Cannot remove a primary home team membership. Move or promote another primary team first.',
            code: 'CANNOT_REMOVE_PRIMARY_MEMBERSHIP',
          });
        }
        return reply.code(404).send({
          error: 'Secondary team membership not found',
          code: 'MEMBERSHIP_NOT_FOUND',
        });
      }

      const memberships = await services.repo.listUserMemberships(user.userId);
      const secondaryTeamIds = memberships
        .filter((m) => m.membershipType === 'secondary' && m.teamId !== user.teamId)
        .map((m) => m.teamId);

      await services.budgetEngine.syncUserIdentityToRedis(user);
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

      await recordAdminAudit(services, req, {
        action: 'user.membership_remove',
        targetType: 'user',
        targetId: user.userId,
        buId: user.buId,
        summary: `Removed secondary membership in team '${targetTeamId}' for '${user.email}'`,
        after: {
          removedTeamId: targetTeamId,
          secondaryTeamIds,
        },
      });

      return reply.code(200).send({
        removed: true,
        userId: user.userId,
        teamId: targetTeamId,
        memberships,
        secondaryTeamIds,
      });
    },
  );

  app.delete<{ Params: { userId: string } }>(
    '/api/v1/hierarchy/users/:userId',
    async (req, reply) => {
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
        return reply.code(403).send({
          error: 'Only organization or business unit administrators can delete users',
          code: 'FORBIDDEN_ROLE',
        });
      }

      const existing = await services.repo.getUser(req.params.userId);
      if (authUser?.role === 'bu_admin') {
        if (!existing || existing.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'User not found or outside your business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (isOrgWideRole(existing.role)) {
          return reply.code(403).send({
            error: 'BU admins cannot delete org-wide accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (existing.role === 'bu_admin' && !isSameActorOrOwner(req, authUser, existing.userId)) {
          return reply.code(403).send({
            error: 'BU admins cannot delete peer BU administrator accounts',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
      }
      if (!existing) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }

      if (authUser && isSameActorOrOwner(req, authUser, existing.userId)) {
        return reply.code(409).send({
          error: 'Administrators cannot delete their own account.',
          code: 'SELF_DELETE_FORBIDDEN',
        });
      }

      if (
        await wouldLeaveZeroActiveOrgAdmins(services, existing.userId, existing.role, 'offboarded')
      ) {
        return reply.code(409).send({
          error: 'Cannot delete the last active organization administrator.',
          code: 'LAST_ORG_ADMIN_PROTECTED',
        });
      }

      const teardown = await offboardUserLifecycle({
        repo: services.repo,
        budgetEngine: services.budgetEngine,
        litellmClient: services.litellmClient,
        user: existing,
        targetStatus: 'offboarded',
        statusSource: 'admin',
        reason: 'user_deleted',
        skipUserUpdate: true,
        logger: req.log,
      });

      const deleted = await services.repo.deleteUser(existing.userId);
      if (!deleted) {
        return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
      }
      await services.budgetEngine.deleteUserIdentityFromRedis(existing);

      await recordAdminAudit(services, req, {
        action: 'user.delete',
        targetType: 'user',
        targetId: existing.userId,
        buId: existing.buId,
        summary: `Deleted user '${existing.email}' (${existing.role}) and revoked ${teardown.revokedKeysCount} key(s), ${teardown.revokedDevicesCount} device(s), ${teardown.revokedAdminTokensCount} PAT(s), and canceled ${teardown.canceledTopupRequestsCount} pending top-up(s)`,
        before: {
          email: existing.email,
          displayName: existing.displayName,
          role: existing.role,
          teamId: existing.teamId,
          buId: existing.buId,
          status: existing.status,
          keysRevoked: teardown.revokedKeysCount,
          devicesRevoked: teardown.revokedDevicesCount,
          revokedAdminTokensCount: teardown.revokedAdminTokensCount,
          canceledTopupRequestsCount: teardown.canceledTopupRequestsCount,
        },
        after: {
          deleted: true,
          keysRevoked: teardown.revokedKeysCount,
          devicesRevoked: teardown.revokedDevicesCount,
          revokedAdminTokensCount: teardown.revokedAdminTokensCount,
          canceledTopupRequestsCount: teardown.canceledTopupRequestsCount,
        },
      });

      const response: DeleteScopeResponse = {
        deleted: true,
        scopeType: 'user',
        scopeId: existing.userId,
        keysRevoked: teardown.revokedKeysCount,
        devicesRevoked: teardown.revokedDevicesCount,
      };
      return reply.code(200).send(response);
    },
  );

  app.post('/api/v1/hierarchy/users/bulk-assign', async (req, reply) => {
    const authUser = getAuthenticatedUser(req);
    if (authUser && authUser.role !== 'org_admin' && authUser.role !== 'bu_admin') {
      return reply.code(403).send({
        error: 'Only organization or business unit administrators can bulk-assign users',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const input = parseOrReply(BulkAssignUsersInputSchema, req.body, reply);
    if (!input) return;

    if (authUser?.role === 'bu_admin' && input.targetRole && !isBuAdminAllowedRole(input.targetRole)) {
      return reply.code(403).send({
        error: 'BU admins can only assign bu_admin, team_manager, or developer roles',
        code: 'FORBIDDEN_ROLE_ESCALATION',
      });
    }

    let targetTeam: Team | null = null;
    let targetBu: BusinessUnit | null = null;
    if (input.targetTeamId) {
      targetTeam = await services.repo.getTeam(input.targetTeamId);
      if (!targetTeam) {
        return reply.code(404).send({
          error: `Team '${input.targetTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
      if (authUser?.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins cannot move users to teams in another business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (!targetTeam.active) {
        return reply.code(400).send({
          error: `Target team '${targetTeam.name}' is inactive`,
          code: 'TEAM_INACTIVE',
        });
      }
      targetBu = await services.repo.getBusinessUnit(targetTeam.buId);
    }

    const uniqueUserIds = Array.from(new Set(input.userIds));
    const [loadedUsers, activeUsers] = await Promise.all([
      Promise.all(uniqueUserIds.map((uid) => services.repo.getUser(uid))),
      services.repo.listUsers({ status: 'active' }),
    ]);

    const activeOrgAdminIds = new Set(
      activeUsers.filter((u) => u.role === 'org_admin').map((u) => u.userId),
    );

    const eligibleUsers: User[] = [];
    const skippedReasons: Array<{ userId: string; email?: string; reason: string }> = [];

    for (let i = 0; i < uniqueUserIds.length; i += 1) {
      const userId = uniqueUserIds[i];
      const user = loadedUsers[i];
      if (!user) {
        skippedReasons.push({ userId, reason: 'not_found' });
        continue;
      }
      if (authUser?.role === 'bu_admin' && user.buId !== authUser.buId) {
        skippedReasons.push({ userId: user.userId, reason: 'bu_scope_forbidden' });
        continue;
      }
      if (authUser?.role === 'bu_admin' && isOrgWideRole(user.role)) {
        skippedReasons.push({
          userId: user.userId,
          email: user.email,
          reason: user.role === 'org_admin' ? 'org_admin_protected' : 'org_role_protected',
        });
        continue;
      }
      if (
        authUser &&
        isSameActorOrOwner(req, authUser, user.userId) &&
        (input.targetStatus === 'suspended' || input.targetStatus === 'offboarded')
      ) {
        skippedReasons.push({
          userId: user.userId,
          email: user.email,
          reason: 'self_status_change_forbidden',
        });
        continue;
      }

      const nextRole = input.targetRole ?? user.role;
      const nextStatus = input.targetStatus ?? user.status;
      const wasActiveOrgAdmin = activeOrgAdminIds.has(user.userId);
      const willBeActiveOrgAdmin = nextRole === 'org_admin' && nextStatus === 'active';

      if (wasActiveOrgAdmin && !willBeActiveOrgAdmin && activeOrgAdminIds.size <= 1) {
        skippedReasons.push({
          userId: user.userId,
          email: user.email,
          reason: 'last_org_admin_protected',
        });
        continue;
      }

      const teamChanged = Boolean(
        targetTeam && (user.teamId !== targetTeam.teamId || user.buId !== targetTeam.buId),
      );
      const roleChanged = Boolean(input.targetRole && user.role !== input.targetRole);
      const statusChanged = Boolean(input.targetStatus && user.status !== input.targetStatus);
      if (!teamChanged && !roleChanged && !statusChanged) {
        skippedReasons.push({
          userId: user.userId,
          email: user.email,
          reason: 'unchanged',
        });
        continue;
      }

      if (wasActiveOrgAdmin && !willBeActiveOrgAdmin) {
        activeOrgAdminIds.delete(user.userId);
      } else if (!wasActiveOrgAdmin && willBeActiveOrgAdmin) {
        activeOrgAdminIds.add(user.userId);
      }
      eligibleUsers.push(user);
    }

    if (
      authUser?.role === 'bu_admin' &&
      eligibleUsers.length === 0 &&
      skippedReasons.length > 0 &&
      skippedReasons.every(
        (s) => s.reason === 'org_admin_protected' || s.reason === 'org_role_protected',
      )
    ) {
      return reply.code(403).send({
        error:
          'BU admins cannot modify org-wide accounts (org_admin, finops_viewer, security_auditor)',
        code: 'FORBIDDEN_ROLE_ESCALATION',
      });
    }

    if (input.dryRun === true) {
      const response: BulkAssignUsersResponse = {
        dryRun: true,
        requestedCount: uniqueUserIds.length,
        updatedCount: eligibleUsers.length,
        skippedCount: skippedReasons.length,
        skippedReasons,
        targetTeamId: targetTeam?.teamId ?? null,
        targetTeamName: targetTeam?.name ?? null,
        targetBuId: targetTeam?.buId ?? null,
        targetBuName: targetBu?.name ?? null,
        targetRole: input.targetRole ?? null,
        targetStatus: input.targetStatus ?? null,
      };
      return reply.code(200).send(response);
    }

    let updatedCount = 0;
    for (const user of eligibleUsers) {
      const patch: UpdateUserInput = {};
      if (targetTeam) {
        patch.teamId = targetTeam.teamId;
        patch.buId = targetTeam.buId;
      }
      if (input.targetRole) {
        patch.role = input.targetRole;
      }
      if (input.targetStatus) {
        patch.status = input.targetStatus;
        if (input.targetStatus === 'suspended' || input.targetStatus === 'offboarded') {
          patch.statusSource = 'admin';
        } else if (input.targetStatus === 'active' && user.status !== 'active') {
          patch.statusSource = 'idp';
        }
      }

      let updated: User | null = null;
      if (input.targetStatus === 'suspended' || input.targetStatus === 'offboarded') {
        const reason =
          input.targetStatus === 'offboarded' ? 'user_bulk_offboarded' : 'user_bulk_suspended';
        const lifecycle = await offboardUserLifecycle({
          repo: services.repo,
          budgetEngine: services.budgetEngine,
          litellmClient: services.litellmClient,
          user,
          targetStatus: input.targetStatus,
          statusSource: 'admin',
          reason,
          extraUserPatch: patch,
          logger: req.log,
        });
        updated = lifecycle.user;
      } else if (input.targetStatus === 'active' && user.status !== 'active') {
        const reactivated = await reactivateUserLifecycle({
          repo: services.repo,
          budgetEngine: services.budgetEngine,
          user,
          statusSource: 'idp',
          extraUserPatch: patch,
        });
        updated = reactivated.user;
      } else {
        updated = await services.repo.updateUser(user.userId, patch);
        if (!updated) {
          skippedReasons.push({ userId: user.userId, email: user.email, reason: 'not_found' });
          continue;
        }
        await services.budgetEngine.syncUserIdentityToRedis(updated);
      }

      updatedCount += 1;

      if (targetTeam && updated.teamId !== user.teamId && updated.status === 'active') {
        const userPolicy = await applyInheritedAllowanceForUser(
          services,
          updated,
          resolveActorEmail(req, 'ops-admin'),
        );
        await syncUserKeyLimitsToLiteLlm(services, updated.userId, userPolicy);
      }
    }

    await recordAdminAudit(services, req, {
      action: 'user.bulk_assign',
      targetType: targetTeam ? 'team' : 'user_batch',
      targetId: targetTeam?.teamId ?? `batch:${updatedCount}`,
      summary: `Bulk-assigned ${updatedCount} user(s) (${skippedReasons.length} skipped)${targetTeam ? ` to team '${targetTeam.name}'` : ''}${input.targetRole ? `, role=${input.targetRole}` : ''}${input.targetStatus ? `, status=${input.targetStatus}` : ''}`,
      after: {
        requestedCount: uniqueUserIds.length,
        updatedCount,
        skippedCount: skippedReasons.length,
        targetTeamId: targetTeam?.teamId ?? null,
        targetBuId: targetTeam?.buId ?? null,
        targetRole: input.targetRole ?? null,
        targetStatus: input.targetStatus ?? null,
      },
    });

    const response: BulkAssignUsersResponse = {
      dryRun: false,
      requestedCount: uniqueUserIds.length,
      updatedCount,
      skippedCount: skippedReasons.length,
      skippedReasons,
      targetTeamId: targetTeam?.teamId ?? null,
      targetTeamName: targetTeam?.name ?? null,
      targetBuId: targetTeam?.buId ?? null,
      targetBuName: targetBu?.name ?? null,
      targetRole: input.targetRole ?? null,
      targetStatus: input.targetStatus ?? null,
    };
    return reply.code(200).send(response);
  });

  // Bulk apply user monthly/daily budget caps to an org, BU, team, or explicit user list (supports resetToInherited + dryRun)
  const handleBulkApplyBudget = async (req: FastifyRequest, reply: FastifyReply) => {
    const input = parseOrReply(BulkApplyBudgetInputSchema, req.body, reply);
    if (!input) return;
    const extraInput = parseOrReply(BulkApplyExtraInputSchema, req.body ?? {}, reply);
    if (!extraInput) return;
    const onlyLower = extraInput.onlyLower === true;

    const resetToInherited = Boolean(input.resetToInherited);
    const dailyCapMode = input.dailyCapMode ?? 'keep';
    if (
      !resetToInherited &&
      dailyCapMode === 'set' &&
      (input.dailyUsdLimit === undefined || input.dailyUsdLimit === null)
    ) {
      return reply.code(400).send({
        error: 'dailyUsdLimit is required when dailyCapMode is "set"',
        code: 'VALIDATION_ERROR',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (input.orgWide === true && authUser && authUser.role !== 'org_admin') {
      return reply.code(403).send({
        error: 'Only organization administrators can apply org-wide bulk budget changes',
        code: 'FORBIDDEN_ROLE',
      });
    }

    let targetUsers = await services.repo.listUsers({ status: 'active' });

    if (authUser?.role === 'team_manager') {
      if (input.buId && input.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'Team managers can only bulk-update users in their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (input.teamId && input.teamId !== authUser.teamId) {
        return reply.code(403).send({
          error: 'Team managers can only bulk-update users in their own team',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      targetUsers = targetUsers.filter((u) => u.teamId === authUser.teamId);
    } else if (authUser?.role === 'bu_admin') {
      if (input.buId && input.buId !== authUser.buId) {
        return reply.code(403).send({
          error: 'BU admins can only bulk-update users in their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      targetUsers = targetUsers.filter((u) => u.buId === authUser.buId);
    }

    if (input.buId) {
      targetUsers = targetUsers.filter((u) => u.buId === input.buId);
    }
    if (input.teamId) {
      targetUsers = targetUsers.filter((u) => u.teamId === input.teamId);
    }
    if (input.userIds && input.userIds.length > 0) {
      const idSet = new Set(input.userIds);
      targetUsers = targetUsers.filter((u) => idSet.has(u.userId));
    }

    // Anti-escalation: BU admins cannot bulk-edit org_admin caps; team managers cannot bulk-edit org_admin or bu_admin caps.
    if (authUser?.role === 'bu_admin') {
      const hasOrgAdminTarget = targetUsers.some((u) => u.role === 'org_admin');
      if (input.userIds && input.userIds.length > 0 && hasOrgAdminTarget) {
        return reply.code(403).send({
          error: 'BU admins cannot modify personal budget caps of organization administrators',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      targetUsers = targetUsers.filter((u) => u.role !== 'org_admin');
    } else if (authUser?.role === 'team_manager') {
      const hasHigherAdminTarget = targetUsers.some(
        (u) => u.role === 'org_admin' || u.role === 'bu_admin',
      );
      if (input.userIds && input.userIds.length > 0 && hasHigherAdminTarget) {
        return reply.code(403).send({
          error:
            'Team managers cannot modify personal budget caps of organization or BU administrators',
          code: 'FORBIDDEN_ROLE_ESCALATION',
        });
      }
      targetUsers = targetUsers.filter((u) => u.role !== 'org_admin' && u.role !== 'bu_admin');
    }

    // Segregation of Duties: team_manager and bu_admin cannot alter their own personal cap via bulk-apply
    if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
      if (
        input.userIds &&
        input.userIds.length > 0 &&
        input.userIds.every((id) => isSameActorOrOwner(req, authUser, id))
      ) {
        return reply.code(403).send({
          error: 'Managers and BU admins cannot edit their own personal budget cap (segregation of duties).',
          code: 'SELF_CAP_EDIT_FORBIDDEN',
        });
      }
      targetUsers = targetUsers.filter((u) => !isSameActorOrOwner(req, authUser, u.userId));
    }

    const resolveNextDaily = (existingDaily: number | null | undefined): number | null => {
      if (dailyCapMode === 'remove') return null;
      if (dailyCapMode === 'set') return input.dailyUsdLimit ?? null;
      return existingDaily ?? null;
    };

    const manualNextMonthlyUncapped = Boolean(input.monthlyUncapped);
    const manualNextMonthlyLimit = manualNextMonthlyUncapped ? 0 : (input.monthlyUsdLimit ?? 0);

    const [opsSettings, allPolicies] = await Promise.all([
      services.repo.getOpsSettings(),
      resetToInherited
        ? services.repo.listBudgetPolicies()
        : services.repo.listBudgetPoliciesByScopeIds(
            'user',
            targetUsers.map((u) => u.userId),
          ),
    ]);
    const policyByKey = new Map(allPolicies.map((p) => [`${p.scopeType}:${p.scopeId}`, p]));

    if (onlyLower && !resetToInherited && targetUsers.some((u) => !policyByKey.has(`user:${u.userId}`))) {
      const orgIds = Array.from(new Set(targetUsers.map((u) => u.orgId)));
      const buIds = Array.from(new Set(targetUsers.map((u) => u.buId)));
      const teamIds = Array.from(new Set(targetUsers.map((u) => u.teamId)));
      const [orgPolicies, buPolicies, teamPolicies] = await Promise.all([
        services.repo.listBudgetPoliciesByScopeIds('org', orgIds),
        services.repo.listBudgetPoliciesByScopeIds('bu', buIds),
        services.repo.listBudgetPoliciesByScopeIds('team', teamIds),
      ]);
      for (const p of [...orgPolicies, ...buPolicies, ...teamPolicies]) {
        policyByKey.set(`${p.scopeType}:${p.scopeId}`, p);
      }
    }

    const resolveTargetForUser = (u: User, existing: BudgetPolicy | null) => {
      if (resetToInherited) {
        const resolved = resolveEffectiveMemberAllowance({
          userPolicy: null,
          teamPolicy: policyByKey.get(`team:${u.teamId}`) ?? null,
          buPolicy: policyByKey.get(`bu:${u.buId}`) ?? null,
          orgPolicy: policyByKey.get(`org:${u.orgId}`) ?? null,
          opsSettings,
        });
        return {
          nextMonthlyLimit: resolved.monthlyUncapped ? 0 : resolved.monthlyUsdLimit,
          nextMonthlyUncapped: resolved.monthlyUncapped,
          nextDaily: resolved.dailyUsdLimit,
          nextAllowanceSource: 'inherited' as AllowanceSource,
        };
      }
      return {
        nextMonthlyLimit: manualNextMonthlyLimit,
        nextMonthlyUncapped: manualNextMonthlyUncapped,
        nextDaily: resolveNextDaily(existing?.dailyUsdLimit),
        nextAllowanceSource: 'custom' as AllowanceSource,
      };
    };

    const resolveCurrentMonthlyForOnlyLower = (u: User, existing: BudgetPolicy | null) => {
      if (existing) {
        return {
          curMonthly: existing.monthlyUsdLimit,
          curUncapped: Boolean(existing.monthlyUncapped),
        };
      }
      const resolved = resolveEffectiveMemberAllowance({
        userPolicy: null,
        teamPolicy: policyByKey.get(`team:${u.teamId}`) ?? null,
        buPolicy: policyByKey.get(`bu:${u.buId}`) ?? null,
        orgPolicy: policyByKey.get(`org:${u.orgId}`) ?? null,
        opsSettings,
      });
      return {
        curMonthly: resolved.monthlyUncapped ? 0 : resolved.monthlyUsdLimit,
        curUncapped: resolved.monthlyUncapped,
      };
    };

    const shouldSkipBecauseLower = (
      curUncapped: boolean,
      curMonthly: number,
      nextUncapped: boolean,
      nextMonthly: number,
    ): boolean => {
      if (!onlyLower || curUncapped) return false;
      if (nextUncapped) return true;
      return curMonthly < nextMonthly;
    };

    type SkippedLowerUser = {
      userId: string;
      email: string;
      displayName: string;
      currentMonthlyUsdLimit: number;
    };

    if (input.dryRun === true) {
      const defaultMonthly =
        opsSettings.defaultUserMonthlyUsdLimit ?? DEFAULT_USER_MONTHLY_USD_LIMIT;
      const defaultDaily =
        opsSettings.defaultUserDailyUsdLimit === undefined
          ? DEFAULT_USER_DAILY_USD_LIMIT
          : opsSettings.defaultUserDailyUsdLimit;
      let customCapsOverriddenCount = 0;
      let skippedLowerCount = 0;
      const skippedUsers: SkippedLowerUser[] = [];
      const sampleUsers: Array<{
        userId: string;
        email: string;
        displayName: string;
        currentMonthlyUsdLimit: number;
        currentMonthlyUncapped: boolean;
        currentDailyUsdLimit: number | null;
        nextMonthlyUsdLimit: number;
        nextDailyUsdLimit: number | null;
      }> = [];

      for (let i = 0; i < targetUsers.length; i += 1) {
        const u = targetUsers[i];
        const existing = policyByKey.get(`user:${u.userId}`) ?? null;
        const curMonthly = existing?.monthlyUsdLimit ?? defaultMonthly;
        const curUncapped = Boolean(existing?.monthlyUncapped);
        const curDaily = existing?.dailyUsdLimit ?? null;
        const target = resolveTargetForUser(u, existing);

        if (onlyLower) {
          const currentForCheck = resolveCurrentMonthlyForOnlyLower(u, existing);
          if (
            shouldSkipBecauseLower(
              currentForCheck.curUncapped,
              currentForCheck.curMonthly,
              target.nextMonthlyUncapped,
              target.nextMonthlyLimit,
            )
          ) {
            skippedLowerCount += 1;
            if (skippedUsers.length < MAX_BULK_SKIPPED_USERS) {
              skippedUsers.push({
                userId: u.userId,
                email: u.email,
                displayName: u.displayName,
                currentMonthlyUsdLimit: currentForCheck.curMonthly,
              });
            }
            continue;
          }
        }

        const isCustom =
          existing?.allowanceSource === 'custom' ||
          (existing !== null &&
            (curMonthly !== defaultMonthly || curUncapped || curDaily !== defaultDaily));
        const wouldChange =
          curUncapped !== target.nextMonthlyUncapped ||
          (!target.nextMonthlyUncapped && curMonthly !== target.nextMonthlyLimit) ||
          curDaily !== target.nextDaily ||
          (resetToInherited && existing?.allowanceSource === 'custom');
        if (isCustom && wouldChange) {
          customCapsOverriddenCount += 1;
        }
        if (sampleUsers.length < 10) {
          sampleUsers.push({
            userId: u.userId,
            email: u.email,
            displayName: u.displayName,
            currentMonthlyUsdLimit: curMonthly,
            currentMonthlyUncapped: curUncapped,
            currentDailyUsdLimit: curDaily,
            nextMonthlyUsdLimit: target.nextMonthlyLimit,
            nextDailyUsdLimit: target.nextDaily,
          });
        }
      }

      const affectedCount = targetUsers.length - skippedLowerCount;
      const dryRunResponse: BulkApplyBudgetResponse & {
        affectedCount: number;
        customCapsOverriddenCount: number;
        skippedLowerCount: number;
        skippedUsers: SkippedLowerUser[];
        sampleUsers: typeof sampleUsers;
      } = {
        dryRun: true,
        updatedCount: 0,
        syncedRedisCount: 0,
        affectedCount,
        affectedUserCount: affectedCount,
        customCapsOverriddenCount,
        skippedLowerCount,
        skippedUsers,
        sampleUsers,
        sampleUserEmails: sampleUsers.map((s) => s.email),
      };
      return dryRunResponse;
    }

    if (
      authUser &&
      (authUser.role === 'team_manager' || authUser.role === 'bu_admin') &&
      !resetToInherited
    ) {
      const maxApproveUsd = getTopUpLimitUsd(authUser.role, opsSettings);
      if (maxApproveUsd !== null) {
        const needsParentPolicies = targetUsers.some((u) => {
          const ex = policyByKey.get(`user:${u.userId}`);
          return !ex || (ex.dailyUsdLimit === null && ex.allowanceSource !== 'custom');
        });
        if (needsParentPolicies) {
          const orgIds = Array.from(new Set(targetUsers.map((u) => u.orgId)));
          const buIds = Array.from(new Set(targetUsers.map((u) => u.buId)));
          const teamIds = Array.from(new Set(targetUsers.map((u) => u.teamId)));
          const [orgPolicies, buPolicies, teamPolicies] = await Promise.all([
            services.repo.listBudgetPoliciesByScopeIds('org', orgIds),
            services.repo.listBudgetPoliciesByScopeIds('bu', buIds),
            services.repo.listBudgetPoliciesByScopeIds('team', teamIds),
          ]);
          for (const p of [...orgPolicies, ...buPolicies, ...teamPolicies]) {
            policyByKey.set(`${p.scopeType}:${p.scopeId}`, p);
          }
        }
        const escalationRole =
          authUser.role === 'team_manager'
            ? 'business unit or organization admin'
            : 'organization admin';
        for (const u of targetUsers) {
          const existing = policyByKey.get(`user:${u.userId}`) ?? null;
          const target = resolveTargetForUser(u, existing);
          if (onlyLower) {
            const currentForCheck = resolveCurrentMonthlyForOnlyLower(u, existing);
            if (
              shouldSkipBecauseLower(
                currentForCheck.curUncapped,
                currentForCheck.curMonthly,
                target.nextMonthlyUncapped,
                target.nextMonthlyLimit,
              )
            ) {
              continue;
            }
          }
          const prevDaily =
            existing !== null && existing.allowanceSource === 'custom'
              ? existing.dailyUsdLimit
              : existing?.dailyUsdLimit !== undefined && existing?.dailyUsdLimit !== null
                ? existing.dailyUsdLimit
                : resolveEffectiveMemberAllowance({
                    userPolicy: null,
                    teamPolicy: policyByKey.get(`team:${u.teamId}`) ?? null,
                    buPolicy: policyByKey.get(`bu:${u.buId}`) ?? null,
                    orgPolicy: policyByKey.get(`org:${u.orgId}`) ?? null,
                    opsSettings,
                  }).dailyUsdLimit;
          if (prevDaily !== null && target.nextDaily === null) {
            return reply.code(403).send({
              error: `Removing the $${prevDaily.toFixed(2)} daily limit is above your $${maxApproveUsd.toFixed(2)} limit. Ask a ${escalationRole} to make this change.`,
              code: 'APPROVAL_LIMIT_EXCEEDED',
            });
          }
          if (
            prevDaily !== null &&
            target.nextDaily !== null &&
            target.nextDaily - prevDaily > maxApproveUsd + 1e-9
          ) {
            const delta = target.nextDaily - prevDaily;
            return reply.code(403).send({
              error: `Raising the daily limit from $${prevDaily.toFixed(2)} to $${target.nextDaily.toFixed(2)} (+$${delta.toFixed(2)}) is above your $${maxApproveUsd.toFixed(2)} limit. Ask a ${escalationRole} to make this change.`,
              code: 'APPROVAL_LIMIT_EXCEEDED',
            });
          }
        }
      }
    }

    const actorEmail = resolveActorEmail(req, 'ops-admin');
    const savedTargets: Array<{ userId: string; policy: BudgetPolicy }> = [];
    let skippedLowerCount = 0;
    const skippedUsers: SkippedLowerUser[] = [];
    for (const u of targetUsers) {
      const existing = policyByKey.get(`user:${u.userId}`) ?? null;
      const target = resolveTargetForUser(u, existing);
      if (onlyLower) {
        const currentForCheck = resolveCurrentMonthlyForOnlyLower(u, existing);
        if (
          shouldSkipBecauseLower(
            currentForCheck.curUncapped,
            currentForCheck.curMonthly,
            target.nextMonthlyUncapped,
            target.nextMonthlyLimit,
          )
        ) {
          skippedLowerCount += 1;
          if (skippedUsers.length < MAX_BULK_SKIPPED_USERS) {
            skippedUsers.push({
              userId: u.userId,
              email: u.email,
              displayName: u.displayName,
              currentMonthlyUsdLimit: currentForCheck.curMonthly,
            });
          }
          continue;
        }
      }
      const saved = await services.repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: target.nextMonthlyLimit,
        monthlyUncapped: target.nextMonthlyUncapped,
        dailyUsdLimit: target.nextDaily,
        allowanceSource: target.nextAllowanceSource,
        alertPct1: input.alertPct1 ?? existing?.alertPct1,
        alertPct2: input.alertPct2 ?? existing?.alertPct2,
        downgradePct: input.downgradePct ?? existing?.downgradePct,
        hardStopPct: input.hardStopPct ?? existing?.hardStopPct,
        downgradeMap: existing?.downgradeMap ?? { ...DEFAULT_DOWNGRADE_MAP },
        tpmLimit: existing?.tpmLimit ?? null,
        rpmLimit: existing?.rpmLimit ?? null,
        maxParallelRequests: existing?.maxParallelRequests ?? null,
        allowedModelIds: existing?.allowedModelIds ?? null,
        updatedBy: actorEmail,
      });
      savedTargets.push({ userId: u.userId, policy: saved });
    }

    if (savedTargets.length > 0) {
      await runInBatches(savedTargets, BULK_CONCURRENCY_BATCH_SIZE, async ({ userId, policy }) => {
        await services.budgetEngine.syncPolicyToRedis(policy);
        await syncUserKeyLimitsToLiteLlm(services, userId, policy);
      });
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});
    }
    const updatedCount = savedTargets.length;
    const syncedRedisCount = savedTargets.length;

    await recordAdminAudit(services, req, {
      action: 'budget.bulk_apply',
      targetType: input.orgWide ? 'org' : input.teamId ? 'team' : input.buId ? 'bu' : 'user_batch',
      targetId: input.orgWide ? 'org-wide' : (input.teamId ?? input.buId ?? `batch:${updatedCount}`),
      summary:
        (resetToInherited
          ? `Reset ${updatedCount} user(s) to inherited Team/BU/Company allowance defaults`
          : `Bulk-applied ${manualNextMonthlyUncapped ? 'uncapped' : `$${manualNextMonthlyLimit}/mo`} cap (dailyCapMode=${dailyCapMode}) to ${updatedCount} user(s)`) +
        (skippedLowerCount > 0 ? ` (skipped ${skippedLowerCount} already lower)` : ''),
      after: {
        updatedCount,
        skippedLowerCount,
        onlyLower,
        orgWide: Boolean(input.orgWide),
        resetToInherited,
        monthlyUsdLimit: resetToInherited ? null : manualNextMonthlyLimit,
        monthlyUncapped: resetToInherited ? null : manualNextMonthlyUncapped,
        dailyCapMode: resetToInherited ? 'inherited' : dailyCapMode,
        dailyUsdLimit: !resetToInherited && dailyCapMode === 'set' ? (input.dailyUsdLimit ?? null) : null,
      },
    });

    const response: BulkApplyBudgetResponse & {
      affectedCount: number;
      skippedLowerCount: number;
      skippedUsers: SkippedLowerUser[];
    } = {
      dryRun: false,
      updatedCount,
      syncedRedisCount,
      affectedCount: updatedCount,
      affectedUserCount: updatedCount,
      skippedLowerCount,
      skippedUsers,
    };
    return response;
  };

  app.post('/api/v1/budgets/bulk-apply', handleBulkApplyBudget);
  app.post('/api/v1/hierarchy/bulk-apply-cap', handleBulkApplyBudget);

  // Hierarchical Budget Policy Update (Org / BU / Team / User) + Immediate Redis Sync
  app.put<{ Params: { scopeType: string; scopeId: string } }>(
    '/api/v1/budgets/:scopeType/:scopeId',
    async (req, reply) => {
      const scopeParsed = parseOrReply(ScopeTypeSchema, req.params.scopeType, reply);
      if (!scopeParsed) return;
      const input = parseOrReply(UpsertBudgetPolicyInputSchema, req.body, reply);
      if (!input) return;

      const { scopeId } = req.params;
      const authUser = getAuthenticatedUser(req);
      if (authUser && authUser.role === 'team_manager') {
        if (scopeParsed === 'org' || scopeParsed === 'bu') {
          return reply.code(403).send({
            error: 'Team managers can only modify budgets for their own team members',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (scopeParsed === 'team') {
          if (scopeId !== authUser.teamId) {
            return reply.code(403).send({
              error: 'Team managers cannot modify another team budget policy',
              code: 'FORBIDDEN_TEAM_SCOPE',
            });
          }
          return reply.code(403).send({
            error:
              'Team managers cannot edit their own team budget envelope (segregation of duties). Request a top-up or contact your BU/Org admin.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        if (scopeParsed === 'user' && isSameActorOrOwner(req, authUser, scopeId)) {
          return reply.code(403).send({
            error:
              'Team managers cannot edit their own personal budget cap (segregation of duties). Request a top-up instead.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
      }
      if (authUser && authUser.role === 'bu_admin') {
        if (scopeParsed === 'org') {
          return reply.code(403).send({
            error: 'BU admins cannot modify the organization budget policy',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (scopeParsed === 'bu') {
          if (scopeId !== authUser.buId) {
            return reply.code(403).send({
              error: 'BU admins cannot modify another business unit budget policy',
              code: 'FORBIDDEN_BU_SCOPE',
            });
          }
          return reply.code(403).send({
            error:
              'BU admins cannot edit their own business unit budget envelope (segregation of duties). Escalate to an organization administrator.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
        if (scopeParsed === 'user' && isSameActorOrOwner(req, authUser, scopeId)) {
          return reply.code(403).send({
            error:
              'BU admins cannot edit their own personal budget cap (segregation of duties). Request a top-up instead.',
            code: 'SELF_CAP_EDIT_FORBIDDEN',
          });
        }
      }

      let entityLabel = scopeId;
      if (scopeParsed === 'org') {
        const targetOrg = await services.repo.getOrganization(scopeId);
        if (!targetOrg) {
          return reply.code(404).send({ error: 'Organization not found', code: 'NOT_FOUND' });
        }
        entityLabel = targetOrg.name || scopeId;
      }
      if (scopeParsed === 'bu') {
        const targetBu = await services.repo.getBusinessUnit(scopeId);
        if (!targetBu) {
          return reply.code(404).send({ error: 'Business unit not found', code: 'NOT_FOUND' });
        }
        entityLabel = targetBu.name || scopeId;
      }
      if (scopeParsed === 'team') {
        const targetTeam = await services.repo.getTeam(scopeId);
        if (!targetTeam) {
          return reply.code(404).send({ error: 'Team not found', code: 'NOT_FOUND' });
        }
        if (authUser && authUser.role === 'bu_admin' && targetTeam.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only modify budgets for teams in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        entityLabel = targetTeam.name || scopeId;
      }
      let targetUserObj = null;
      if (scopeParsed === 'user') {
        const targetUser = await services.repo.getUser(scopeId);
        if (!targetUser) {
          return reply.code(404).send({ error: 'User not found', code: 'NOT_FOUND' });
        }
        entityLabel = targetUser.email || targetUser.displayName || scopeId;
        if (authUser && authUser.role === 'team_manager' && targetUser.teamId !== authUser.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only modify budgets for users in their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
        if (
          authUser &&
          authUser.role === 'team_manager' &&
          (targetUser.role === 'org_admin' || targetUser.role === 'bu_admin')
        ) {
          return reply.code(403).send({
            error:
              'Team managers cannot edit personal budgets of organization or BU administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        if (authUser && authUser.role === 'bu_admin' && targetUser.buId !== authUser.buId) {
          return reply.code(403).send({
            error: 'BU admins can only modify budgets for users in their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
        if (authUser && authUser.role === 'bu_admin' && targetUser.role === 'org_admin') {
          return reply.code(403).send({
            error: 'BU admins cannot edit personal budgets of organization administrators',
            code: 'FORBIDDEN_ROLE_ESCALATION',
          });
        }
        targetUserObj = targetUser;
      }

      if (Array.isArray(input.allowedModelIds) && input.allowedModelIds.length > 0) {
        const catalogModels = await services.repo.listModels();
        const catalogById = new Map<string, (typeof catalogModels)[number]>();
        for (const m of catalogModels) {
          catalogById.set(m.modelId, m);
          catalogById.set(resolveModelAlias(m.modelId), m);
        }
        const draftModelIds = Array.from(
          new Set(
            input.allowedModelIds.filter((rawId) => {
              const matched =
                catalogById.get(rawId.trim()) ?? catalogById.get(resolveModelAlias(rawId.trim()));
              return Boolean(matched && (matched.lifecycleStatus ?? 'active') === 'draft');
            }),
          ),
        );
        if (draftModelIds.length > 0) {
          return reply.code(400).send({
            error: `Draft models cannot be added to allowedModelIds: ${draftModelIds.join(', ')}. Verify and promote them first.`,
            code: 'DRAFT_MODEL_NOT_ALLOWED',
            draftModelIds,
          });
        }
      }

      // Segregation of Duties: strip temporary top-up fields from direct PUT /budgets
      // (top-ups MUST go through POST /api/v1/topups + approval workflow or emergency top-up)
      const {
        tempTopupUsd: _strippedTempTopupUsd,
        tempTopupExpiresAt: _strippedTempTopupExpiresAt,
        ...sanitizedPolicyInput
      } = input;
      delete (sanitizedPolicyInput as Record<string, unknown>).activeTopupGrants;

      const beforePolicy = await services.repo.getBudgetPolicy(scopeParsed, scopeId);
      const beforeSnapshot = beforePolicy ? snapshotBudgetPolicyForAudit(beforePolicy) : null;
      const actorEmail = resolveActorEmail(req, 'ops-admin', sanitizedPolicyInput.updatedBy);

      const finalPolicyInput = { ...sanitizedPolicyInput };
      if (scopeParsed === 'user' && targetUserObj) {
        const inherited = await resolveInheritedAllowanceForScope(services.repo, {
          orgId: targetUserObj.orgId,
          buId: targetUserObj.buId,
          teamId: targetUserObj.teamId,
        });
        if (finalPolicyInput.allowanceSource === 'inherited') {
          finalPolicyInput.monthlyUsdLimit = inherited.monthlyUncapped
            ? 0
            : inherited.monthlyUsdLimit;
          finalPolicyInput.monthlyUncapped = inherited.monthlyUncapped;
          finalPolicyInput.dailyUsdLimit = inherited.dailyUsdLimit;
        } else if (finalPolicyInput.allowanceSource !== 'custom') {
          const effUncapped =
            finalPolicyInput.monthlyUncapped !== undefined
              ? Boolean(finalPolicyInput.monthlyUncapped)
              : Boolean(beforePolicy?.monthlyUncapped);
          const effMonthly = effUncapped ? 0 : finalPolicyInput.monthlyUsdLimit;
          const effDaily =
            finalPolicyInput.dailyUsdLimit !== undefined
              ? finalPolicyInput.dailyUsdLimit
              : (beforePolicy?.dailyUsdLimit ?? null);
          const matchesInherited = allowanceValuesMatch(
            { monthlyUsdLimit: effMonthly, monthlyUncapped: effUncapped, dailyUsdLimit: effDaily },
            {
              monthlyUsdLimit: inherited.monthlyUncapped ? 0 : inherited.monthlyUsdLimit,
              monthlyUncapped: inherited.monthlyUncapped,
              dailyUsdLimit: inherited.dailyUsdLimit,
            },
          );
          if (!matchesInherited) {
            finalPolicyInput.allowanceSource = 'custom';
          }
        }
        if (authUser && (authUser.role === 'team_manager' || authUser.role === 'bu_admin')) {
          const opsSettings = await services.repo.getOpsSettings();
          const maxApproveUsd = getTopUpLimitUsd(authUser.role, opsSettings);
          if (maxApproveUsd !== null) {
            const prevDaily =
              beforePolicy !== null && beforePolicy.allowanceSource === 'custom'
                ? beforePolicy.dailyUsdLimit
                : beforePolicy?.dailyUsdLimit !== undefined && beforePolicy?.dailyUsdLimit !== null
                  ? beforePolicy.dailyUsdLimit
                  : inherited.dailyUsdLimit;
            const nextDaily =
              finalPolicyInput.dailyUsdLimit !== undefined
                ? finalPolicyInput.dailyUsdLimit
                : (beforePolicy?.dailyUsdLimit ?? null);
            if (prevDaily !== null && nextDaily === null) {
              const escalationRole =
                authUser.role === 'team_manager'
                  ? 'business unit or organization admin'
                  : 'organization admin';
              return reply.code(403).send({
                error: `Removing the $${prevDaily.toFixed(2)} daily limit is above your $${maxApproveUsd.toFixed(2)} limit. Ask a ${escalationRole} to make this change.`,
                code: 'APPROVAL_LIMIT_EXCEEDED',
              });
            }
            if (prevDaily !== null && nextDaily !== null && nextDaily - prevDaily > maxApproveUsd + 1e-9) {
              const delta = nextDaily - prevDaily;
              const escalationRole =
                authUser.role === 'team_manager'
                  ? 'business unit or organization admin'
                  : 'organization admin';
              return reply.code(403).send({
                error: `Raising the daily limit from $${prevDaily.toFixed(2)} to $${nextDaily.toFixed(2)} (+$${delta.toFixed(2)}) is above your $${maxApproveUsd.toFixed(2)} limit. Ask a ${escalationRole} to make this change.`,
                code: 'APPROVAL_LIMIT_EXCEEDED',
              });
            }
          }
        }
      }

      const policy = await services.repo.upsertBudgetPolicy(scopeParsed, scopeId, {
        ...finalPolicyInput,
        updatedBy: actorEmail,
      });
      await services.budgetEngine.syncPolicyToRedis(policy);
      await services.litellmClient.invalidateGatewayCache({ reloadRouter: false }).catch(() => {});

      const memberDefaultsProvided =
        scopeParsed !== 'user' &&
        (finalPolicyInput.defaultMemberDailyUsdLimit !== undefined ||
          finalPolicyInput.defaultMemberMonthlyUsdLimit !== undefined ||
          finalPolicyInput.defaultMemberMonthlyUncapped !== undefined);
      if (memberDefaultsProvided) {
        if (scopeParsed === 'org') {
          const opsPatch: {
            defaultUserDailyUsdLimit?: number | null;
            defaultUserMonthlyUsdLimit?: number;
            updatedBy: string;
          } = { updatedBy: actorEmail };
          if (finalPolicyInput.defaultMemberDailyUsdLimit !== undefined) {
            opsPatch.defaultUserDailyUsdLimit = finalPolicyInput.defaultMemberDailyUsdLimit;
          }
          if (
            finalPolicyInput.defaultMemberMonthlyUsdLimit !== undefined &&
            finalPolicyInput.defaultMemberMonthlyUsdLimit !== null &&
            !policy.defaultMemberMonthlyUncapped
          ) {
            opsPatch.defaultUserMonthlyUsdLimit = finalPolicyInput.defaultMemberMonthlyUsdLimit;
          }
          if (
            opsPatch.defaultUserDailyUsdLimit !== undefined ||
            opsPatch.defaultUserMonthlyUsdLimit !== undefined
          ) {
            const updatedOps = await services.repo.upsertOpsSettings(opsPatch);
            await services.budgetEngine.syncOpsSettingsToRedis(updatedOps);
          }
        }
        await syncInheritedMemberAllowances(services, {
          scopeType: scopeParsed,
          scopeId,
          dryRun: false,
          updatedBy: actorEmail,
        });
      }

      if (scopeParsed === 'team') {
        await syncTeamToLiteLlm(services, scopeId, policy);
      } else if (scopeParsed === 'user') {
        await syncUserKeyLimitsToLiteLlm(services, scopeId, policy);
        if (targetUserObj) {
          await services.budgetEngine.syncUserIdentityToRedis(targetUserObj);
        }
      }
      const afterSnapshot = snapshotBudgetPolicyForAudit(policy);
      await recordAdminAudit(services, req, {
        action: 'budget.update',
        targetType: scopeParsed,
        targetId: scopeId,
        summary: formatBudgetPolicyAuditSummary(entityLabel, beforeSnapshot, afterSnapshot),
        before: beforeSnapshot ? { ...beforeSnapshot } : null,
        after: { ...afterSnapshot },
      });
      return policy;
    },
  );
}
