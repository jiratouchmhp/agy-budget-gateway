import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { z, type ZodType } from 'zod';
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
  type IdpSourceConfig,
  type OpsSettings,
  type OrgNode,
  type PortalAuthSource,
  type ScopeBudgetMetrics,
  type ScopeType,
  type TeamNode,
  type User,
  type UserNode,
  type UserRole,
  type UserStatus,
  type UserTeamMembership,
  type BudgetStatus,
} from '@agy/shared';
import { isPlaceholderControlPlaneHost, type AppConfig } from '../config.js';
import type {
  ControlPlaneRepository,
  ScopeAggregate,
  ScopeSpendRollup,
} from '../db/repository.js';
import type { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import type { BrokerCryptoService } from '../services/brokerCrypto.js';
import type { CloudTraceClient } from '../services/cloudTraceClient.js';
import {
  computeDailyActiveTopup,
  getMonthKey,
  getPeriodKeys,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
  type BudgetEngine,
} from '../services/budgetEngine.js';
import { applyInheritedAllowanceForUser } from '../services/memberAllowanceSync.js';
import type { IdpAdapter, VerifiedOidcClaims } from '../services/idpAdapter.js';
import type { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import type { EvalRunnerJob } from '../services/evalRunnerJob.js';
import type { FetchImpl, LiteLlmClient } from '../services/litellmClient.js';
import {
  idpSourceToConfig,
  isEmailDomainAllowedForSource,
  isExplicitPlatformManagedMode,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  type ResolveCanonicalUserParams,
} from '../services/multiIdpUserResolver.js';
import { extractClientIp } from '../services/rateLimiter.js';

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
  evalRunnerJob: EvalRunnerJob;
  sessionSecret: string;
  oidcFetchImpl?: FetchImpl;
}

export interface ResolvedPublicEndpoints {
  controlPlaneHost: string;
  gatewayPublicHost: string;
  brokerPublicUrl: string;
  setupBaseUrl: string;
  externalReleaseBaseUrl: string | null;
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

export const DEFAULT_EXTENSION_PUBLISHER_ID = 'antigravity-gateway.agy-connect';

function normalizeHttpsReleaseBaseUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * Resolves public Control Plane, Gateway, Broker, Setup, and OTLP URLs.
 * When Cloud Run IAP sits in front of the Control Plane (`trustIapHeaders` or `authMode=gcp_identity`),
 * unauthenticated CLI/installer traffic routes through the Gateway's allowlisted `/agy-broker` relay.
 * When `opsSettings.officialDownloadDomain` is a bare origin or ends with a setup API path
 * (`/setup`, `/api/v1/setup`, `/agy-broker/setup`), setup endpoints prefer that branded https:// base.
 * When `opsSettings.officialDownloadDomain` has a non-API static path (e.g. GitHub Releases or GCS),
 * `setupBaseUrl` stays on the working API while `externalReleaseBaseUrl` exposes the static mirror.
 */
export function resolvePublicEndpoints(
  opsSettings: Pick<
    OpsSettings,
    'controlPlaneHost' | 'gatewayPublicHost' | 'officialDownloadDomain'
  >,
  config: Pick<
    AppConfig,
    'controlPlaneHost' | 'gatewayPublicHost' | 'trustIapHeaders' | 'authMode'
  > & { clientReleaseBaseUrl?: string },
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
  let externalReleaseBaseUrl: string | null = normalizeHttpsReleaseBaseUrl(
    config.clientReleaseBaseUrl,
  );
  const rawOfficialDownload = (opsSettings.officialDownloadDomain ?? '')
    .trim()
    .replace(/\/+$/, '');
  if (rawOfficialDownload) {
    try {
      const parsed = new URL(rawOfficialDownload);
      const normalizedPath = parsed.pathname.replace(/\/+$/, '');
      const lowerPath = normalizedPath.toLowerCase();
      const isBareOrigin = parsed.pathname === '/' || normalizedPath === '';
      const isSetupApiPath =
        lowerPath === '/setup' ||
        lowerPath === '/api/v1/setup' ||
        lowerPath === '/agy-broker/setup' ||
        lowerPath.endsWith('/setup');
      if (isBareOrigin) {
        setupBaseUrl = useGatewayRelay
          ? `${rawOfficialDownload}/agy-broker/setup`
          : `${rawOfficialDownload}/api/v1/setup`;
      } else if (isSetupApiPath) {
        setupBaseUrl = rawOfficialDownload;
      } else if (parsed.protocol === 'https:') {
        externalReleaseBaseUrl = rawOfficialDownload;
      }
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
    externalReleaseBaseUrl,
    otlpEndpoint,
  };
}

export interface DeriveControlPlaneOriginOptions {
  /** Runtime environment (`config.nodeEnv`). Defaults to `process.env.NODE_ENV ?? 'development'`. */
  nodeEnv?: string;
  /** Optional fallback host (e.g. `config.controlPlaneHost`) when `configuredControlPlaneHost` is blank or placeholder. */
  fallbackControlPlaneHost?: string;
  /** Optional predicate identifying placeholder hosts (defaults to `isPlaceholderControlPlaneHost`). */
  isPlaceholderHost?: (raw: string | null | undefined) => boolean;
}

/**
 * Resolves the canonical Control Plane origin (`https://host[:port]`) for OIDC redirects,
 * SAML EntityID/ACS/Destination/Recipient validation, SCIM resource URLs, and IdP live tests.
 *
 * - Prefers an explicit, valid, non-placeholder `configuredControlPlaneHost` (or fallback).
 * - In `NODE_ENV=production`, never trusts `X-Forwarded-Host` or `Host` headers; throws when
 *   no valid non-placeholder `CONTROL_PLANE_HOST` is configured.
 * - Outside production, falls back to `X-Forwarded-Host` / `Host` (excluding `localhost:80`),
 *   then the configured host URL, then `http://localhost:8080`.
 */
export function deriveControlPlaneOrigin(
  req: FastifyRequest | undefined,
  configuredControlPlaneHost: string,
  options: DeriveControlPlaneOriginOptions = {},
): string {
  const isPlaceholder = options.isPlaceholderHost ?? isPlaceholderControlPlaneHost;
  const candidates = [configuredControlPlaneHost, options.fallbackControlPlaneHost ?? ''];
  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed || isPlaceholder(trimmed)) continue;
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(withScheme);
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        parsed.username === '' &&
        parsed.password === ''
      ) {
        return parsed.origin;
      }
    } catch {
      // Try next candidate
    }
  }

  const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  if (nodeEnv === 'production') {
    throw new Error(
      'CONTROL_PLANE_HOST must be configured to a valid non-placeholder origin in production; refusing to trust X-Forwarded-Host or Host headers.',
    );
  }

  if (req) {
    const rawFwdHost = req.headers['x-forwarded-host'];
    const fwdHost = (Array.isArray(rawFwdHost) ? rawFwdHost[0] : rawFwdHost)?.split(',')[0]?.trim();
    const rawHost = req.headers.host;
    const headerHost = fwdHost || (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim() || '';

    const rawProto = req.headers['x-forwarded-proto'];
    const proto = (
      (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim() ||
      req.protocol ||
      'https'
    ).toLowerCase();

    if (headerHost && headerHost !== 'localhost:80' && (proto === 'http' || proto === 'https')) {
      try {
        const parsed = new URL(`${proto}://${headerHost}`);
        if (parsed.username === '' && parsed.password === '' && parsed.host) {
          return parsed.origin;
        }
      } catch {
        // Fall through to configured host
      }
    }
  }

  for (const raw of candidates) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) continue;
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(withScheme);
      if (
        (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
        parsed.username === '' &&
        parsed.password === ''
      ) {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed candidate
    }
  }
  return 'http://localhost:8080';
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

const BU_ADMIN_ALLOWED_ROLES: ReadonlySet<UserRole> = new Set([
  'bu_admin',
  'team_manager',
  'developer',
]);
const ORG_WIDE_ROLES: ReadonlySet<UserRole> = new Set([
  'org_admin',
  'finops_viewer',
  'security_auditor',
]);

export function isBuAdminAllowedRole(role: UserRole): boolean {
  return BU_ADMIN_ALLOWED_ROLES.has(role);
}

export function isOrgWideRole(role: UserRole): boolean {
  return ORG_WIDE_ROLES.has(role);
}

/**
 * Resolves an allowlisted GCP automation service account (`OIDC_ALLOWED_SERVICE_ACCOUNTS`)
 * to a synthetic active user (default `org_admin`). Used for both direct JWKS-verified
 * `gcp_cloud_identity` OIDC Bearer tokens and Cloud Run built-in IAP requests where Google IAP
 * strips `Authorization` and forwards the verified service account email.
 */
export function resolveAllowlistedServiceAccountUser(
  services: AppServices,
  params: {
    email: string | null | undefined;
    subject?: string | null;
    provider: IdpProvider;
    displayName?: string | null;
    /** Optional for IAP callers (which inherit Google IAP verification); OIDC callers must pass verified status explicitly. */
    emailVerified?: boolean;
    verifiedByJwks?: boolean;
  },
): User | null {
  if (params.provider !== 'gcp_cloud_identity') {
    return null;
  }
  if (params.emailVerified === false || params.verifiedByJwks === false) {
    return null;
  }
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
  const explicitlyPlatformManaged = await isExplicitPlatformManagedMode(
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

    await applyInheritedAllowanceForUser(services, created, 'iap-platform-managed-jit');
    await services.budgetEngine.syncUserIdentityToRedis(created);
    return created;
  }

  if (gcpMappings.length === 0) {
    return null;
  }

  const groupDomainCheckSource = {
    allowedDomains: primaryGcpSource?.allowedDomains ?? [],
    gcpDomain: primaryGcpSource?.gcpDomain || idpConfig.gcpDomain || '',
    provider: 'gcp_cloud_identity' as const,
  };
  if (!isEmailDomainAllowedForSource(emailLower, groupDomainCheckSource)) {
    return null;
  }

  const effectiveGroupIdpConfig = primaryGcpSource
    ? idpSourceToConfig(primaryGcpSource, idpConfig)
    : idpConfig;
  const groupResult = await services.idpDirectorySync.lookupUserGroups(
    effectiveGroupIdpConfig,
    emailLower,
  );
  if (groupResult.groups.length === 0) {
    return null;
  }

  const matchedResolved = services.idpAdapter.resolveMappingForGroups(
    'gcp_cloud_identity',
    groupResult.groups,
    gcpMappings,
    primaryGcpSource?.sourceId ?? null,
  );
  const matched = matchedResolved.primary;
  if (!matched) {
    return null;
  }

  const targetTeam = await services.repo.getTeam(matched.teamId);
  if (!targetTeam || !targetTeam.active || isCohortExpired(targetTeam.expiresAt)) {
    return null;
  }

  const nowIso = new Date().toISOString();
  const idpSubject = `iap:${iapIdentity.subject || emailLower}`;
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
    lastGroups: groupResult.groups,
    lastSeenAt: nowIso,
  });

  await applyInheritedAllowanceForUser(
    services,
    created,
    `iap-group-jit:${matched.idpGroupId}`,
  );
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

