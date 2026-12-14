import type { FastifyReply, FastifyRequest } from 'fastify';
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
  type IdpProvider,
  type OrgNode,
  type PortalAuthSource,
  type ScopeBudgetMetrics,
  type ScopeType,
  type TeamNode,
  type User,
  type UserNode,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type {
  ControlPlaneRepository,
  ScopeAggregate,
  ScopeSpendRollup,
} from '../db/repository.js';
import type { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import {
  getUtcBillingMonth,
  getUtcDayStartIso,
  getUtcMonthStartIso,
  type BudgetEngine,
} from '../services/budgetEngine.js';
import type { IdpAdapter } from '../services/idpAdapter.js';
import type { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import type { FetchImpl, LiteLlmClient } from '../services/litellmClient.js';

export interface AppServices {
  config: AppConfig;
  repo: ControlPlaneRepository;
  budgetEngine: BudgetEngine;
  idpAdapter: IdpAdapter;
  idpDirectorySync: IdpDirectorySyncService;
  litellmClient: LiteLlmClient;
  bqTelemetry: BigQueryTelemetryService;
  sessionSecret: string;
  oidcFetchImpl?: FetchImpl;
}

function deriveDisplayNameFromEmail(email: string): string {
  const localPart = email.split('@')[0] ?? '';
  const formatted = localPart
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

/**
 * Resolves an allowlisted GCP automation service account (`OIDC_ALLOWED_SERVICE_ACCOUNTS`)
 * to a synthetic active `org_admin` user. Used for both direct OIDC Bearer tokens and
 * Cloud Run built-in IAP requests where IAP strips `Authorization` and forwards the
 * verified service account email in `X-Goog-Authenticated-User-Email`.
 */
export function resolveAllowlistedServiceAccountUser(
  services: AppServices,
  params: {
    email: string | null | undefined;
    subject?: string | null;
    provider: IdpProvider;
    displayName?: string | null;
  },
): User | null {
  const emailLower = params.email?.trim().toLowerCase() ?? '';
  if (!emailLower || !services.config.oidcAllowedServiceAccounts.includes(emailLower)) {
    return null;
  }
  const nowIso = new Date().toISOString();
  const subject = params.subject?.trim() || emailLower;
  return {
    userId: `sa:${subject}`,
    idpProvider: params.provider,
    idpSubject: subject,
    email: emailLower,
    displayName: params.displayName?.trim() || emailLower,
    orgId: 'system',
    buId: 'system',
    teamId: 'system',
    role: 'org_admin',
    status: 'active',
    lastIdpSyncAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Attempts live Google Cloud Identity group lookup for an IAP-authenticated user who is not
 * yet in `users`. If any group matches `idp_group_mappings`, creates the active user with their
 * mapped BU/Team/Role and syncs their default budget policy to Redis immediately.
 */
export async function tryAutoProvisionIapUser(
  services: AppServices,
  iapIdentity: IapIdentity,
): Promise<User | null> {
  const emailLower = iapIdentity.email.trim().toLowerCase();
  const [idpConfig, mappings] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpGroupMappings(),
  ]);
  const gcpMappings = mappings.filter((m) => m.idpProvider === 'gcp_cloud_identity');
  if (gcpMappings.length === 0) {
    return null;
  }

  const groupResult = await services.idpDirectorySync.lookupUserGroups(idpConfig, emailLower);
  if (groupResult.groups.length === 0) {
    return null;
  }

  const matched = services.idpAdapter.resolveMappingForGroups(
    'gcp_cloud_identity',
    groupResult.groups,
    gcpMappings,
  );
  if (!matched) {
    return null;
  }

  const targetTeam = await services.repo.getTeam(matched.teamId);
  if (!targetTeam || !targetTeam.active) {
    return null;
  }

  let created: User;
  try {
    created = await services.repo.createUser({
      email: emailLower,
      displayName: deriveDisplayNameFromEmail(emailLower),
      orgId: targetTeam.orgId,
      buId: targetTeam.buId,
      teamId: targetTeam.teamId,
      role: matched.assignedRole,
      status: 'active',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: `iap:${iapIdentity.subject || emailLower}`,
    });
  } catch {
    const raced = await services.repo.getUserByEmail(emailLower);
    return raced;
  }

  const policy = await services.repo.upsertBudgetPolicy('user', created.userId, {
    monthlyUsdLimit: 100,
    dailyUsdLimit: 25,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    updatedBy: `iap-group-jit:${matched.idpGroupId}`,
  });
  await services.budgetEngine.syncPolicyToRedis(policy);
  return created;
}

const authenticatedUsers = new WeakMap<FastifyRequest, User>();
const authenticatedSources = new WeakMap<FastifyRequest, PortalAuthSource>();

export function setAuthenticatedUser(
  req: FastifyRequest,
  user: User,
  source: PortalAuthSource = 'oidc',
): void {
  authenticatedUsers.set(req, user);
  authenticatedSources.set(req, source);
}

export function getAuthenticatedUser(req: FastifyRequest): User | undefined {
  return authenticatedUsers.get(req);
}

export function getAuthenticatedSource(req: FastifyRequest): PortalAuthSource | undefined {
  return authenticatedSources.get(req);
}

export interface IapIdentity {
  email: string;
  subject?: string;
}

const iapIdentities = new WeakMap<FastifyRequest, IapIdentity>();

export function setIapIdentity(req: FastifyRequest, identity: IapIdentity): void {
  iapIdentities.set(req, identity);
}

export function getIapIdentity(req: FastifyRequest): IapIdentity | undefined {
  return iapIdentities.get(req);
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
  return {
    spendMicroUsd,
    requestCount,
    downgradedCount,
    blockedCount,
  };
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
  const dailyLimitUsd =
    params.policy.dailyUsdLimit !== null && params.policy.dailyUsdLimit > 0
      ? Number((params.policy.dailyUsdLimit + activeTopupUsd).toFixed(6))
      : params.policy.dailyUsdLimit;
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

  const [orgs, bus, teams, users, policies, rollup, bqRollup, activeKeys] = await Promise.all([
    services.repo.listOrganizations(),
    services.repo.listBusinessUnits(),
    services.repo.listTeams(),
    services.repo.listUsers(),
    services.repo.listBudgetPolicies(),
    services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
    services.bqTelemetry.isFinOpsEnabled
      ? services.bqTelemetry
          .getScopeSpendSummary({ monthStartIso, dayStartIso })
          .catch((err) => {
            console.error(
              '[buildHierarchyTree] BigQuery scope summary failed (falling back to SQL/Redis):',
              err instanceof Error ? err.message : String(err),
            );
            return emptyRollup();
          })
      : Promise.resolve(emptyRollup()),
    services.repo.listIssuedKeys({ activeOnly: true }),
  ]);

  // Merge live Memorystore Redis spend & inflight counters written by LiteLLM callbacks.py
  const redisSnap = await services.budgetEngine.getLiveRedisSpendSnapshot(
    {
      orgIds: orgs.map((o) => o.orgId),
      buIds: bus.map((b) => b.buId),
      teamIds: teams.map((t) => t.teamId),
      userIds: users.map((u) => u.userId),
    },
    now,
  );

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
        services.budgetEngine.getLocalInflightMicroUsd('user_monthly', u.userId, now),
        redisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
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
      agg: mergeScopeAggregate(
        rollup.monthlyByTeam.get(t.teamId),
        bqRollup.monthlyByTeam.get(t.teamId),
        redisSnap.monthlyByTeam.get(t.teamId) ?? 0,
      ),
      dailyMicroUsd: 0,
      inflightMicroUsd: Math.max(
        services.budgetEngine.getLocalInflightMicroUsd('team_monthly', t.teamId, now),
        redisSnap.inflightMonthlyByTeam.get(t.teamId) ?? 0,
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
      agg: mergeScopeAggregate(
        rollup.monthlyByBu.get(b.buId),
        bqRollup.monthlyByBu.get(b.buId),
        redisSnap.monthlyByBu.get(b.buId) ?? 0,
      ),
      dailyMicroUsd: 0,
      inflightMicroUsd: Math.max(
        services.budgetEngine.getLocalInflightMicroUsd('bu_monthly', b.buId, now),
        redisSnap.inflightMonthlyByBu.get(b.buId) ?? 0,
      ),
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
      agg: mergeScopeAggregate(
        rollup.monthlyByOrg.get(o.orgId),
        bqRollup.monthlyByOrg.get(o.orgId),
        redisSnap.monthlyByOrg.get(o.orgId) ?? 0,
      ),
      dailyMicroUsd: 0,
      inflightMicroUsd: Math.max(
        services.budgetEngine.getLocalInflightMicroUsd('org_monthly', o.orgId, now),
        redisSnap.inflightMonthlyByOrg.get(o.orgId) ?? 0,
      ),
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

/**
 * Best-effort synchronization of a Control Plane Team and its native TPM/RPM/Concurrency
 * velocity limits into LiteLLM OSS (`/team/update` or `/team/new`).
 * Returns the synced LiteLLM `team_id` when remote LiteLLM accepted it, or `null` if offline/skipped.
 */
export async function syncTeamToLiteLlm(
  services: AppServices,
  teamId: string,
  policyOverride?: BudgetPolicy | null,
): Promise<string | null> {
  if (!services.litellmClient.isRemote) {
    return null;
  }
  const team = await services.repo.getTeam(teamId);
  if (!team) {
    return null;
  }
  const [bu, policy] = await Promise.all([
    services.repo.getBusinessUnit(team.buId),
    policyOverride !== undefined
      ? Promise.resolve(policyOverride)
      : services.repo.getBudgetPolicy('team', team.teamId),
  ]);
  const targetLiteLlmTeamId = team.litellmTeamId || team.teamId;
  try {
    const res = await services.litellmClient.syncTeam({
      teamId: targetLiteLlmTeamId,
      teamAlias: team.name,
      orgId: team.orgId,
      buId: team.buId,
      costCenter: bu?.costCenter ?? null,
      tpmLimit: policy?.tpmLimit ?? null,
      rpmLimit: policy?.rpmLimit ?? null,
      maxParallelRequests: policy?.maxParallelRequests ?? null,
    });
    if (res.synced && team.litellmTeamId !== res.litellmTeamId) {
      await services.repo.updateTeam(team.teamId, { litellmTeamId: res.litellmTeamId }).catch(() => {});
    }
    return res.synced ? res.litellmTeamId : null;
  } catch (err) {
    console.warn(
      `[LiteLLM Team Sync] Non-fatal sync failure for team '${teamId}':`,
      err instanceof Error ? err.message : String(err),
    );
    return null;
  }
}

/**
 * Best-effort propagation of a user's LiteLLM OSS native rate limits (`tpmLimit`, `rpmLimit`,
 * `maxParallelRequests`) onto all active virtual keys via `POST /key/update`.
 */
export async function syncUserKeyLimitsToLiteLlm(
  services: AppServices,
  userId: string,
  policy: BudgetPolicy,
): Promise<void> {
  if (!services.litellmClient.isRemote) {
    return;
  }
  const [user, keys] = await Promise.all([
    services.repo.getUser(userId),
    services.repo.listIssuedKeys({ userId }),
  ]);
  if (!user) return;
  const activeKeys = keys.filter((k) => !k.revokedAt);
  if (activeKeys.length === 0) return;

  const syncedTeamId = await syncTeamToLiteLlm(services, user.teamId);
  await Promise.all(
    activeKeys.map((k) =>
      services.litellmClient
        .updateKeyLimits({
          keyHash: k.litellmKeyHash,
          litellmTeamId: syncedTeamId,
          tpmLimit: policy.tpmLimit ?? null,
          rpmLimit: policy.rpmLimit ?? null,
          maxParallelRequests: policy.maxParallelRequests ?? null,
        })
        .catch((err) => {
          console.warn(
            `[LiteLLM Key Sync] Non-fatal /key/update failure for key '${k.keyId}':`,
            err instanceof Error ? err.message : String(err),
          );
        }),
    ),
  );
}
