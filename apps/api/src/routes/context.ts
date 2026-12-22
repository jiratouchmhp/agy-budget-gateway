import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { ZodType, ZodTypeDef } from 'zod';
import {
  DEFAULT_BUDGET_THRESHOLDS,
  DEFAULT_DOWNGRADE_MAP,
  EXTENSION_PUBLISHER_ID_REGEX,
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
  microUsdToUsd,
  type BudgetPolicy,
  type BusinessUnitNode,
  type EnforcementScope,
  type EnrollmentDeepLinks,
  type HierarchyTreeResponse,
  type HierarchyTreeTotals,
  type IdpProvider,
  type OpsSettings,
  type OrgNode,
  type PaginatedUsersFacets,
  type PaginatedUsersResponse,
  type PortalAuthSource,
  type ScopeBudgetMetrics,
  type ScopeType,
  type TeamNode,
  type User,
  type UserNode,
  type UserRole,
  type UserStatus,
  type BudgetStatus,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import type {
  ControlPlaneRepository,
  ScopeAggregate,
  ScopeSpendRollup,
} from '../db/repository.js';
import type { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import type { BrokerCryptoService } from '../services/brokerCrypto.js';
import type { CloudTraceClient } from '../services/cloudTraceClient.js';
import {
  getBillingMonthInTz,
  getDayStartIsoInTz,
  getMonthStartIsoInTz,
  normalizeTimeZone,
  type BudgetEngine,
} from '../services/budgetEngine.js';
import type { IdpAdapter } from '../services/idpAdapter.js';
import type { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import type { FetchImpl, LiteLlmClient } from '../services/litellmClient.js';
import {
  isEmailDomainAllowedForSource,
  isExplicitPlatformManagedMode,
  resolveEffectiveRoleManagementMode,
} from '../services/multiIdpUserResolver.js';

export interface AppServices {
  config: AppConfig;
  repo: ControlPlaneRepository;
  budgetEngine: BudgetEngine;
  brokerCrypto: BrokerCryptoService;
  idpAdapter: IdpAdapter;
  idpDirectorySync: IdpDirectorySyncService;
  litellmClient: LiteLlmClient;
  bqTelemetry: BigQueryTelemetryService;
  cloudTraceClient: CloudTraceClient;
  sessionSecret: string;
  oidcFetchImpl?: FetchImpl;
}

export interface ResolvedPublicEndpoints {
  controlPlaneHost: string;
  gatewayPublicHost: string;
  brokerPublicUrl: string;
  setupBaseUrl: string;
  otlpEndpoint: string;
}

const KNOWN_AGY_CONNECT_BINARIES = [
  'agy-connect-darwin-arm64',
  'agy-connect-darwin-amd64',
  'agy-connect-linux-amd64',
  'agy-connect-linux-arm64',
  'agy-connect-windows-amd64.exe',
  'agy-connect-windows-arm64.exe',
];

/**
 * Returns true when a team/cohort `expiresAt` timestamp is present and in the past.
 */
export function isCohortExpired(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed <= nowMs;
}

export const DEFAULT_EXTENSION_PUBLISHER_ID = 'gov-agy.agy-connect';

/**
 * Resolves public Control Plane, Gateway, Broker, Setup, and OTLP URLs.
 * When Cloud Run IAP sits in front of the Control Plane (`trustIapHeaders` or `authMode=gcp_identity`),
 * unauthenticated CLI/installer traffic routes through the Gateway's allowlisted `/agy-broker` relay.
 * When `opsSettings.officialDownloadDomain` is set, setup downloads prefer that branded https:// base.
 */
export function resolvePublicEndpoints(
  opsSettings: Pick<
    OpsSettings,
    'controlPlaneHost' | 'gatewayPublicHost' | 'officialDownloadDomain'
  >,
  config: Pick<AppConfig, 'controlPlaneHost' | 'gatewayPublicHost' | 'trustIapHeaders' | 'authMode'>,
  forceRelay = false,
): ResolvedPublicEndpoints {
  const controlPlaneHost = (opsSettings.controlPlaneHost || config.controlPlaneHost || '')
    .trim()
    .replace(/\/+$/, '');
  const gatewayPublicHost = (opsSettings.gatewayPublicHost || config.gatewayPublicHost || '')
    .trim()
    .replace(/\/+$/, '');
  const useGatewayRelay =
    forceRelay || config.trustIapHeaders || config.authMode === 'gcp_identity';
  const brokerPublicUrl = useGatewayRelay
    ? `${gatewayPublicHost}/agy-broker`
    : `${controlPlaneHost}/api/v1/broker`;
  let setupBaseUrl = useGatewayRelay
    ? `${gatewayPublicHost}/agy-broker/setup`
    : `${controlPlaneHost}/api/v1/setup`;
  const rawOfficialDownload = (opsSettings.officialDownloadDomain ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (rawOfficialDownload) {
    try {
      const parsed = new URL(rawOfficialDownload);
      const hasExplicitPath = Boolean(parsed.pathname && parsed.pathname !== '/');
      setupBaseUrl = hasExplicitPath
        ? rawOfficialDownload
        : useGatewayRelay
          ? `${rawOfficialDownload}/agy-broker/setup`
          : `${rawOfficialDownload}/api/v1/setup`;
    } catch {
      // Ignore malformed officialDownloadDomain and keep computed default setupBaseUrl
    }
  }
  const otlpEndpoint = `${gatewayPublicHost}/agy-otel`;
  return {
    controlPlaneHost,
    gatewayPublicHost,
    brokerPublicUrl,
    setupBaseUrl,
    otlpEndpoint,
  };
}

/**
 * Builds properly URL-encoded custom URI deep links for one-click Antigravity IDE extension
 * and native desktop app (`agy-connect`) enrollment.
 */
export function buildEnrollmentDeepLinks(params: {
  bootstrapCode: string;
  brokerUrl: string;
  gatewayUrl: string;
  controlPlaneUrl: string;
  extensionPublisherId?: string | null;
}): EnrollmentDeepLinks {
  const rawPublisher = (params.extensionPublisherId ?? '').trim();
  const publisherId =
    rawPublisher && EXTENSION_PUBLISHER_ID_REGEX.test(rawPublisher)
      ? rawPublisher
      : DEFAULT_EXTENSION_PUBLISHER_ID;
  const query = new URLSearchParams({
    code: params.bootstrapCode,
    broker: params.brokerUrl,
    gateway: params.gatewayUrl,
    controlPlane: params.controlPlaneUrl,
  }).toString();
  return {
    antigravityIde: `antigravity://${publisherId}/enroll?${query}`,
    desktopApp: `agy-connect://enroll?${query}`,
    vscode: `vscode://${publisherId}/enroll?${query}`,
    vscodeInsiders: `vscode-insiders://${publisherId}/enroll?${query}`,
  };
}

/**
 * Returns true when at least one prebuilt `agy-connect` client binary exists in `clientDownloadsDir`.
 */
export function hasAgyConnectBinaries(clientDownloadsDir: string): boolean {
  const dir = clientDownloadsDir.trim();
  if (!dir) return false;
  try {
    if (!fs.existsSync(dir)) return false;
    return KNOWN_AGY_CONNECT_BINARIES.some((name) => fs.existsSync(path.join(dir, name)));
  } catch {
    return false;
  }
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
  if (!emailLower) {
    return null;
  }
  const configuredRole = services.config.oidcServiceAccountRoles?.[emailLower];
  const isAllowlisted =
    Boolean(configuredRole) ||
    services.config.oidcAllowedServiceAccounts.includes(emailLower);
  if (!isAllowlisted) {
    return null;
  }
  const nowIso = new Date().toISOString();
  const subject = params.subject?.trim() || emailLower;
  const effectiveRole = (configuredRole ?? 'org_admin') as UserRole;
  return {
    userId: `sa:${subject}`,
    idpProvider: params.provider,
    idpSubject: subject,
    email: emailLower,
    displayName: params.displayName?.trim() || emailLower,
    orgId: 'system',
    buId: 'system',
    teamId: 'system',
    role: effectiveRole,
    status: 'active',
    lastIdpSyncAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Attempts live Google Cloud Identity provisioning for an IAP-authenticated user who is not
 * yet in `users`.
 * - In `platform_managed` mode: respects `unmappedUserPolicy === 'deny'` (returns null -> 403),
 *   and when JIT is enabled with an explicitly configured platform-managed / directory setup,
 *   provisions directly into `defaultTeamId` (or first active team) as `developer` without
 *   requiring any IdP group mappings.
 * - In `idp_group_mapped` mode: looks up live Cloud Identity groups and creates the user
 *   with their matched BU/Team/Role.
 * Syncs both budget policy and user identity to Redis immediately.
 */
export async function tryAutoProvisionIapUser(
  services: AppServices,
  iapIdentity: IapIdentity,
): Promise<User | null> {
  const emailLower = iapIdentity.email.trim().toLowerCase();
  const [idpConfig, allSources, mappings] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
    services.repo.listIdpGroupMappings(),
  ]);
  const primaryGcpSource =
    allSources.find((s) => s.provider === 'gcp_cloud_identity' && s.isPrimary) ??
    allSources.find((s) => s.provider === 'gcp_cloud_identity' && s.enabled) ??
    null;
  const gcpMappings = mappings.filter((m) => m.idpProvider === 'gcp_cloud_identity');
  const configuredRoleMode =
    primaryGcpSource?.roleManagementMode ?? idpConfig.roleManagementMode ?? 'platform_managed';
  const effectiveUnmappedPolicy =
    primaryGcpSource?.unmappedUserPolicy ?? idpConfig.unmappedUserPolicy;
  const explicitlyPlatformManaged = isExplicitPlatformManagedMode(
    services.repo,
    primaryGcpSource?.sourceId ?? null,
  );
  const effectiveRoleManagementMode = resolveEffectiveRoleManagementMode({
    configuredMode: configuredRoleMode,
    sourceMappingsCount: gcpMappings.length,
    unmappedUserPolicy: effectiveUnmappedPolicy,
    explicitlyPlatformManaged,
  });

  if (effectiveRoleManagementMode === 'platform_managed') {
    if (effectiveUnmappedPolicy === 'deny') {
      return null;
    }
    const effectiveGcpCustomerId = (
      primaryGcpSource?.gcpCustomerId ||
      idpConfig.gcpCustomerId ||
      ''
    ).trim();
    if (!explicitlyPlatformManaged && !effectiveGcpCustomerId) {
      return null;
    }
    const domainCheckSource = {
      allowedDomains: primaryGcpSource?.allowedDomains ?? [],
      gcpDomain: primaryGcpSource?.gcpDomain || idpConfig.gcpDomain || '',
      provider: 'gcp_cloud_identity' as const,
    };
    if (!isEmailDomainAllowedForSource(emailLower, domainCheckSource)) {
      return null;
    }

    const teams = await services.repo.listTeams();
    const preferredDefaultTeamId = primaryGcpSource?.defaultTeamId ?? idpConfig.defaultTeamId;
    const defaultTeam =
      (preferredDefaultTeamId
        ? teams.find((t) => t.teamId === preferredDefaultTeamId && t.active)
        : undefined) ??
      teams.find((t) => t.active) ??
      teams[0] ??
      null;
    if (!defaultTeam || !defaultTeam.active || isCohortExpired(defaultTeam.expiresAt)) {
      return null;
    }

    const nowIso = new Date().toISOString();
    const idpSubject = `iap:${iapIdentity.subject || emailLower}`;
    let created: User;
    try {
      created = await services.repo.createUser({
        email: emailLower,
        displayName: deriveDisplayNameFromEmail(emailLower),
        orgId: defaultTeam.orgId,
        buId: defaultTeam.buId,
        teamId: defaultTeam.teamId,
        role: 'developer',
        status: 'active',
        statusSource: 'idp',
        idpProvider: 'gcp_cloud_identity',
        idpSubject,
        authoritativeSourceId: primaryGcpSource?.sourceId ?? null,
        lastIdpSyncAt: nowIso,
      });
    } catch {
      const raced = await services.repo.getUserByEmail(emailLower);
      return raced;
    }

    await services.repo.upsertUserIdentity({
      userId: created.userId,
      sourceId: primaryGcpSource?.sourceId ?? null,
      idpProvider: 'gcp_cloud_identity',
      idpSubject,
      externalEmail: emailLower,
      emailVerified: true,
      isAuthoritative: true,
      status: 'active',
      lastGroups: [],
      lastSeenAt: nowIso,
    });

    const opsSettings = await services.repo.getOpsSettings();
    const policy = await services.repo.upsertBudgetPolicy('user', created.userId, {
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : 25,
      downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
      updatedBy: 'iap-platform-managed-jit',
    });
    await services.budgetEngine.syncPolicyToRedis(policy);
    await services.budgetEngine.syncUserIdentityToRedis(created);
    return created;
  }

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
      statusSource: 'idp',
      idpProvider: 'gcp_cloud_identity',
      idpSubject: `iap:${iapIdentity.subject || emailLower}`,
    });
  } catch {
    const raced = await services.repo.getUserByEmail(emailLower);
    return raced;
  }

  const opsSettings = await services.repo.getOpsSettings();
  const policy = await services.repo.upsertBudgetPolicy('user', created.userId, {
    monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
    dailyUsdLimit:
      opsSettings.defaultUserDailyUsdLimit !== undefined
        ? opsSettings.defaultUserDailyUsdLimit
        : 25,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    updatedBy: `iap-group-jit:${matched.idpGroupId}`,
  });
  await services.budgetEngine.syncPolicyToRedis(policy);
  await services.budgetEngine.syncUserIdentityToRedis(created);
  return created;
}

/**
 * Resolves the authoritative actor email for control-plane mutations.
 * Never trusts client-supplied body fields for human callers; allows an explicit
 * override only for allowlisted automation service accounts (`sa:*`) or unauthenticated
 * `dev_open` mode.
 */
export function resolveActorEmail(
  req: FastifyRequest,
  fallback = 'ops-admin@enterprise.local',
  bodyOverride?: string | null,
): string {
  const authUser = getAuthenticatedUser(req);
  if (authUser) {
    if (authUser.userId.startsWith('sa:') && bodyOverride?.trim()) {
      return bodyOverride.trim();
    }
    return authUser.email;
  }
  const iap = getIapIdentity(req);
  if (iap?.email) {
    return iap.email;
  }
  return bodyOverride?.trim() || fallback;
}

function extractAuditClientIp(req: FastifyRequest): string | null {
  const rawFwd = req.headers['x-forwarded-for'];
  const firstFwd = (Array.isArray(rawFwd) ? rawFwd[0] : rawFwd)?.split(',')[0]?.trim();
  const raw = (firstFwd || req.ip || '').trim();
  return raw ? raw.slice(0, 64) : null;
}

function extractAuditUserAgent(req: FastifyRequest): string | null {
  const raw = req.headers['user-agent'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return val ? val.slice(0, 256) : null;
}

function extractAuditRequestId(req: FastifyRequest): string | null {
  if (typeof req.id === 'string' && req.id.trim().length > 0) {
    return req.id.trim().slice(0, 128);
  }
  const raw = req.headers['x-request-id'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  return val ? val.slice(0, 128) : null;
}

function extractBuIdFromPayload(val: unknown): string | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  const candidate = (val as { buId?: unknown }).buId;
  if (typeof candidate === 'string' && candidate.trim().length > 0 && candidate.trim() !== 'system') {
    return candidate.trim();
  }
  return null;
}

async function inferAuditBuId(
  services: AppServices,
  entry: {
    targetType: string;
    targetId: string;
    before?: unknown;
    after?: unknown;
    buId?: string | null;
  },
  authUser: User | undefined,
): Promise<string | null> {
  if (entry.buId !== undefined) {
    const trimmed = entry.buId?.trim() ?? '';
    return trimmed && trimmed !== 'system' ? trimmed : null;
  }
  const fromAfter = extractBuIdFromPayload(entry.after);
  if (fromAfter) return fromAfter;
  const fromBefore = extractBuIdFromPayload(entry.before);
  if (fromBefore) return fromBefore;

  const targetType = entry.targetType.trim().toLowerCase();
  const targetId = entry.targetId.trim();
  if (targetType === 'bu' && targetId && targetId !== 'org' && targetId !== 'system') {
    return targetId;
  }
  if (targetType === 'team' && targetId) {
    const team = await services.repo.getTeam(targetId).catch(() => null);
    if (team?.buId) return team.buId;
  } else if (targetType === 'user' && targetId && !targetId.startsWith('sa:')) {
    const user = await services.repo.getUser(targetId).catch(() => null);
    if (user?.buId && user.buId !== 'system') return user.buId;
  } else if (targetType === 'service_account' && targetId) {
    const sa = await services.repo.getServiceAccount(targetId).catch(() => null);
    if (sa?.buId) return sa.buId;
  }

  if (authUser?.buId && authUser.buId !== 'system') {
    return authUser.buId;
  }
  return null;
}

/**
 * Records an append-only administrative audit event with forensic request metadata
 * (`clientIp`, `userAgent`, `authSource`, `requestId`, `buId`) and emits a single-line
 * structured JSON SIEM log (`agy_siem_event: "admin_audit"`) to stdout/Cloud Logging.
 * Best-effort so logging errors never mask or abort committed control-plane changes.
 */
export async function recordAdminAudit(
  services: AppServices,
  req: FastifyRequest,
  entry: {
    action: string;
    targetType: string;
    targetId: string;
    summary: string;
    before?: unknown;
    after?: unknown;
    buId?: string | null;
    actorEmail?: string;
    actorRole?: string;
    authSource?: string;
  },
): Promise<void> {
  try {
    const authUser = getAuthenticatedUser(req);
    const actorEmail = entry.actorEmail?.trim() || resolveActorEmail(req, 'dev-admin@local');
    const actorRole = entry.actorRole?.trim() || authUser?.role || 'org_admin';
    const clientIp = extractAuditClientIp(req);
    const userAgent = extractAuditUserAgent(req);
    const requestId = extractAuditRequestId(req);
    const authSource =
      entry.authSource?.trim() ||
      getAuthenticatedSource(req) ||
      (getIapIdentity(req) ? 'iap' : services.config.authMode === 'dev_open' ? 'dev_open' : 'unknown');
    const buId = await inferAuditBuId(services, entry, authUser);

    const serialize = (val: unknown): string | null => {
      if (val === undefined || val === null) return null;
      try {
        const s = JSON.stringify(val);
        return s.length > 8192 ? `${s.slice(0, 8192)}...` : s;
      } catch {
        return null;
      }
    };
    const saved = await services.repo.recordAdminAuditEvent({
      actorEmail,
      actorRole,
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      summary: entry.summary,
      beforeJson: serialize(entry.before),
      afterJson: serialize(entry.after),
      clientIp,
      userAgent,
      authSource,
      requestId,
      buId,
    });

    const siemLine = JSON.stringify({
      severity: 'NOTICE',
      agy_siem_event: 'admin_audit',
      auditId: saved.auditId,
      eventTs: saved.eventTs,
      actorEmail: saved.actorEmail,
      actorRole: saved.actorRole,
      action: saved.action,
      targetType: saved.targetType,
      targetId: saved.targetId,
      summary: saved.summary,
      clientIp: saved.clientIp ?? null,
      userAgent: saved.userAgent ?? null,
      authSource: saved.authSource ?? null,
      requestId: saved.requestId ?? null,
      buId: saved.buId ?? null,
    });
    process.stdout.write(`${siemLine}\n`);
  } catch (err) {
    console.warn(
      '[AdminAudit] Non-fatal audit write error:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

/**
 * Guards against demoting, suspending, or offboarding the final active `org_admin`.
 */
export async function wouldLeaveZeroActiveOrgAdmins(
  services: AppServices,
  targetUserId: string,
  nextRole: UserRole,
  nextStatus: UserStatus,
): Promise<boolean> {
  if (nextRole === 'org_admin' && nextStatus === 'active') {
    return false;
  }
  const activeUsers = await services.repo.listUsers({ status: 'active' });
  const targetIsActiveOrgAdmin = activeUsers.some(
    (u) => u.userId === targetUserId && u.role === 'org_admin',
  );
  if (!targetIsActiveOrgAdmin) {
    return false;
  }
  const otherOrgAdmins = activeUsers.filter(
    (u) => u.role === 'org_admin' && u.userId !== targetUserId,
  );
  return otherOrgAdmins.length === 0;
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

export function makeFallbackPolicy(scopeType: ScopeType, scopeId: string): BudgetPolicy {
  return {
    policyId: `fallback-${scopeType}-${scopeId}`,
    scopeType,
    scopeId,
    monthlyUsdLimit: 0,
    monthlyUncapped: true,
    dailyUsdLimit: null,
    alertPct1: DEFAULT_BUDGET_THRESHOLDS.alertPct1,
    alertPct2: DEFAULT_BUDGET_THRESHOLDS.alertPct2,
    downgradePct: DEFAULT_BUDGET_THRESHOLDS.downgradePct,
    hardStopPct: DEFAULT_BUDGET_THRESHOLDS.hardStopPct,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    tempTopupUsd: 0,
    tempTopupExpiresAt: null,
    activeTopupGrants: [],
    resetTimezone: 'UTC',
    updatedBy: null,
    updatedAt: new Date().toISOString(),
  };
}

const BUDGET_STATUS_RANK: Record<BudgetStatus, number> = {
  healthy: 0,
  alert: 1,
  downgraded: 2,
  blocked: 3,
};

export function computeEffectiveUserStatus(params: {
  userMetrics: ScopeBudgetMetrics;
  teamMetrics?: ScopeBudgetMetrics;
  buMetrics?: ScopeBudgetMetrics;
  orgMetrics?: ScopeBudgetMetrics;
}): { effectiveStatus: BudgetStatus; limitingScope: EnforcementScope | null } {
  const candidates: Array<{ scope: EnforcementScope; status: BudgetStatus }> = [];

  // User daily vs user monthly
  const uPol = params.userMetrics.policy;
  const userDailyStatus: BudgetStatus =
    params.userMetrics.dailyUtilizationPct !== null
      ? computeBudgetStatus(params.userMetrics.dailyUtilizationPct, {
          alertPct1: uPol.alertPct1,
          downgradePct: uPol.downgradePct,
          hardStopPct: uPol.hardStopPct,
          monthlyUncapped: false,
        })
      : 'healthy';
  const userMonthlyStatus = computeBudgetStatus(
    params.userMetrics.utilizationPct,
    uPol,
    null,
  );
  candidates.push({ scope: 'user_daily', status: userDailyStatus });
  candidates.push({ scope: 'user_monthly', status: userMonthlyStatus });
  if (params.teamMetrics) {
    candidates.push({ scope: 'team_monthly', status: params.teamMetrics.status });
  }
  if (params.buMetrics) {
    candidates.push({ scope: 'bu_monthly', status: params.buMetrics.status });
  }
  if (params.orgMetrics) {
    candidates.push({ scope: 'org_monthly', status: params.orgMetrics.status });
  }

  let worstStatus: BudgetStatus = 'healthy';
  let limitingScope: EnforcementScope | null = null;
  for (const c of candidates) {
    if (BUDGET_STATUS_RANK[c.status] > BUDGET_STATUS_RANK[worstStatus]) {
      worstStatus = c.status;
      limitingScope = c.scope;
    }
  }
  if (worstStatus === 'healthy') {
    limitingScope = null;
  }
  return { effectiveStatus: worstStatus, limitingScope };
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

export function buildMetrics(params: {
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
  const monthlyUncapped = Boolean(params.policy.monthlyUncapped);
  const activeTopupUsd = computeActiveTopupUsd(params.policy, params.now);
  const effectiveLimitUsd = computeEffectiveLimitUsd(params.policy, params.now);
  const dailySpendUsd = microUsdToUsd(params.dailyMicroUsd);
  const dailyLimitUsd =
    params.policy.dailyUsdLimit !== null && params.policy.dailyUsdLimit > 0
      ? Number((params.policy.dailyUsdLimit + activeTopupUsd).toFixed(6))
      : params.policy.dailyUsdLimit;
  const utilizationPct = computeUtilizationPct(
    monthlySpendUsd,
    effectiveLimitUsd,
    monthlyUncapped,
  );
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
    monthlyUncapped,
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

export async function buildHierarchyTree(
  services: AppServices,
  options: { includeUsers?: boolean; authUser?: User } = {},
): Promise<HierarchyTreeResponse> {
  const includeUsers = options.includeUsers !== false;
  const authUser = options.authUser;
  const now = new Date();
  const opsSettings = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingMonth = getBillingMonthInTz(now, timeZone);
  const monthStartIso = getMonthStartIsoInTz(now, timeZone);
  const dayStartIso = getDayStartIsoInTz(now, timeZone);

  const [orgs, allBus, allTeams, allUsers, policies, rollup, bqRollup, activeKeys] = await Promise.all([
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
    includeUsers ? services.repo.listIssuedKeys({ activeOnly: true }) : Promise.resolve([]),
  ]);

  // Scope isolation for bu_admin & team_manager callers
  const bus =
    authUser?.role === 'bu_admin' || authUser?.role === 'team_manager'
      ? allBus.filter((b) => b.buId === authUser.buId)
      : allBus;
  const teams =
    authUser?.role === 'team_manager'
      ? allTeams.filter((t) => t.teamId === authUser.teamId)
      : authUser?.role === 'bu_admin'
        ? allTeams.filter((t) => t.buId === authUser.buId)
        : allTeams;
  const users =
    authUser?.role === 'team_manager'
      ? allUsers.filter((u) => u.teamId === authUser.teamId)
      : authUser?.role === 'bu_admin'
        ? allUsers.filter((u) => u.buId === authUser.buId)
        : allUsers;

  // Merge live Memorystore Redis spend & inflight counters written by LiteLLM callbacks.py.
  // When includeUsers=false (1,000+ user overview/structure views), skip per-user Redis MGET fan-out.
  const redisSnap = await services.budgetEngine.getLiveRedisSpendSnapshot(
    {
      orgIds: orgs.map((o) => o.orgId),
      buIds: bus.map((b) => b.buId),
      teamIds: teams.map((t) => t.teamId),
      userIds: includeUsers ? users.map((u) => u.userId) : [],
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
  const userCountByTeam = new Map<string, number>();
  for (const u of users) {
    if (u.status === 'active') totals.activeUsers += 1;
    else if (u.status === 'suspended') totals.suspendedUsers += 1;
    else totals.offboardedUsers += 1;

    userCountByTeam.set(u.teamId, (userCountByTeam.get(u.teamId) ?? 0) + 1);

    const metrics = buildMetrics({
      policy: getPolicy('user', u.userId),
      agg: mergeScopeAggregate(
        rollup.monthlyByUser.get(u.userId),
        bqRollup.monthlyByUser.get(u.userId),
        includeUsers ? (redisSnap.monthlyByUser.get(u.userId) ?? 0) : 0,
      ),
      dailyMicroUsd: Math.max(
        rollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup.dailyByUser.get(u.userId) ?? 0,
        includeUsers ? (redisSnap.dailyByUser.get(u.userId) ?? 0) : 0,
      ),
      inflightMicroUsd: includeUsers
        ? Math.max(
            services.budgetEngine.getLocalInflightMicroUsd('user_monthly', u.userId, now),
            redisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
          )
        : 0,
      now,
    });

    if (metrics.status === 'healthy') totals.healthyCount += 1;
    else if (metrics.status === 'alert') totals.alertCount += 1;
    else if (metrics.status === 'downgraded') totals.downgradedCount += 1;
    else totals.blockedCount += 1;

    if (includeUsers) {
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
  }

  const teamNodesByBu = new Map<string, TeamNode[]>();
  for (const t of teams) {
    const teamUsers = includeUsers ? (userNodesByTeam.get(t.teamId) ?? []) : [];
    const teamUserCount = userCountByTeam.get(t.teamId) ?? 0;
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
      userCount: teamUserCount,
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

export interface PaginatedUsersQueryInput {
  q?: string;
  buId?: string;
  teamId?: string;
  role?: UserRole;
  userStatus?: UserStatus;
  budgetStatus?: BudgetStatus;
  sortBy: 'spend_desc' | 'utilization_desc' | 'requests_desc' | 'name_asc';
  page: number;
  pageSize: number;
}

/**
 * High-scale server-paginated user directory designed for 1,000–50,000+ users.
 * Computes facets and sorting from SQL + BigQuery spend rollups, then hydrates live
 * Memorystore Redis spend and active key counts ONLY for the active page slice (<= 100 rows).
 */
export async function queryPaginatedUsers(
  services: AppServices,
  query: PaginatedUsersQueryInput,
  authUser?: User,
): Promise<PaginatedUsersResponse> {
  const now = new Date();
  const opsSettings = await services.repo.getOpsSettings();
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingMonth = getBillingMonthInTz(now, timeZone);
  const monthStartIso = getMonthStartIsoInTz(now, timeZone);
  const dayStartIso = getDayStartIsoInTz(now, timeZone);

  const effectiveTeamId =
    authUser?.role === 'team_manager' ? authUser.teamId : query.teamId || undefined;
  const effectiveBuId =
    authUser?.role === 'team_manager'
      ? undefined
      : authUser?.role === 'bu_admin'
        ? authUser.buId
        : query.buId || undefined;

  const [orgs, bus, teams, users, policies, rollup, bqRollup] = await Promise.all([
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
  ]);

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
        agg: mergeScopeAggregate(rollup.monthlyByOrg.get(o.orgId), bqRollup.monthlyByOrg.get(o.orgId), 0),
        dailyMicroUsd: 0,
        inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('org_monthly', o.orgId, now),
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
        agg: mergeScopeAggregate(rollup.monthlyByBu.get(b.buId), bqRollup.monthlyByBu.get(b.buId), 0),
        dailyMicroUsd: 0,
        inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('bu_monthly', b.buId, now),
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
        agg: mergeScopeAggregate(rollup.monthlyByTeam.get(t.teamId), bqRollup.monthlyByTeam.get(t.teamId), 0),
        dailyMicroUsd: 0,
        inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('team_monthly', t.teamId, now),
        now,
      }),
    );
  }

  const facets: PaginatedUsersFacets = {
    total: users.length,
    active: 0,
    suspended: 0,
    offboarded: 0,
    healthy: 0,
    alert: 0,
    downgraded: 0,
    blocked: 0,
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
    if (u.status === 'active') facets.active += 1;
    else if (u.status === 'suspended') facets.suspended += 1;
    else facets.offboarded += 1;

    const metrics = buildMetrics({
      policy: getPolicy('user', u.userId),
      agg: mergeScopeAggregate(rollup.monthlyByUser.get(u.userId), bqRollup.monthlyByUser.get(u.userId), 0),
      dailyMicroUsd: Math.max(
        rollup.dailyByUser.get(u.userId) ?? 0,
        bqRollup.dailyByUser.get(u.userId) ?? 0,
      ),
      inflightMicroUsd: services.budgetEngine.getLocalInflightMicroUsd('user_monthly', u.userId, now),
      now,
    });
    const { effectiveStatus, limitingScope } = computeEffectiveUserStatus({
      userMetrics: metrics,
      teamMetrics: teamMetricsById.get(u.teamId),
      buMetrics: buMetricsById.get(u.buId),
      orgMetrics: orgMetricsById.get(u.orgId),
    });

    if (effectiveStatus === 'healthy') facets.healthy += 1;
    else if (effectiveStatus === 'alert') facets.alert += 1;
    else if (effectiveStatus === 'downgraded') facets.downgraded += 1;
    else facets.blocked += 1;

    if (query.role && u.role !== query.role) continue;
    if (query.userStatus && u.status !== query.userStatus) continue;
    if (query.budgetStatus && effectiveStatus !== query.budgetStatus && metrics.status !== query.budgetStatus) {
      continue;
    }

    const buName = buNameById.get(u.buId) ?? u.buId;
    const teamName = teamNameById.get(u.teamId) ?? u.teamId;
    if (qLower) {
      const hay = `${u.displayName} ${u.email} ${u.userId} ${teamName} ${buName}`.toLowerCase();
      if (!hay.includes(qLower)) continue;
    }

    candidates.push({ user: u, buName, teamName, metrics, effectiveStatus, limitingScope });
  }

  candidates.sort((a, b) => {
    switch (query.sortBy) {
      case 'utilization_desc':
        return (
          b.metrics.utilizationPct - a.metrics.utilizationPct ||
          b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd ||
          a.user.displayName.localeCompare(b.user.displayName)
        );
      case 'requests_desc':
        return (
          b.metrics.requestCount - a.metrics.requestCount ||
          b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd
        );
      case 'name_asc':
        return a.user.displayName.localeCompare(b.user.displayName);
      case 'spend_desc':
      default:
        return (
          b.metrics.monthlySpendUsd - a.metrics.monthlySpendUsd ||
          b.metrics.utilizationPct - a.metrics.utilizationPct ||
          a.user.displayName.localeCompare(b.user.displayName)
        );
    }
  });

  const total = candidates.length;
  const totalPages = Math.max(1, Math.ceil(total / query.pageSize));
  const safePage = Math.min(Math.max(1, query.page), totalPages);
  const startIdx = (safePage - 1) * query.pageSize;
  const pageSlice = candidates.slice(startIdx, startIdx + query.pageSize);

  // Hydrate live Redis spend + active key counts strictly for the current page (<= 100 users)
  const sliceIds = pageSlice.map((c) => c.user.userId);
  const [redisSnap, sliceKeyArrays] = await Promise.all([
    sliceIds.length > 0
      ? services.budgetEngine.getLiveRedisSpendSnapshot(
          { orgIds: [], buIds: [], teamIds: [], userIds: sliceIds },
          now,
        )
      : Promise.resolve({
          monthlyByOrg: new Map<string, number>(),
          monthlyByBu: new Map<string, number>(),
          monthlyByTeam: new Map<string, number>(),
          monthlyByUser: new Map<string, number>(),
          dailyByUser: new Map<string, number>(),
          inflightMonthlyByOrg: new Map<string, number>(),
          inflightMonthlyByBu: new Map<string, number>(),
          inflightMonthlyByTeam: new Map<string, number>(),
          inflightMonthlyByUser: new Map<string, number>(),
        }),
    Promise.all(
      sliceIds.map((uid) => services.repo.listIssuedKeys({ userId: uid, activeOnly: true })),
    ),
  ]);

  const items = pageSlice.map((entry, idx) => {
    const u = entry.user;
    const hydratedMetrics = buildMetrics({
      policy: entry.metrics.policy,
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
    const hydratedEffective = computeEffectiveUserStatus({
      userMetrics: hydratedMetrics,
      teamMetrics: teamMetricsById.get(u.teamId),
      buMetrics: buMetricsById.get(u.buId),
      orgMetrics: orgMetricsById.get(u.orgId),
    });
    const { status: userStatus, ...userRest } = u;
    return {
      ...userRest,
      ...hydratedMetrics,
      userStatus,
      activeKeyCount: sliceKeyArrays[idx]?.length ?? 0,
      limitingScope: hydratedEffective.limitingScope,
      effectiveStatus: hydratedEffective.effectiveStatus,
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