function timingSafeSecretMatch(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const hashA = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function extractHeaderBearerToken(req: FastifyRequest): string {
  const raw = req.headers.authorization;
  const header = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

const authenticatedBrokerRelayCache = new WeakMap<FastifyRequest, Promise<boolean>>();

/**
 * Returns true only when `req` declares `X-AGY-Broker-Relay: true|1` AND authenticates as the
 * trusted Gateway relay via `X-AGY-Relay-Secret` or an allowlisted OIDC service account Bearer.
 * Cached per request so rate-limiting, IP extraction, and audit logging share one verification.
 */
export function isAuthenticatedBrokerRelay(
  req: FastifyRequest,
  services: AppServices,
): Promise<boolean> {
  const cached = authenticatedBrokerRelayCache.get(req);
  if (cached) return cached;

  const check = (async (): Promise<boolean> => {
    const rawRelay = req.headers['x-agy-broker-relay'];
    const relayVal = (Array.isArray(rawRelay) ? rawRelay[0] : rawRelay)?.trim().toLowerCase();
    if (relayVal !== 'true' && relayVal !== '1') {
      return false;
    }

    const rawSecretHeader = req.headers['x-agy-relay-secret'];
    const presentedSecret =
      (Array.isArray(rawSecretHeader) ? rawSecretHeader[0] : rawSecretHeader)?.trim() ?? '';
    const expectedSecret = (services.config.brokerRelaySecret ?? '').trim();
    if (expectedSecret && !/^placeholder[-_]/i.test(expectedSecret) && presentedSecret) {
      if (timingSafeSecretMatch(presentedSecret, expectedSecret)) {
        return true;
      }
    }

    const bearer = extractHeaderBearerToken(req);
    if (bearer && !bearer.startsWith('agy_bt_') && !bearer.startsWith('pat_agy_')) {
      try {
        const [idpConfig, idpSources] = await Promise.all([
          services.repo.getIdpConfig(),
          services.repo.listIdpSources(),
        ]);
        const claims = await services.idpAdapter.verifyOidcToken(
          bearer,
          idpConfig,
          undefined,
          idpSources,
        );
        const saUser = resolveVerifiedOidcServiceAccountUser(services, bearer, claims);
        if (saUser && saUser.role === 'org_admin') {
          return true;
        }
      } catch {
        return false;
      }
    }

    return false;
  })();

  authenticatedBrokerRelayCache.set(req, check);
  return check;
}

/**
 * Resolves the trusted caller IP using configured `TRUSTED_PROXY_HOPS`.
 * When the request came through an authenticated Gateway broker relay, steps one hop further
 * from the right (`trustedProxyHops + 1`) to read the caller IP forwarded by the Gateway instead
 * of the Gateway's own egress address appended by Cloud Run.
 */
export async function resolveTrustedClientIp(
  req: FastifyRequest,
  services: AppServices,
  knownIsRelay?: boolean,
): Promise<string> {
  const baseHops = Math.max(1, Math.floor(services.config.trustedProxyHops ?? 1));
  const isRelay = knownIsRelay ?? (await isAuthenticatedBrokerRelay(req, services));
  return extractClientIp(req, isRelay ? baseHops + 1 : baseHops);
}

export interface OidcBearerResolutionResult {
  user?: User;
  errorCode?: string;
  errorMessage?: string;
  statusCode?: number;
}

function decodeVerifiedJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function resolveVerifiedOidcServiceAccountUser(
  services: AppServices,
  bearerToken: string,
  claims: VerifiedOidcClaims,
): User | null {
  if (
    claims.provider !== 'gcp_cloud_identity' ||
    claims.verifiedByJwks !== true ||
    claims.isAllowlistedServiceAccount === false
  ) {
    return null;
  }
  const jwtPayload = decodeVerifiedJwtPayload(bearerToken);
  const emailVerified =
    claims.emailVerified === true ||
    (claims.emailVerified === undefined && jwtPayload?.email_verified === true);
  if (!emailVerified) {
    return null;
  }
  const strictEmail =
    claims.verifiedEmail !== undefined
      ? claims.verifiedEmail
      : typeof jwtPayload?.email === 'string'
        ? jwtPayload.email.trim().toLowerCase()
        : null;
  if (!strictEmail) {
    return null;
  }
  return resolveAllowlistedServiceAccountUser(services, {
    email: strictEmail,
    subject: claims.subject,
    provider: claims.provider,
    displayName: claims.displayName,
    emailVerified: true,
    verifiedByJwks: true,
  });
}

/**
 * Verifies an OIDC Bearer ID token and resolves it to an existing active enterprise user using
 * the same verified-email and `resolveCanonicalUserForSource` rules as the OIDC SSO callback.
 * Does not JIT-provision new users.
 */
export async function resolveVerifiedOidcBearerUser(
  bearerToken: string,
  services: AppServices,
): Promise<OidcBearerResolutionResult> {
  const [idpConfig, idpSources] = await Promise.all([
    services.repo.getIdpConfig(),
    services.repo.listIdpSources(),
  ]);

  let claims;
  try {
    claims = await services.idpAdapter.verifyOidcToken(
      bearerToken,
      idpConfig,
      undefined,
      idpSources,
    );
  } catch (err) {
    return {
      statusCode: 401,
      errorCode: 'INVALID_OIDC_TOKEN',
      errorMessage: err instanceof Error ? err.message : 'Invalid OIDC token',
    };
  }

  const saUser = resolveVerifiedOidcServiceAccountUser(services, bearerToken, claims);
  if (saUser) {
    return { user: saUser };
  }

  let matchedSource: IdpSourceConfig | undefined;
  if (claims.sourceId) {
    matchedSource = idpSources.find((s) => s.sourceId === claims.sourceId);
    if (!matchedSource || !matchedSource.enabled) {
      return {
        statusCode: 401,
        errorCode: 'INVALID_OIDC_TOKEN',
        errorMessage: 'OIDC token identity provider source is disabled or not found',
      };
    }
  } else {
    matchedSource =
      idpSources.find((s) => s.enabled && s.provider === claims.provider && s.isPrimary) ??
      idpSources.find((s) => s.enabled && s.provider === claims.provider);
  }

  const effectiveSource: ResolveCanonicalUserParams['source'] = matchedSource ?? {
    sourceId: 'idp-primary',
    name: 'Primary Identity Provider',
    provider: claims.provider,
    priority: 10,
    isPrimary: claims.provider === idpConfig.activeProvider,
    allowedDomains: [],
    gcpDomain: claims.provider === 'gcp_cloud_identity' ? (idpConfig.gcpDomain ?? '') : '',
  };

  // Match oidcSso.ts verified-email semantics: Entra ID v2 ID tokens omit `email_verified`
  // on verified tenant accounts, so treat omitted as verified for Entra while rejecting `false`.
  const jwtPayload = decodeVerifiedJwtPayload(bearerToken);
  const rawEmailVerified = jwtPayload?.email_verified;
  if (rawEmailVerified === false) {
    return {
      statusCode: 401,
      errorCode: 'EMAIL_UNVERIFIED',
      errorMessage: 'OIDC token email is marked unverified',
    };
  }
  const tokenIssuer = typeof jwtPayload?.iss === 'string' ? jwtPayload.iss : '';
  const isEntraTenantIssuer =
    claims.provider === 'entra_id' ||
    /^https:\/\/login\.microsoftonline\.com\/[^/]+\/v2\.0\/?$/i.test(tokenIssuer);
  const emailVerified =
    rawEmailVerified === true ||
    (claims.verifiedByJwks && claims.provider === 'gcp_cloud_identity') ||
    (isEntraTenantIssuer && rawEmailVerified !== false) ||
    (!claims.verifiedByJwks &&
      services.config.authMode === 'dev_open' &&
      !services.config.oidcEnforce);

  const resolution = await resolveCanonicalUserForSource({
    repo: services.repo,
    source: effectiveSource,
    idpSubject: claims.subject,
    email: claims.email ?? '',
    emailVerified,
    accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
    sources: idpSources,
  });

  if (resolution.outcome === 'conflict') {
    if (resolution.reason === 'privileged_account_link_denied') {
      return {
        statusCode: 403,
        errorCode: 'ACCOUNT_LINK_DENIED',
        errorMessage: 'This sign-in provider cannot match an existing privileged account by email',
      };
    }
    if (resolution.reason === 'email_not_verified') {
      return {
        statusCode: 401,
        errorCode: 'EMAIL_UNVERIFIED',
        errorMessage: 'OIDC token email must be verified to match an existing account',
      };
    }
    if (resolution.reason === 'email_domain_not_allowed') {
      return {
        statusCode: 401,
        errorCode: 'DOMAIN_MISMATCH',
        errorMessage: 'OIDC token email domain is not allowed for this identity source',
      };
    }
    return {
      statusCode: 403,
      errorCode: 'IDENTITY_CONFLICT',
      errorMessage: 'OIDC identity conflicts with an existing account from another identity provider',
    };
  }

  if (
    resolution.outcome === 'found_by_identity' &&
    resolution.identity &&
    resolution.identity.status !== 'active'
  ) {
    return {
      statusCode: 401,
      errorCode: 'USER_NOT_FOUND',
      errorMessage: 'No active enterprise user matched the presented OIDC identity',
    };
  }

  const authUser =
    resolution.outcome === 'found_by_identity' || resolution.outcome === 'linked_by_email'
      ? resolution.user
      : null;

  if (!authUser) {
    return {
      statusCode: 401,
      errorCode: 'USER_NOT_FOUND',
      errorMessage: 'No enterprise user matched the presented OIDC identity',
    };
  }
  if (authUser.status !== 'active') {
    return {
      statusCode: 403,
      errorCode: 'USER_INACTIVE',
      errorMessage: `Access denied: enterprise account is '${authUser.status}'`,
    };
  }
  return { user: authUser };
}

async function extractAuditClientIp(
  req: FastifyRequest,
  services: AppServices,
): Promise<string | null> {
  const raw = (await resolveTrustedClientIp(req, services)).trim();
  if (!raw || raw === 'unknown') return null;
  return raw.slice(0, 64);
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

const GLOBAL_AUDIT_TARGET_TYPES: ReadonlySet<string> = new Set([
  'org',
  'organization',
  'system',
  'ops_settings',
  'tenant_config',
  'onboarding',
  'maintenance',
  'idp',
  'idp_config',
  'idp_source',
  'idp_mapping',
  'partner_federation',
  'model',
  'model_garden',
  'provider_credential',
  'phase1_keys',
  'rate_card',
  'commitment_pool',
  'billing_period',
  'budget_rebalance',
  'finops_digest',
]);

const GLOBAL_AUDIT_TARGET_IDS: ReadonlySet<string> = new Set([
  'org',
  'global',
  'system',
  'default',
]);

export async function inferAuditBuId(
  services: Pick<AppServices, 'repo'>,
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

  const targetType = entry.targetType.trim().toLowerCase();
  const targetId = entry.targetId.trim();
  if (
    GLOBAL_AUDIT_TARGET_TYPES.has(targetType) ||
    GLOBAL_AUDIT_TARGET_IDS.has(targetId.toLowerCase())
  ) {
    return null;
  }

  const fromAfter = extractBuIdFromPayload(entry.after);
  if (fromAfter) return fromAfter;
  const fromBefore = extractBuIdFromPayload(entry.before);
  if (fromBefore) return fromBefore;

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

  if (
    authUser &&
    !isOrgWideRole(authUser.role) &&
    authUser.buId &&
    authUser.buId !== 'system'
  ) {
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
    const clientIp = await extractAuditClientIp(req, services);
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

/**
 * Returns true when `targetUserId` matches the authenticated actor's own `userId` or,
 * for a Personal Access Token (PAT) caller, its underlying `ownerUserId`.
 */
export function isSameActorOrOwner(
  req: FastifyRequest,
  authUser: User | undefined,
  targetUserId: string,
): boolean {
  if (!authUser || !targetUserId) return false;
  if (targetUserId === authUser.userId) return true;
  const ownerId =
    req.authContext?.ownerUserId?.trim() ||
    (authUser as User & { ownerUserId?: string | null }).ownerUserId?.trim() ||
    '';
  return Boolean(ownerId) && targetUserId === ownerId;
}

export interface IapIdentity {
  email: string;
  subject?: string;
}

export const GOOGLE_IAP_JWKS_URL = 'https://www.gstatic.com/iap/verify/public_key-jwk';
export const GOOGLE_IAP_JWT_ISSUER = 'https://cloud.google.com/iap';
const IAP_JWT_CLOCK_TOLERANCE_SECONDS = 30;

let cachedIapJwks: JWTVerifyGetKey | null = null;
let iapJwksOverrideForTests: JWTVerifyGetKey | null = null;
let warnedMissingIapAudience = false;

/** Replaces the cached Google IAP JWKS resolver so unit tests can sign ES256 assertions locally. */
export function setIapJwksForTests(jwks: JWTVerifyGetKey | null): void {
  iapJwksOverrideForTests = jwks;
  warnedMissingIapAudience = false;
}

function stripIapIdentityPrefix(raw: string): string {
  return raw.replace(/^(?:accounts\.google\.com|google):/i, '').trim();
}

export function extractIapIdentity(req: FastifyRequest): IapIdentity | null {
  const rawEmailHeader = req.headers['x-goog-authenticated-user-email'];
  const rawEmail = (Array.isArray(rawEmailHeader) ? rawEmailHeader[0] : rawEmailHeader)?.trim();
  if (!rawEmail) return null;
  const email = stripIapIdentityPrefix(rawEmail).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

  const rawIdHeader = req.headers['x-goog-authenticated-user-id'];
  const rawId = (Array.isArray(rawIdHeader) ? rawIdHeader[0] : rawIdHeader)?.trim();
  const subject = rawId ? stripIapIdentityPrefix(rawId) : undefined;
  return subject ? { email, subject } : { email };
}

export interface VerifyIapJwtAssertionOptions {
  iapJwksOverride?: JWTVerifyGetKey;
  headerIdentity?: IapIdentity | null;
}

export type IapJwtVerificationResult =
  | {
      ok: true;
      identity: IapIdentity;
      verified: boolean;
      audienceChecked: boolean;
    }
  | {
      ok: false;
      reason:
        | 'missing_assertion'
        | 'invalid_assertion'
        | 'missing_email'
        | 'email_mismatch'
        | 'subject_mismatch';
      error: string;
    };

/**
 * Verifies the ES256 `X-Goog-IAP-JWT-Assertion` header against Google's cached IAP JWKS
 * (`https://www.gstatic.com/iap/verify/public_key-jwk`) and issuer `https://cloud.google.com/iap`.
 *
 * - Enforces `aud` strictly whenever `config.iapJwtAudience` is non-empty. When empty in
 *   production, accepts after verifying signature, `iss`, `exp`/`iat`, and identity header match,
 *   emitting a once-per-process warning.
 * - Always verifies when `X-Goog-IAP-JWT-Assertion` is present. When absent, rejects if
 *   `config.requireIapJwtAssertion` is true; otherwise returns the parsed IAP header identity
 *   with `verified: false` (or `missing_assertion` if no IAP header is present).
 */
export async function verifyIapJwtAssertion(
  req: FastifyRequest,
  services: {
    config: Pick<
      AppConfig,
      'nodeEnv' | 'trustIapHeaders' | 'iapJwtAudience' | 'requireIapJwtAssertion'
    >;
  },
  options: VerifyIapJwtAssertionOptions = {},
): Promise<IapJwtVerificationResult> {
  const { config } = services;
  const rawAssertionHeader = req.headers['x-goog-iap-jwt-assertion'];
  const rawAssertion = (
    Array.isArray(rawAssertionHeader) ? rawAssertionHeader[0] : rawAssertionHeader
  )?.trim();
  const rawEmailHeader = req.headers['x-goog-authenticated-user-email'];
  const hasRawEmailHeader = Boolean(
    (Array.isArray(rawEmailHeader) ? rawEmailHeader[0] : rawEmailHeader)?.trim(),
  );
  const headerIdentity =
    options.headerIdentity !== undefined ? options.headerIdentity : extractIapIdentity(req);

  if (!rawAssertion) {
    if (!config.requireIapJwtAssertion && headerIdentity) {
      return {
        ok: true,
        identity: headerIdentity,
        verified: false,
        audienceChecked: false,
      };
    }
    return {
      ok: false,
      reason: 'missing_assertion',
      error: 'Missing X-Goog-IAP-JWT-Assertion header',
    };
  }

  const jwks =
    options.iapJwksOverride ??
    iapJwksOverrideForTests ??
    (cachedIapJwks ??= createRemoteJWKSet(new URL(GOOGLE_IAP_JWKS_URL)));

  const allowedAudiences = (config.iapJwtAudience ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  let payload: Awaited<ReturnType<typeof jwtVerify>>['payload'];
  try {
    const verified = await jwtVerify(rawAssertion, jwks, {
      issuer: GOOGLE_IAP_JWT_ISSUER,
      algorithms: ['ES256'],
      clockTolerance: IAP_JWT_CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ['exp', 'iat', 'sub'],
      ...(allowedAudiences.length > 0 ? { audience: allowedAudiences } : {}),
    });
    payload = verified.payload;
  } catch (err) {
    return {
      ok: false,
      reason: 'invalid_assertion',
      error: `Invalid IAP JWT assertion: ${err instanceof Error ? err.message : 'verification failed'}`,
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + IAP_JWT_CLOCK_TOLERANCE_SECONDS) {
    return {
      ok: false,
      reason: 'invalid_assertion',
      error: 'Invalid IAP JWT assertion: iat claim is missing or in the future',
    };
  }

  const rawClaimEmail = typeof payload.email === 'string' ? payload.email : '';
  const claimEmail = stripIapIdentityPrefix(rawClaimEmail).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(claimEmail)) {
    return {
      ok: false,
      reason: 'missing_email',
      error: 'IAP JWT assertion is missing a valid email claim',
    };
  }

  const rawClaimSub = typeof payload.sub === 'string' ? payload.sub : '';
  const claimSub = stripIapIdentityPrefix(rawClaimSub);
  if (!claimSub) {
    return {
      ok: false,
      reason: 'invalid_assertion',
      error: 'IAP JWT assertion is missing a valid sub claim',
    };
  }

  if (
    (hasRawEmailHeader || headerIdentity !== null) &&
    (!headerIdentity || headerIdentity.email !== claimEmail)
  ) {
    return {
      ok: false,
      reason: 'email_mismatch',
      error: 'IAP JWT assertion email does not match X-Goog-Authenticated-User-Email',
    };
  }

  if (headerIdentity?.subject && headerIdentity.subject !== claimSub) {
    return {
      ok: false,
      reason: 'subject_mismatch',
      error: 'IAP JWT assertion subject does not match X-Goog-Authenticated-User-Id',
    };
  }

  if (
    allowedAudiences.length === 0 &&
    config.nodeEnv === 'production' &&
    !warnedMissingIapAudience
  ) {
    warnedMissingIapAudience = true;
    console.warn(
      '[IAP] IAP_JWT_AUDIENCE is not configured in production; verified X-Goog-IAP-JWT-Assertion signature, issuer, timestamps, and email without audience pinning. Set IAP_JWT_AUDIENCE to enforce strict audience validation.',
    );
  }

  return {
    ok: true,
    identity: { email: claimEmail, subject: claimSub },
    verified: true,
    audienceChecked: allowedAudiences.length > 0,
  };
}

const iapIdentities = new WeakMap<FastifyRequest, IapIdentity>();

export function setIapIdentity(req: FastifyRequest, identity: IapIdentity): void {
  iapIdentities.set(req, identity);
}

export function getIapIdentity(req: FastifyRequest): IapIdentity | undefined {
  return iapIdentities.get(req);
}

export function parseOrReply<TOut, TIn = TOut>(
  schema: ZodType<TOut, TIn>,
  data: unknown,
  reply: FastifyReply,
  /** The reason to show for a problem, or `null` for the general one. */
  explain: (issue: z.core.$ZodIssue) => string | null = () => null,
): TOut | null {
  const result = schema.safeParse(data);
  if (!result.success) {
    reply.code(400).send({
      error: result.error.issues.map(explain).find(Boolean) ?? 'Validation failed',
      code: 'VALIDATION_ERROR',
      details: z.flattenError(result.error),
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

/** What a caller may see of the organization, looked up by the report that asks. */
export interface ReportScopeDirectory {
  teamBuId(teamId: string): string | undefined;
  person(userId: string): { teamId: string; buId: string } | undefined;
  /** The scope to show when a person without a fixed scope names only its type. */
  defaultScopeId(scopeType: ScopeType): string;
}

/** The sentence for each kind of refusal, in the words of the report. */
export interface ReportScopeMessages {
  widerThanTeam: string;
  otherTeam: string;
  personOutsideTeam: string;
  otherUnit: string;
  teamOutsideUnit: string;
  personOutsideUnit: string;
}

const REPORT_SCOPE_MESSAGES: ReportScopeMessages = {
  widerThanTeam: 'Team managers can only view usage analytics for their own team and team members',
  otherTeam: 'Team managers cannot inspect another team usage analytics',
  personOutsideTeam: 'Team managers can only inspect users belonging to their own team',
  otherUnit: 'BU admins can only view usage analytics for their own business unit',
  teamOutsideUnit: 'BU admins can only inspect teams belonging to their own business unit',
  personOutsideUnit: 'BU admins can only inspect users belonging to their own business unit',
};

export type ReportScopeResult =
  | {
      allowed: true;
      scopeType: ScopeType;
      scopeId: string;
      /** The caller asked for more than their own unit or team and was given that instead. */
      narrowed: boolean;
    }
  | { allowed: false; error: string; code: string };

/**
 * Decides which part of the organization a report covers. Every report uses it, so a unit admin
 * never sees another unit and a team manager never sees another team, whatever the address says.
 *
 * A unit admin who asks for the organization gets their own unit. A team manager who asks for more
 * than their team gets their own team (`narrow`), or is refused (`deny`).
 */
export function resolveReportScope(
  query: { scopeType?: ScopeType; scopeId?: string },
  authUser: Pick<User, 'role' | 'userId' | 'teamId' | 'buId'> | undefined,
  directory: ReportScopeDirectory,
  options: { widerThanTeam?: 'deny' | 'narrow'; messages?: Partial<ReportScopeMessages> } = {},
): ReportScopeResult {
  const narrow = options.widerThanTeam === 'narrow';
  const messages = { ...REPORT_SCOPE_MESSAGES, ...options.messages };
  const allow = (scopeType: ScopeType, scopeId: string, narrowed = false): ReportScopeResult => ({
    allowed: true,
    scopeType,
    scopeId,
    narrowed,
  });
  const refuse = (error: string, code: string): ReportScopeResult => ({
    allowed: false,
    error,
    code,
  });

  if (authUser?.role === 'developer') {
    if (
      (query.scopeType && query.scopeType !== 'user') ||
      (query.scopeId && query.scopeId !== authUser.userId)
    ) {
      return refuse(
        'Developers can only view their own token usage analytics',
        'FORBIDDEN_USER_SCOPE',
      );
    }
    return allow('user', authUser.userId);
  }

  if (authUser?.role === 'team_manager') {
    if (narrow && (!query.scopeType || query.scopeType === 'org' || query.scopeType === 'bu')) {
      return allow('team', authUser.teamId, true);
    }
    const scopeType = query.scopeType ?? 'team';
    const scopeId =
      query.scopeId ?? (scopeType === 'team' ? authUser.teamId : directory.defaultScopeId(scopeType));
    if (scopeType === 'org' || scopeType === 'bu') {
      return refuse(messages.widerThanTeam, 'FORBIDDEN_TEAM_SCOPE');
    }
    if (scopeType === 'team' && scopeId !== authUser.teamId) {
      return refuse(messages.otherTeam, 'FORBIDDEN_TEAM_SCOPE');
    }
    if (scopeType === 'user' && directory.person(scopeId)?.teamId !== authUser.teamId) {
      return refuse(messages.personOutsideTeam, 'FORBIDDEN_TEAM_SCOPE');
    }
    return allow(scopeType, scopeId);
  }

  if (authUser?.role === 'bu_admin') {
    if (query.scopeType === 'org' || (narrow && !query.scopeType)) {
      return allow('bu', authUser.buId, true);
    }
    const scopeType = query.scopeType ?? 'bu';
    const scopeId =
      query.scopeId ?? (scopeType === 'bu' ? authUser.buId : directory.defaultScopeId(scopeType));
    if (scopeType === 'bu' && scopeId !== authUser.buId) {
      return refuse(messages.otherUnit, 'FORBIDDEN_BU_SCOPE');
    }
    if (scopeType === 'team' && directory.teamBuId(scopeId) !== authUser.buId) {
      return refuse(messages.teamOutsideUnit, 'FORBIDDEN_BU_SCOPE');
    }
    if (scopeType === 'user' && directory.person(scopeId)?.buId !== authUser.buId) {
      return refuse(messages.personOutsideUnit, 'FORBIDDEN_BU_SCOPE');
    }
    return allow(scopeType, scopeId);
  }

  const scopeType = query.scopeType ?? 'org';
  return allow(scopeType, query.scopeId ?? directory.defaultScopeId(scopeType));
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
  const hasDailyLimit =
    params.policy.dailyUsdLimit !== null &&
    params.policy.dailyUsdLimit !== undefined &&
    Number.isFinite(params.policy.dailyUsdLimit) &&
    params.policy.dailyUsdLimit >= 0;
  const dailyActiveTopupUsd = hasDailyLimit
    ? computeDailyActiveTopup(params.policy, params.now.getTime()).sumUsd
    : 0;
  const dailyLimitUsd = hasDailyLimit
    ? Number((params.policy.dailyUsdLimit! + dailyActiveTopupUsd).toFixed(6))
    : null;
  const utilizationPct = computeUtilizationPct(
    monthlySpendUsd,
    effectiveLimitUsd,
    monthlyUncapped,
  );
  const dailyUtilizationPct =
    dailyLimitUsd !== null
      ? computeUtilizationPct(dailySpendUsd, dailyLimitUsd, false)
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

export function redactSpendMetrics(metrics: ScopeBudgetMetrics): ScopeBudgetMetrics {
  return {
    ...metrics,
    policy: {
      ...metrics.policy,
      monthlyUsdLimit: 0,
      dailyUsdLimit: null,
      tempTopupUsd: 0,
      tempTopupExpiresAt: null,
      activeTopupGrants: [],
    },
    monthlySpendUsd: 0,
    monthlySpendMicroUsd: 0,
    inflightUsd: 0,
    baseLimitUsd: 0,
    activeTopupUsd: 0,
    effectiveLimitUsd: 0,
    topupExpiresAt: null,
    dailySpendUsd: 0,
    dailyLimitUsd: null,
    utilizationPct: 0,
    dailyUtilizationPct: null,
    requestCount: 0,
    downgradedCount: 0,
    blockedCount: 0,
  };
}

export async function buildHierarchyTree(
  services: AppServices,
  options: {
    includeUsers?: boolean;
    authUser?: User;
    preloaded?: {
      opsSettings?: OpsSettings;
      policies?: BudgetPolicy[];
      sqlRollup?: ScopeSpendRollup;
      bqRollup?: ScopeSpendRollup;
      now?: Date;
    };
  } = {},
): Promise<HierarchyTreeResponse> {
  const includeUsers = options.includeUsers !== false;
  const authUser = options.authUser;
  const preloaded = options.preloaded;
  const now = preloaded?.now ?? new Date();
  const opsSettings = preloaded?.opsSettings ?? (await services.repo.getOpsSettings());
  const timeZone = normalizeTimeZone(opsSettings.defaultResetTimezone);
  const billingCycleStartDay = normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay);
  const billingMonth = getMonthKey(now, timeZone, billingCycleStartDay);
  const { monthStartIso, dayStartIso } = getPeriodKeys(now, timeZone, billingCycleStartDay);

  const userScopeFilter =
    authUser?.role === 'developer'
      ? { userId: authUser.userId }
      : authUser?.role === 'team_manager'
        ? { teamId: authUser.teamId }
        : authUser?.role === 'bu_admin'
          ? { buId: authUser.buId }
          : undefined;

  const [orgs, allBus, allTeams, usersOrCounts, policies, rollup, bqRollup, keyCountByUser] =
    await Promise.all([
      services.repo.listOrganizations(),
      services.repo.listBusinessUnits(),
      services.repo.listTeams(),
      includeUsers
        ? services.repo.listUsers(
            authUser?.role === 'team_manager'
              ? { teamId: authUser.teamId }
              : authUser?.role === 'bu_admin'
                ? { buId: authUser.buId }
                : undefined,
          )
        : services.repo.countUsersByTeamAndStatus(userScopeFilter),
      preloaded?.policies
        ? Promise.resolve(preloaded.policies)
        : services.repo.listBudgetPolicies(),
      preloaded?.sqlRollup
        ? Promise.resolve(preloaded.sqlRollup)
        : services.repo.getScopeSpendSummary({ monthStartIso, dayStartIso }),
      preloaded?.bqRollup
        ? Promise.resolve(preloaded.bqRollup)
        : services.bqTelemetry.isFinOpsEnabled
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
      includeUsers
        ? services.repo.countActiveKeysByUser()
        : Promise.resolve(new Map<string, number>()),
    ]);

  // Scope isolation for bu_admin, team_manager, and developer callers
  const bus =
    authUser?.role === 'bu_admin' ||
    authUser?.role === 'team_manager' ||
    authUser?.role === 'developer'
      ? allBus.filter((b) => b.buId === authUser.buId)
      : allBus;
  const teams =
    authUser?.role === 'team_manager' || authUser?.role === 'developer'
      ? allTeams.filter((t) => t.teamId === authUser.teamId)
      : authUser?.role === 'bu_admin'
        ? allTeams.filter((t) => t.buId === authUser.buId)
        : allTeams;
  const allUsers = includeUsers ? (usersOrCounts as User[]) : [];
  const users = includeUsers
    ? authUser?.role === 'developer'
      ? allUsers.filter((u) => u.userId === authUser.userId)
      : authUser?.role === 'team_manager'
        ? allUsers.filter((u) => u.teamId === authUser.teamId)
        : authUser?.role === 'bu_admin'
          ? allUsers.filter((u) => u.buId === authUser.buId)
          : allUsers
    : [];

  const hideOrgSpend =
    authUser?.role === 'bu_admin' ||
    authUser?.role === 'team_manager' ||
    authUser?.role === 'developer';
  const hideBuSpend =
    authUser?.role === 'team_manager' || authUser?.role === 'developer';
  const hideTeamSpend = authUser?.role === 'developer';

  // Merge live Memorystore Redis spend & inflight counters written by LiteLLM callbacks.py.
  // When includeUsers=false (1,000+ user overview/structure views), skip per-user Redis MGET fan-out.
  const [redisSnap, membershipsByUser] = await Promise.all([
    services.budgetEngine.getLiveRedisSpendSnapshot(
      {
        orgIds: orgs.map((o) => o.orgId),
        buIds: bus.map((b) => b.buId),
        teamIds: teams.map((t) => t.teamId),
        userIds: includeUsers ? users.map((u) => u.userId) : [],
      },
      now,
    ),
    includeUsers && users.length > 0
      ? services.repo.listMembershipsForUsers(users.map((u) => u.userId))
      : Promise.resolve(new Map<string, UserTeamMembership[]>()),
  ]);

  const policyMap = new Map<string, BudgetPolicy>();
  for (const p of policies) {
    policyMap.set(`${p.scopeType}:${p.scopeId}`, p);
  }
  const getPolicy = (scopeType: ScopeType, scopeId: string): BudgetPolicy =>
    policyMap.get(`${scopeType}:${scopeId}`) ?? makeFallbackPolicy(scopeType, scopeId);

  const totals: HierarchyTreeTotals = {
    totalUsers: 0,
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

  if (includeUsers) {
    totals.totalUsers = users.length;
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
          redisSnap.monthlyByUser.get(u.userId) ?? 0,
        ),
        dailyMicroUsd: Math.max(
          rollup.dailyByUser.get(u.userId) ?? 0,
          bqRollup.dailyByUser.get(u.userId) ?? 0,
          redisSnap.dailyByUser.get(u.userId) ?? 0,
        ),
        inflightMicroUsd: Math.max(
          services.budgetEngine.getLocalInflightMicroUsd(
            'user_monthly',
            u.userId,
            now,
            billingCycleStartDay,
          ),
          redisSnap.inflightMonthlyByUser.get(u.userId) ?? 0,
        ),
        now,
      });

      if (metrics.status === 'healthy') totals.healthyCount += 1;
      else if (metrics.status === 'alert') totals.alertCount += 1;
      else if (metrics.status === 'downgraded') totals.downgradedCount += 1;
      else totals.blockedCount += 1;

      const { status: userStatus, ...userRest } = u;
      const userMemberships = membershipsByUser.get(u.userId) ?? [];
      const secondaryTeamIds = userMemberships
        .filter((m) => m.membershipType === 'secondary' && m.teamId !== u.teamId)
        .map((m) => m.teamId);
      const node: UserNode = {
        ...userRest,
        ...metrics,
        userStatus,
        activeKeyCount: keyCountByUser.get(u.userId) ?? 0,
        memberships: userMemberships,
        secondaryTeamIds,
      };
      const arr = userNodesByTeam.get(u.teamId) ?? [];
      arr.push(node);
      userNodesByTeam.set(u.teamId, arr);
    }
  } else {
    // O(teams) SQL COUNT(*) GROUP BY team_id, status — avoids hydrating 10,000+ user rows.
    const countRows = usersOrCounts as Array<{ teamId: string; status: UserStatus; count: number }>;
    for (const row of countRows) {
      totals.totalUsers += row.count;
      if (row.status === 'active') totals.activeUsers += row.count;
      else if (row.status === 'suspended') totals.suspendedUsers += row.count;
      else totals.offboardedUsers += row.count;
      userCountByTeam.set(row.teamId, (userCountByTeam.get(row.teamId) ?? 0) + row.count);
    }

    // Only users with recorded spend or a strict $0 cap can have a non-'healthy' budget status.
    const candidateUserIds = new Set<string>();
    for (const uid of rollup.monthlyByUser.keys()) candidateUserIds.add(uid);
    for (const uid of bqRollup.monthlyByUser.keys()) candidateUserIds.add(uid);
    for (const uid of rollup.dailyByUser.keys()) candidateUserIds.add(uid);
    for (const uid of bqRollup.dailyByUser.keys()) candidateUserIds.add(uid);
    for (const p of policies) {
      if (
        p.scopeType === 'user' &&
        ((!p.monthlyUncapped && p.monthlyUsdLimit === 0) || p.dailyUsdLimit === 0)
      ) {
        candidateUserIds.add(p.scopeId);
      }
    }

    if (candidateUserIds.size > 0) {
      const candidateUsers = await services.repo.listUsersByIdsOrEmails({
        userIds: Array.from(candidateUserIds),
      });
      const visibleTeamIds = new Set(teams.map((t) => t.teamId));
      for (const u of candidateUsers) {
        if (authUser?.role === 'developer' && u.userId !== authUser.userId) continue;
        if (authUser?.role === 'team_manager' && u.teamId !== authUser.teamId) continue;
        if (authUser?.role === 'bu_admin' && u.buId !== authUser.buId) continue;
        if (visibleTeamIds.size > 0 && !visibleTeamIds.has(u.teamId)) continue;

        const metrics = buildMetrics({
          policy: getPolicy('user', u.userId),
          agg: mergeScopeAggregate(
            rollup.monthlyByUser.get(u.userId),
            bqRollup.monthlyByUser.get(u.userId),
            0,
          ),
          dailyMicroUsd: Math.max(
            rollup.dailyByUser.get(u.userId) ?? 0,
            bqRollup.dailyByUser.get(u.userId) ?? 0,
          ),
          inflightMicroUsd: 0,
          now,
        });
        if (metrics.status === 'alert') totals.alertCount += 1;
        else if (metrics.status === 'downgraded') totals.downgradedCount += 1;
        else if (metrics.status === 'blocked') totals.blockedCount += 1;
      }
    }
    totals.healthyCount = Math.max(
      0,
      totals.totalUsers - totals.alertCount - totals.downgradedCount - totals.blockedCount,
    );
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
        services.budgetEngine.getLocalInflightMicroUsd(
          'team_monthly',
          t.teamId,
          now,
          billingCycleStartDay,
        ),
        redisSnap.inflightMonthlyByTeam.get(t.teamId) ?? 0,
      ),
      now,
    });
    const node: TeamNode = {
      ...t,
      ...(hideTeamSpend ? redactSpendMetrics(metrics) : metrics),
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
        services.budgetEngine.getLocalInflightMicroUsd(
          'bu_monthly',
          b.buId,
          now,
          billingCycleStartDay,
        ),
        redisSnap.inflightMonthlyByBu.get(b.buId) ?? 0,
      ),
      now,
    });
    const node: BusinessUnitNode = {
      ...b,
      ...(hideBuSpend ? redactSpendMetrics(metrics) : metrics),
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
        services.budgetEngine.getLocalInflightMicroUsd(
          'org_monthly',
          o.orgId,
          now,
          billingCycleStartDay,
        ),
        redisSnap.inflightMonthlyByOrg.get(o.orgId) ?? 0,
      ),
      now,
    });
    return {
      ...o,
      ...(hideOrgSpend ? redactSpendMetrics(metrics) : metrics),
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
