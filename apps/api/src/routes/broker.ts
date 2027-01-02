import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SignJWT,
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import { z } from 'zod';
import {
  BrokerBootstrapCompleteInputSchema,
  BrokerDeviceApproveInputSchema,
  BrokerDeviceCompleteInputSchema,
  BrokerDeviceStartInputSchema,
  BrokerRevokeInputSchema,
  BrokerTokenRefreshInputSchema,
  BrokerTopUpRequestSchema,
  DevicesQuerySchema,
  PROJECT_TEAM_ID_HEADER,
  isModelVisibleToUser,
  isSafeHttpsIssuerUrl,
  resolveModelAlias,
  resolveModelEffortLevels,
  type BrokerAllowedModelEntry,
  type BrokerClaudeCodeSettings,
  type BrokerCodexSettings,
  type BrokerCopilotSettings,
  type BrokerLatestTopUpRequest,
  type BrokerModelPricingEntry,
  type EnforcementScope,
  type IdpConfig,
  type IdpSourceConfig,
  type ModelCatalogEntry,
  type ModelRouteSyncStatus,
  type OpsSettings,
  type PaginatedDevicesResponse,
  type PortalTelemetryHealth,
  type SelfBootstrapResponse,
  type ServiceAccount,
  type Team,
  type User,
} from '@agy/shared';
import type { EnrolledDeviceRecord } from '../db/repository.js';
import {
  isExternalIdpProvider,
  isPlaceholderControlPlaneHost,
  isPlaceholderGatewayHost,
  resolveEffectiveExtensionPublisherId,
  type AppConfig,
} from '../config.js';
import { EMPTY_PORTAL_TELEMETRY_HEALTH } from '../services/bigqueryTelemetry.js';
import {
  BROKER_TOKEN_AUDIENCE,
  BROKER_TOKEN_ISSUER,
  BROKER_TOKEN_PREFIX,
  BrokerCryptoError,
  DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS,
  generateOpaqueToken,
  generateUserCode,
  type BrokerAccessTokenClaims,
  type VerifiedDpopProof,
} from '../services/brokerCrypto.js';
import {
  getMonthStartIsoInTz,
  normalizeBillingCycleStartDay,
  normalizeTimeZone,
} from '../services/budgetEngine.js';
import {
  MAX_UNSYNCED_DEVICE_AGE_DAYS,
  providerSupportsAutoOffboarding,
} from '../services/idpAutoSyncScheduler.js';
import { readCallerBearer } from '../services/googleOidc.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  buildBrokerPersonalUsage,
  getUtcDayStartDaysAgoIso,
  readRequestedProjectTeamId,
} from '../services/personalUsageService.js';
import {
  getAppRateLimiter,
  sendRateLimitedReply,
} from '../services/rateLimiter.js';
import {
  SsrfGuardError,
  assertSafePublicHttpsUrlWithDns,
  safeFetchPublicHttps,
} from '../services/ssrfGuard.js';
import {
  buildEnrollmentDeepLinks,
  getAuthenticatedUser,
  getIapIdentity,
  isAuthenticatedBrokerRelay,
  isCohortExpired,
  parseOrReply,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  resolvePublicEndpoints,
  resolveTrustedClientIp,
  resolveVerifiedOidcBearerUser,
  setAuthenticatedUser,
  type AppServices,
} from './context.js';
import { isValidWifSubjectPattern } from './serviceAccounts.js';
import {
  computeAutoApproveExpiresAt,
  computeAutoApproveTotalUsd,
  dispatchTopUpWebhookNotification,
  formatJoinedTopUpResponse,
  isUserMemberOfTeam,
  resolveNearestTopUpApproverStage,
  withAutoApproveTargetLock,
} from './topups.js';

const DEVICE_ENROLLMENT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_APPROVAL_USER_CODE_ATTEMPTS = 5;
const SELF_BOOTSTRAP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const WIF_OIDC_FETCH_TIMEOUT_MS = 8_000;
const WIF_JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const REFRESH_PREV_GRACE_WINDOW_MS = 60_000; // 60s grace TTL for rotated previous refresh token
const WIF_ALLOWED_JWT_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
];
const NATIVE_FETCH: typeof fetch | undefined =
  typeof globalThis.fetch === 'function' ? globalThis.fetch : undefined;

const BrokerWorkloadExchangeInputSchema = z.object({
  saId: z.string().trim().min(1).max(128),
  oidcToken: z.string().trim().min(10).max(16_384).optional(),
});

export type WorkloadOidcVerifier = (params: {
  oidcToken: string;
  expectedIssuer: string;
  expectedAudience?: string;
  sa: ServiceAccount;
  fetchImpl: FetchImpl;
}) => Promise<JWTPayload>;

let workloadOidcVerifierOverride: WorkloadOidcVerifier | null = null;
const wifJwksCache = new Map<string, { jwks: ReturnType<typeof createLocalJWKSet>; issuer: string; expiresAtMs: number }>();

/**
 * Safe test override hook allowing unit tests to inject deterministic upstream OIDC
 * verification for `POST /api/v1/broker/workload-exchange` without weakening production verification.
 */
export function setWorkloadOidcVerifierForTests(verifier: WorkloadOidcVerifier | null): void {
  workloadOidcVerifierOverride = verifier;
}

export function clearWorkloadJwksCacheForTests(): void {
  wifJwksCache.clear();
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  valid: boolean;
}

function parseSemver(raw: string): ParsedSemver {
  let s = raw.trim();
  if (!s) return { major: 0, minor: 0, patch: 0, prerelease: [], valid: false };
  if (s.startsWith('v') || s.startsWith('V')) s = s.slice(1);
  const plusIdx = s.indexOf('+');
  if (plusIdx >= 0) s = s.slice(0, plusIdx);
  let prerelease: string[] = [];
  const dashIdx = s.indexOf('-');
  if (dashIdx >= 0) {
    const preStr = s.slice(dashIdx + 1).trim();
    s = s.slice(0, dashIdx);
    if (preStr) prerelease = preStr.split('.');
  }
  const parts = s.split('.');
  if (parts.length === 0 || parts.length > 3) {
    return { major: 0, minor: 0, patch: 0, prerelease: [], valid: false };
  }
  const nums = [0, 0, 0];
  for (let i = 0; i < parts.length; i += 1) {
    if (!/^\d+$/.test(parts[i])) {
      return { major: 0, minor: 0, patch: 0, prerelease: [], valid: false };
    }
    nums[i] = Number.parseInt(parts[i], 10);
  }
  return { major: nums[0], minor: nums[1], patch: nums[2], prerelease, valid: true };
}

/**
 * SemVer 2.0.0 comparator matching `client/agy-connect/update.go`.
 * Returns -1 when a < b, 0 when a == b, and +1 when a > b.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa.valid || !pb.valid) {
    const na = a.trim().replace(/^[vV]/, '');
    const nb = b.trim().replace(/^[vV]/, '');
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const maxLen = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < maxLen; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const diff = Number.parseInt(ia, 10) - Number.parseInt(ib, 10);
      if (diff !== 0) return diff < 0 ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Safe glob/exact matcher for `wifSubjectPattern` (supports `*` and `?` wildcards
 * without catastrophic regex backtracking).
 */
export function matchesWifSubjectPattern(subject: string, pattern: string): boolean {
  const sub = subject.trim();
  const pat = pattern.trim();
  if (!sub || !pat) return false;
  if (!pat.includes('*') && !pat.includes('?')) {
    return sub === pat;
  }
  if (!isValidWifSubjectPattern(pat)) {
    return false;
  }
  // Collapse consecutive wildcards to avoid backtracking
  const normalizedPat = pat.replace(/\*+/g, '*');
  const escaped = normalizedPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`).test(sub);
}

function normalizeIssuerUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

function resolveControlPlaneOriginForWif(
  opsSettings: Pick<OpsSettings, 'controlPlaneHost'>,
  configuredHost: string,
): string {
  const raw = (opsSettings.controlPlaneHost || configuredHost || '').trim();
  if (raw) {
    try {
      return new URL(raw).origin;
    } catch {
      return raw.replace(/\/+$/, '');
    }
  }
  return 'https://ai-portal.example.com';
}

function claimAudMatchesExpected(aud: JWTPayload['aud'], expectedAudience: string): boolean {
  if (typeof aud === 'string') {
    return aud.trim() === expectedAudience;
  }
  if (Array.isArray(aud)) {
    return aud.some((entry) => typeof entry === 'string' && entry.trim() === expectedAudience);
  }
  return false;
}

async function verifyWorkloadUpstreamOidcJwt(params: {
  oidcToken: string;
  sa: ServiceAccount;
  expectedAudience: string;
  fetchImpl: FetchImpl;
  skipDnsLookup?: boolean;
}): Promise<JWTPayload> {
  const expectedIssuer = normalizeIssuerUrl(params.sa.wifIssuer);
  if (workloadOidcVerifierOverride) {
    const payload = await workloadOidcVerifierOverride({
      oidcToken: params.oidcToken,
      expectedIssuer,
      expectedAudience: params.expectedAudience,
      sa: params.sa,
      fetchImpl: params.fetchImpl,
    });
    if (params.sa.wifAudience?.trim() && !claimAudMatchesExpected(payload.aud, params.expectedAudience)) {
      throw new BrokerCryptoError(
        `OIDC token audience does not match expected WIF audience '${params.expectedAudience}'`,
        'WIF_AUDIENCE_MISMATCH',
        401,
      );
    }
    return payload;
  }

  const issuerCheck = await assertSafePublicHttpsUrlWithDns(expectedIssuer, {
    skipDnsLookup: params.skipDnsLookup,
    label: 'WIF issuer URL',
  });
  if (!issuerCheck.ok) {
    throw new BrokerCryptoError(
      issuerCheck.error,
      'INVALID_WIF_ISSUER',
      400,
    );
  }

  const customFetchImpl =
    params.fetchImpl && params.fetchImpl !== NATIVE_FETCH ? params.fetchImpl : undefined;
  const nowMs = Date.now();
  let cached = wifJwksCache.get(expectedIssuer);
  if (!cached || cached.expiresAtMs <= nowMs) {
    const discoveryUrl = `${expectedIssuer}/.well-known/openid-configuration`;
    let discRes: Response;
    try {
      discRes = await safeFetchPublicHttps(
        discoveryUrl,
        { method: 'GET' },
        {
          fetchImpl: customFetchImpl,
          skipDnsLookup: params.skipDnsLookup,
          timeoutMs: WIF_OIDC_FETCH_TIMEOUT_MS,
          maxBytes: 1024 * 1024,
          redirect: 'error',
          label: 'WIF OIDC discovery URL',
        },
      );
    } catch (err) {
      if (err instanceof SsrfGuardError) {
        throw new BrokerCryptoError(err.message, 'WIF_DISCOVERY_INVALID', 401);
      }
      throw err;
    }
    if (!discRes.ok) {
      throw new BrokerCryptoError(
        `WIF OIDC discovery failed with HTTP ${discRes.status}`,
        'WIF_DISCOVERY_FAILED',
        401,
      );
    }
    const discDoc = (await discRes.json()) as { issuer?: string; jwks_uri?: string };
    const discIssuer = typeof discDoc.issuer === 'string' ? normalizeIssuerUrl(discDoc.issuer) : '';
    if (!discIssuer || discIssuer !== expectedIssuer) {
      throw new BrokerCryptoError(
        'WIF OIDC discovery document issuer does not match configured wifIssuer',
        'WIF_DISCOVERY_INVALID',
        401,
      );
    }
    const jwksUri = discDoc.jwks_uri?.trim() ?? '';
    const jwksCheck = await assertSafePublicHttpsUrlWithDns(jwksUri, {
      skipDnsLookup: params.skipDnsLookup,
      label: 'WIF JWKS URL',
    });
    if (!jwksUri || !jwksCheck.ok) {
      throw new BrokerCryptoError(
        jwksCheck.ok
          ? 'WIF OIDC discovery document missing a safe public https:// jwks_uri'
          : jwksCheck.error,
        'WIF_DISCOVERY_INVALID',
        401,
      );
    }
    let jwksRes: Response;
    try {
      jwksRes = await safeFetchPublicHttps(
        jwksUri,
        { method: 'GET' },
        {
          fetchImpl: customFetchImpl,
          skipDnsLookup: params.skipDnsLookup,
          timeoutMs: WIF_OIDC_FETCH_TIMEOUT_MS,
          maxBytes: 1024 * 1024,
          redirect: 'error',
          label: 'WIF JWKS URL',
        },
      );
    } catch (err) {
      if (err instanceof SsrfGuardError) {
        throw new BrokerCryptoError(err.message, 'WIF_DISCOVERY_INVALID', 401);
      }
      throw err;
    }
    if (!jwksRes.ok) {
      throw new BrokerCryptoError(
        `WIF OIDC JWKS fetch failed with HTTP ${jwksRes.status}`,
        'WIF_JWKS_FAILED',
        401,
      );
    }
    const jwksDoc = (await jwksRes.json()) as JSONWebKeySet;
    const jwks = createLocalJWKSet(jwksDoc);
    cached = {
      jwks,
      issuer: discIssuer,
      expiresAtMs: nowMs + WIF_JWKS_CACHE_TTL_MS,
    };
    wifJwksCache.set(expectedIssuer, cached);
  }

  const { payload } = await jwtVerify(params.oidcToken, cached.jwks, {
    algorithms: WIF_ALLOWED_JWT_ALGORITHMS,
    issuer: [expectedIssuer, `${expectedIssuer}/`, cached.issuer],
    audience: params.expectedAudience,
  });
  return payload;
}

async function signWorkloadBrokerToken(params: {
  services: AppServices;
  sa: ServiceAccount;
  ttlSeconds: number;
  wifIssuer: string;
  wifSubject: string;
  cohortExpiresAt?: string | null;
}): Promise<string> {
  const { services, sa, ttlSeconds, wifIssuer, wifSubject, cohortExpiresAt } = params;
  const broker = services.brokerCrypto as unknown as {
    signWorkloadAccessToken?: (input: {
      sa: ServiceAccount;
      ttlSeconds: number;
      wifIssuer: string;
      wifSubject: string;
      cohortExpiresAt?: string | null;
    }) => Promise<string>;
    activeKey?: { kid: string; privateKey: crypto.KeyObject };
  };

  if (typeof broker.signWorkloadAccessToken === 'function') {
    return broker.signWorkloadAccessToken({
      sa,
      ttlSeconds,
      wifIssuer,
      wifSubject,
      cohortExpiresAt,
    });
  }

  const activeKey = broker.activeKey;
  if (!activeKey?.privateKey || !activeKey.kid) {
    throw new BrokerCryptoError(
      'Broker ES256 signing key is unavailable for workload token minting',
      'BROKER_SIGNING_KEY_UNAVAILABLE',
      500,
    );
  }

  let iat = Math.floor(Date.now() / 1000);
  if (sa.revokedBefore) {
    const revokedBeforeMs = Date.parse(sa.revokedBefore);
    if (Number.isFinite(revokedBeforeMs)) {
      iat = Math.max(iat, Math.floor(revokedBeforeMs / 1000));
    }
  }
  const exp = iat + ttlSeconds;
  const jti = crypto.randomUUID();
  const cohortExpSec =
    cohortExpiresAt && Number.isFinite(Date.parse(cohortExpiresAt))
      ? Math.floor(Date.parse(cohortExpiresAt) / 1000)
      : undefined;

  const claims: JWTPayload = {
    typ: 'agy_workload_bt',
    sa_id: sa.saId,
    sa_name: sa.name,
    email: `sa-${sa.saId}@workload.internal`,
    org_id: sa.orgId,
    bu_id: sa.buId,
    team_id: sa.teamId,
    allowed_cidrs: sa.allowedCidrs,
    ...(sa.allowedModelIds ? { allowed_models: sa.allowedModelIds } : {}),
    ...(cohortExpSec !== undefined ? { cohort_exp: cohortExpSec } : {}),
    wif_iss: wifIssuer,
    wif_sub: wifSubject,
  };

  const compactJwt = await new SignJWT(claims)
    .setProtectedHeader({
      alg: 'ES256',
      typ: 'agy_workload_bt',
      kid: activeKey.kid,
    })
    .setIssuer(BROKER_TOKEN_ISSUER)
    .setAudience(BROKER_TOKEN_AUDIENCE)
    .setSubject(`sa:${sa.saId}`)
    .setJti(jti)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .sign(activeKey.privateKey);

  return `${BROKER_TOKEN_PREFIX}${compactJwt}`;
}

function formatIpPrefix(rawIp: string): string | null {
  const trimmed = rawIp.trim();
  if (!trimmed || trimmed === 'unknown') return null;
  const ip = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) {
    return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  }
  if (ip.includes(':')) {
    const groups = ip.split(':').filter((g) => g.length > 0).slice(0, 3);
    if (groups.length > 0) {
      return `${groups.join(':')}::/48`;
    }
  }
  return ip.slice(0, 48);
}

async function deriveRequestIpPrefix(
  req: FastifyRequest,
  services: AppServices,
  knownClientIp?: string,
): Promise<string | null> {
  const rawIp = knownClientIp ?? (await resolveTrustedClientIp(req, services));
  return formatIpPrefix(rawIp);
}

/**
 * GW-07: Computes the user's effective allowed model catalog via strict intersection
 * across Org ∩ BU ∩ Team ∩ User policies (identical to Developer Portal `/portal/me`).
 */
async function computeEffectiveAllowedModelsForUser(
  services: AppServices,
  user: Pick<User, 'orgId' | 'buId' | 'teamId' | 'userId'>,
): Promise<BrokerAllowedModelEntry[]> {
  const [orgPolicy, buPolicy, teamPolicy, userPolicy, memberships, models, servedSet] =
    await Promise.all([
      services.repo.getBudgetPolicy('org', user.orgId),
      services.repo.getBudgetPolicy('bu', user.buId),
      services.repo.getBudgetPolicy('team', user.teamId),
      services.repo.getBudgetPolicy('user', user.userId),
      services.repo.listUserMemberships(user.userId),
      services.repo.listModels(),
      services.litellmClient.isRemote
        ? services.litellmClient.listServedModels().catch(() => null)
        : Promise.resolve(null),
    ]);

  const userTeamIds = Array.from(
    new Set(
      [user.teamId, ...memberships.map((m) => m.teamId)]
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );

  const allowLists = [
    orgPolicy?.allowedModelIds,
    buPolicy?.allowedModelIds,
    teamPolicy?.allowedModelIds,
    userPolicy?.allowedModelIds,
  ];
  let effectiveAllowedSet: Set<string> | null = null;
  for (const rawList of allowLists) {
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const norm = new Set(
      rawList.map((id) => resolveModelAlias(id.trim())).filter((id) => id.length > 0),
    );
    if (norm.size === 0) continue;
    if (effectiveAllowedSet === null) {
      effectiveAllowedSet = norm;
    } else {
      const next = new Set<string>();
      for (const id of effectiveAllowedSet) {
        if (norm.has(id)) next.add(id);
      }
      effectiveAllowedSet = next;
    }
  }

  return models
    .filter((m) => {
      const lifecycle = m.lifecycleStatus ?? 'active';
      let routeSyncStatus: ModelRouteSyncStatus;
      if (servedSet !== null) {
        const isServed =
          servedSet.has(m.modelId) || servedSet.has(resolveModelAlias(m.modelId));
        routeSyncStatus =
          lifecycle === 'draft' && !isServed
            ? 'draft_not_routed'
            : isServed
              ? m.litellmModelId
                ? 'synced'
                : 'config_yaml'
              : 'drift_missing_in_gateway';
      } else {
        routeSyncStatus = lifecycle === 'draft' ? 'draft_not_routed' : 'offline';
      }
      return isModelVisibleToUser(
        { ...m, routeSyncStatus },
        {
          teamId: user.teamId,
          teamIds: userTeamIds,
          allowedModelIds: effectiveAllowedSet,
        },
      );
    })
    .map((m) => ({
      modelId: m.modelId,
      displayName: m.displayName,
      provider: m.provider,
      tier: m.tier,
      supportsThinking: m.tier !== 'flash_lite',
      ...(m.provider === 'anthropic' ? { supportsThoughtCirculation: true } : {}),
      effortLevels: resolveModelEffortLevels(m),
    }));
}

function extractDpopHeader(req: FastifyRequest): string {
  const raw = req.headers.dpop;
  return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
}

function extractBearerToken(req: FastifyRequest): string {
  const raw = req.headers.authorization;
  const header = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

function collectCandidateOrigins(
  rawHosts: readonly (string | null | undefined)[],
  isPlaceholder: (raw: string | null | undefined) => boolean,
): string[] {
  const nonPlaceholder = new Set<string>();
  const fallback = new Set<string>();
  for (const raw of rawHosts) {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) continue;
    try {
      const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
      const parsed = new URL(withScheme);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      if (isPlaceholder(trimmed)) {
        fallback.add(parsed.origin);
      } else {
        nonPlaceholder.add(parsed.origin);
      }
    } catch {
      // Ignore malformed host
    }
  }
  return Array.from(nonPlaceholder.size > 0 ? nonPlaceholder : fallback);
}

function resolveAllowedDpopOrigins(
  opsSettings: Pick<OpsSettings, 'controlPlaneHost' | 'gatewayPublicHost'>,
  config: Pick<AppConfig, 'controlPlaneHost' | 'gatewayPublicHost'>,
): { allowedOrigins: string[]; allowedRelayOrigins: string[] } {
  const allowedOrigins = collectCandidateOrigins(
    [opsSettings.controlPlaneHost, config.controlPlaneHost],
    isPlaceholderControlPlaneHost,
  );
  const allowedRelayOrigins = collectCandidateOrigins(
    [opsSettings.gatewayPublicHost, config.gatewayPublicHost],
    isPlaceholderGatewayHost,
  );
  return { allowedOrigins, allowedRelayOrigins };
}

function stripAuthSchemePrefix(raw: string): string {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('bearer ')) return trimmed.slice(7).trim();
  if (lower.startsWith('dpop ')) return trimmed.slice(5).trim();
  return trimmed;
}

async function extractBrokerAccessToken(
  req: FastifyRequest,
  services: AppServices,
): Promise<string> {
  if (await isAuthenticatedBrokerRelay(req, services)) {
    const rawRelayToken = req.headers['x-agy-broker-access-token'];
    const relayToken = stripAuthSchemePrefix(
      (Array.isArray(rawRelayToken) ? rawRelayToken[0] : rawRelayToken) ?? '',
    );
    if (relayToken) {
      return relayToken;
    }
    const rawAuth = req.headers.authorization;
    const candidate = stripAuthSchemePrefix(
      (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth) ?? '',
    );
    return candidate.startsWith('agy_bt_') ? candidate : '';
  }

  const rawAuth = req.headers.authorization;
  const header = (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth)?.trim() ?? '';
  const lower = header.toLowerCase();
  if (lower.startsWith('bearer ')) return header.slice(7).trim();
  if (lower.startsWith('dpop ')) return header.slice(5).trim();
  return '';
}

function normalizeUserCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return raw.trim().toUpperCase();
}

function replyBrokerCryptoError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof BrokerCryptoError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
    });
  }
  throw err;
}

/**
 * Resolves a verified authenticated user from session cookie, OIDC Bearer token, or IAP headers.
 * Never falls back to an unauthenticated/default user even when `AUTH_MODE=dev_open`.
 */
async function resolveRequestAuthenticatedUser(
  req: FastifyRequest,
  services: AppServices,
): Promise<User | null> {
  const existing = getAuthenticatedUser(req);
  if (existing) {
    return existing;
  }

  const bearer = extractBearerToken(req);
  if (bearer && !bearer.startsWith('agy_bt_')) {
    const resolved = await resolveVerifiedOidcBearerUser(bearer, services);
    if (resolved.user) {
      return resolved.user;
    }
    return null;
  }

  const iap = getIapIdentity(req);
  if (iap) {
    const byEmail = await services.repo.getUserByEmail(iap.email);
    if (byEmail) return byEmail;
    const sa = resolveAllowlistedServiceAccountUser(services, {
      email: iap.email,
      subject: iap.subject,
      provider: 'gcp_cloud_identity',
    });
    if (sa) return sa;
  }

  return null;
}

async function checkDeviceManageAuthorization(
  authUser: User,
  device: EnrolledDeviceRecord,
  services: AppServices,
): Promise<{ allowed: true } | { allowed: false; code: string; error: string }> {
  if (device.userId === authUser.userId) {
    return { allowed: true };
  }
  if (authUser.role === 'org_admin') {
    return { allowed: true };
  }

  const targetUser = await services.repo.getUser(device.userId);
  if (authUser.role === 'bu_admin') {
    const targetBuId = device.buId ?? targetUser?.buId;
    if (targetBuId !== authUser.buId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_BU_SCOPE',
        error: 'BU admins can only manage devices within their own business unit',
      };
    }
    if (targetUser?.role === 'org_admin') {
      return {
        allowed: false,
        code: 'FORBIDDEN_ROLE_ESCALATION',
        error: 'BU admins cannot revoke devices belonging to an organization administrator',
      };
    }
    return { allowed: true };
  }

  if (authUser.role === 'team_manager') {
    const targetTeamId = device.teamId ?? targetUser?.teamId;
    if (targetTeamId !== authUser.teamId) {
      return {
        allowed: false,
        code: 'FORBIDDEN_TEAM_SCOPE',
        error: 'Team managers can only manage devices within their own team',
      };
    }
    if (targetUser && (targetUser.role === 'org_admin' || targetUser.role === 'bu_admin')) {
      return {
        allowed: false,
        code: 'FORBIDDEN_ROLE_ESCALATION',
        error: 'Team managers cannot revoke devices belonging to organization or BU administrators',
      };
    }
    return { allowed: true };
  }

  return {
    allowed: false,
    code: 'FORBIDDEN_DEVICE_SCOPE',
    error: 'You can only revoke your own enrolled devices',
  };
}

async function validateActiveUserAndCohort(
  user: User | null,
  services: AppServices,
  reply: FastifyReply,
): Promise<{ user: User; team: Team } | null> {
  if (!user) {
    reply.code(404).send({
      error: 'Approved user account not found',
      code: 'USER_NOT_FOUND',
    });
    return null;
  }
  if (user.status !== 'active') {
    reply.code(403).send({
      error: `Access denied: user account is '${user.status}'`,
      code: 'USER_INACTIVE',
    });
    return null;
  }
  const team = await services.repo.getTeam(user.teamId);
  if (!team || !team.active) {
    reply.code(403).send({
      error: 'Assigned team or program cohort is inactive',
      code: 'TEAM_INACTIVE',
    });
    return null;
  }
  if (isCohortExpired(team.expiresAt)) {
    reply.code(403).send({
      error: 'Program cohort grant has expired',
      code: 'COHORT_EXPIRED',
    });
    return null;
  }
  return { user, team };
}

async function isExternalUserWithoutAutoOffboarding(
  services: AppServices,
  user: Pick<User, 'idpProvider' | 'authoritativeSourceId'>,
  preloaded?: { idpConfig: IdpConfig; idpSources: IdpSourceConfig[] },
): Promise<boolean> {
  let idpConfig: IdpConfig;
  let idpSources: IdpSourceConfig[];
  if (preloaded) {
    idpConfig = preloaded.idpConfig;
    idpSources = preloaded.idpSources;
  } else {
    [idpConfig, idpSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
  }
  const hasExternalProvider =
    isExternalIdpProvider(user.idpProvider) ||
    Boolean(
      user.authoritativeSourceId &&
        idpSources.some(
          (s) => s.sourceId === user.authoritativeSourceId && isExternalIdpProvider(s.provider),
        ),
    );
  if (!hasExternalProvider) {
    return false;
  }
  return !providerSupportsAutoOffboarding(idpConfig, idpSources, user);
}

function parseDeviceActivityMs(
  device: Pick<EnrolledDeviceRecord, 'lastSeenAt' | 'prevRefreshRotatedAt' | 'createdAt'>,
): number {
  for (const raw of [device.lastSeenAt, device.prevRefreshRotatedAt, device.createdAt]) {
    if (!raw) continue;
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function sortDevicesLeastRecentlyUsed<
  T extends Pick<EnrolledDeviceRecord, 'deviceId' | 'lastSeenAt' | 'prevRefreshRotatedAt' | 'createdAt'>,
>(devices: readonly T[]): T[] {
  return [...devices].sort((a, b) => {
    const activityDiff = parseDeviceActivityMs(a) - parseDeviceActivityMs(b);
    if (activityDiff !== 0) return activityDiff;
    const createdA = Date.parse(a.createdAt);
    const createdB = Date.parse(b.createdAt);
    const createdDiff = (Number.isFinite(createdA) ? createdA : 0) - (Number.isFinite(createdB) ? createdB : 0);
    if (createdDiff !== 0) return createdDiff;
    return a.deviceId.localeCompare(b.deviceId);
  });
}

function buildBrokerCopilotSettings(opsSettings: OpsSettings): BrokerCopilotSettings {
  return {
    enabled: opsSettings.copilotEnabled ?? true,
    defaultModelId: opsSettings.copilotDefaultModelId ?? null,
    smallTaskModelId:
      opsSettings.copilotSmallTaskModelId !== undefined
        ? opsSettings.copilotSmallTaskModelId
        : 'gemini-4-hydrogen',
  };
}

function buildBrokerClaudeCodeSettings(opsSettings: OpsSettings): BrokerClaudeCodeSettings {
  return {
    enabled: opsSettings.claudeCodeEnabled ?? false,
    defaultModelId: opsSettings.claudeCodeDefaultModelId ?? null,
    smallTaskModelId: opsSettings.claudeCodeSmallTaskModelId ?? null,
    opusModelId: opsSettings.claudeCodeOpusModelId ?? null,
    sonnetModelId: opsSettings.claudeCodeSonnetModelId ?? null,
    disableNonessentialTraffic: opsSettings.claudeCodeDisableNonessentialTraffic ?? false,
  };
}

function buildBrokerCodexSettings(opsSettings: OpsSettings): BrokerCodexSettings {
  return {
    enabled: opsSettings.codexEnabled ?? false,
    defaultModelId: opsSettings.codexDefaultModelId ?? null,
    reasoningEffort: opsSettings.codexReasoningEffort ?? null,
  };
}

async function enrollDeviceAndMintTokens(params: {
  req: FastifyRequest;
  services: AppServices;
  opsSettings: OpsSettings;
  user: User;
  team: Team;
  deviceName: string;
  os: string;
  arch: string;
  clientVersion: string;
  publicJwkJson: string;
  jwkThumbprint: string;
}) {
  const { req, services, opsSettings, user, team } = params;
  const maxDevices = Math.min(10, Math.max(1, opsSettings.maxDevicesPerUser ?? 2));
  const refreshToken = `rt_${generateOpaqueToken(36)}`;
  const refreshTokenHash = services.brokerCrypto.hashOpaqueToken(refreshToken);
  const refreshTtlDays = Math.min(90, Math.max(1, opsSettings.brokerRefreshTokenTtlDays ?? 14));
  const effectiveRefreshTtlDays =
    refreshTtlDays > MAX_UNSYNCED_DEVICE_AGE_DAYS &&
    (await isExternalUserWithoutAutoOffboarding(services, user))
      ? MAX_UNSYNCED_DEVICE_AGE_DAYS
      : refreshTtlDays;
  const refreshExpiresAt = new Date(Date.now() + effectiveRefreshTtlDays * 86_400_000).toISOString();

  // Serialize maxDevicesPerUser check + oldest-device eviction + createEnrolledDevice atomically
  const { device, evictedDeviceIds } = await withAutoApproveTargetLock(
    `enroll:${user.userId}`,
    async () =>
      services.repo.withTransaction(async () => {
        await services.repo.lockBudgetPolicyScope('user', user.userId);
        const activeDevices = await services.repo.listActiveDevicesForUser(user.userId);
        const evictedIds: string[] = [];
        if (activeDevices.length >= maxDevices) {
          const evictCount = activeDevices.length - maxDevices + 1;
          const toEvict = sortDevicesLeastRecentlyUsed(activeDevices).slice(0, evictCount);
          const evictedAt = new Date().toISOString();
          for (const oldDevice of toEvict) {
            await services.repo.revokeEnrolledDevice(
              oldDevice.deviceId,
              'max_devices_exceeded',
              evictedAt,
            );
            evictedIds.push(oldDevice.deviceId);
          }
        }
        const createdDevice = await services.repo.createEnrolledDevice({
          userId: user.userId,
          deviceName: params.deviceName,
          os: params.os,
          arch: params.arch,
          clientVersion: params.clientVersion,
          publicJwkJson: params.publicJwkJson,
          jwkThumbprint: params.jwkThumbprint,
          refreshTokenHash,
          refreshExpiresAt,
        });
        return { device: createdDevice, evictedDeviceIds: evictedIds };
      }),
  );

  for (const oldId of evictedDeviceIds) {
    await services.budgetEngine.revokeDeviceInRedis(oldId);
  }

  await services.budgetEngine.syncUserIdentityToRedis(user);
  await services.budgetEngine.ensureBrokerJwksInRedis(services.brokerCrypto.getPublicJwks());

  const ttlSeconds = Math.min(3600, Math.max(300, opsSettings.brokerAccessTokenTtlSeconds ?? 900));
  const [accessToken, allowedModels] = await Promise.all([
    services.brokerCrypto.signBrokerAccessToken({
      user,
      deviceId: device.deviceId,
      jwkThumbprint: params.jwkThumbprint,
      ttlSeconds,
      cohortExpiresAt: team.expiresAt ?? null,
    }),
    computeEffectiveAllowedModelsForUser(services, user),
  ]);

  await recordAdminAudit(services, req, {
    action: 'device.enrolled',
    targetType: 'enrolled_device',
    targetId: device.deviceId,
    buId: user.buId,
    actorEmail: user.email,
    actorRole: user.role,
    authSource: 'broker_dpop',
    summary: `Enrolled device '${device.deviceName}' (${device.os}/${device.arch}, v${device.clientVersion}) for '${user.email}'`,
    after: {
      deviceId: device.deviceId,
      userId: user.userId,
      userEmail: user.email,
      deviceName: device.deviceName,
      os: device.os,
      arch: device.arch,
      clientVersion: device.clientVersion,
      jwkThumbprintPrefix: params.jwkThumbprint.slice(0, 12),
    },
  });

  const isRelay = await isAuthenticatedBrokerRelay(req, services);
  const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
  return {
    deviceId: device.deviceId,
    accessToken,
    refreshToken,
    expiresIn: ttlSeconds,
    gatewayUrl: endpoints.gatewayPublicHost,
    otlpEndpoint: endpoints.otlpEndpoint,
    brokerUrl: endpoints.brokerPublicUrl,
    userEmail: user.email,
    displayName: user.displayName,
    teamName: team.name,
    cohortExpiresAt: team.expiresAt ?? null,
    allowedModels,
    copilotSettings: buildBrokerCopilotSettings(opsSettings),
    claudeCodeSettings: buildBrokerClaudeCodeSettings(opsSettings),
    codexSettings: buildBrokerCodexSettings(opsSettings),
  };
}

export function registerBrokerRoutes(app: FastifyInstance, services: AppServices): void {
  const wrongUserCodeAttempts = new Map<string, { count: number; expiresAt: number }>();

  const incrementWrongUserCodeAttempts = async (
    enrollmentId: string,
    expiresAtIso: string,
  ): Promise<number> => {
    const nowMs = Date.now();
    const parsedExp = Date.parse(expiresAtIso);
    const expiresAtMs = Number.isFinite(parsedExp)
      ? Math.max(nowMs + 30_000, parsedExp)
      : nowMs + DEVICE_ENROLLMENT_TTL_MS;
    const ttlSeconds = Math.max(30, Math.ceil((expiresAtMs - nowMs) / 1000));

    const redisCount = await services.budgetEngine.incrementEnrollmentApprovalFailuresInRedis(
      enrollmentId,
      ttlSeconds,
    );
    if (redisCount !== null) {
      wrongUserCodeAttempts.set(enrollmentId, { count: redisCount, expiresAt: expiresAtMs });
      return redisCount;
    }

    if (wrongUserCodeAttempts.size > 1000) {
      for (const [k, entry] of wrongUserCodeAttempts.entries()) {
        if (entry.expiresAt <= nowMs) {
          wrongUserCodeAttempts.delete(k);
        }
      }
    }
    const existing = wrongUserCodeAttempts.get(enrollmentId);
    const nextCount =
      existing && existing.expiresAt > nowMs ? existing.count + 1 : 1;
    wrongUserCodeAttempts.set(enrollmentId, { count: nextCount, expiresAt: expiresAtMs });
    return nextCount;
  };

  const clearWrongUserCodeAttempts = async (enrollmentId: string): Promise<void> => {
    wrongUserCodeAttempts.delete(enrollmentId);
    await services.budgetEngine.clearEnrollmentApprovalFailuresInRedis(enrollmentId);
  };
  // 1. Public ES256 JWKS endpoint for Gateway & verifiers
  app.get('/api/v1/broker/.well-known/jwks.json', async (_req, reply) => {
    const jwks = services.brokerCrypto.getPublicJwks();
    await services.budgetEngine.ensureBrokerJwksInRedis(jwks, 5_000);
    reply.header('Cache-Control', 'public, max-age=300');
    return jwks;
  });

  // 2. Start PKCE + DPoP Device Enrollment (public, per-IP rate-limited)
  app.post('/api/v1/broker/device/start', async (req, reply) => {
    const clientIp = await resolveTrustedClientIp(req, services);
    const rateLimiter = getAppRateLimiter(app);
    if (rateLimiter) {
      const rl = await rateLimiter.consume(`broker-device-start-ip:${clientIp}`, 300, 60);
      if (!rl.allowed) {
        return sendRateLimitedReply(
          reply,
          rl,
          'Too many device enrollment start requests from this IP address. Please retry later.',
        );
      }
    }

    const input = parseOrReply(BrokerDeviceStartInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    let jwkThumbprint: string;
    try {
      jwkThumbprint = services.brokerCrypto.computeJwkThumbprint(input.publicJwk);
    } catch (err) {
      return replyBrokerCryptoError(reply, err);
    }

    const expiresAt = new Date(Date.now() + DEVICE_ENROLLMENT_TTL_MS).toISOString();
    const requestIpPrefix = await deriveRequestIpPrefix(req, services, clientIp);
    let enrollment = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const userCode = generateUserCode();
      try {
        enrollment = await services.repo.createBrokerEnrollment({
          userCode,
          deviceName: input.deviceName,
          os: input.os,
          arch: input.arch,
          clientVersion: input.clientVersion,
          publicJwkJson: JSON.stringify(input.publicJwk),
          jwkThumbprint,
          codeChallenge: input.codeChallenge,
          requestIpPrefix,
          status: 'pending',
          expiresAt,
        });
        break;
      } catch (err) {
        if (attempt === 2) throw err;
      }
    }

    if (!enrollment) {
      return reply.code(500).send({
        error: 'Failed to create broker device enrollment',
        code: 'ENROLLMENT_CREATE_FAILED',
      });
    }

    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    const verificationUrl = `${endpoints.controlPlaneHost}/?mode=approve-device&enrollmentId=${encodeURIComponent(enrollment.enrollmentId)}`;

    return {
      enrollmentId: enrollment.enrollmentId,
      userCode: enrollment.userCode,
      verificationUrl,
      expiresAt: enrollment.expiresAt,
    };
  });

  // 3. Poll Device Enrollment Status (public, per-enrollment rate limit + high per-IP backstop)
  app.get<{ Querystring: { enrollmentId?: string } }>(
    '/api/v1/broker/device/poll',
    async (req, reply) => {
      const rateLimiter = getAppRateLimiter(app);
      if (rateLimiter) {
        const clientIp = await resolveTrustedClientIp(req, services);
        const ipRl = await rateLimiter.consume(`broker-device-poll-ip:${clientIp}`, 3000, 60);
        if (!ipRl.allowed) {
          return sendRateLimitedReply(
            reply,
            ipRl,
            'Too many device enrollment poll requests from this IP address. Please retry later.',
          );
        }
      }

      const enrollmentId = req.query.enrollmentId?.trim() ?? '';
      if (!enrollmentId) {
        return reply.code(400).send({
          error: 'enrollmentId query parameter is required',
          code: 'MISSING_ENROLLMENT_ID',
        });
      }

      if (rateLimiter) {
        const enrollmentRl = await rateLimiter.consume(
          `broker-device-poll-enrollment:${enrollmentId.slice(0, 128)}`,
          60,
          60,
        );
        if (!enrollmentRl.allowed) {
          return sendRateLimitedReply(
            reply,
            enrollmentRl,
            'Too many device enrollment poll requests for this sign-in request. Please retry later.',
          );
        }
      }

      const enrollment = await services.repo.getBrokerEnrollment(enrollmentId);
      if (!enrollment) {
        return reply.code(404).send({
          error: 'Device enrollment session not found',
          code: 'ENROLLMENT_NOT_FOUND',
        });
      }

      const isExpired = Date.parse(enrollment.expiresAt) <= Date.now();
      if (isExpired || enrollment.status === 'expired' || enrollment.status === 'consumed') {
        return { status: 'expired' as const };
      }
      if (enrollment.status === 'approved' && enrollment.exchangeCode) {
        return {
          status: 'approved' as const,
          exchangeCode: enrollment.exchangeCode,
        };
      }
      return { status: 'pending' as const };
    },
  );

  // 3b. Authenticated Pending Device Metadata Inspection (ACC-03 / SEC-04: NEVER exposes userCode!)
  app.get<{ Querystring: { enrollmentId?: string } }>(
    '/api/v1/broker/device/pending',
    async (req, reply) => {
      const authUser = await resolveRequestAuthenticatedUser(req, services);
      if (!authUser) {
        return reply.code(401).send({
          error: 'Authenticated session, OIDC Bearer token, or IAP identity is required to view pending device details',
          code: 'UNAUTHENTICATED',
        });
      }

      const enrollmentId = req.query.enrollmentId?.trim() ?? '';
      if (!enrollmentId) {
        return reply.code(400).send({
          error: 'enrollmentId query parameter is required',
          code: 'MISSING_ENROLLMENT_ID',
        });
      }

      const enrollment = await services.repo.getBrokerEnrollment(enrollmentId);
      if (!enrollment) {
        return reply.code(404).send({
          error: 'Device enrollment request not found',
          code: 'ENROLLMENT_NOT_FOUND',
        });
      }
      if (Date.parse(enrollment.expiresAt) <= Date.now() || enrollment.status === 'expired') {
        return reply.code(410).send({
          error: 'Device enrollment request has expired',
          code: 'ENROLLMENT_EXPIRED',
        });
      }
      if (enrollment.status !== 'pending') {
        return reply.code(409).send({
          error: 'Device enrollment request has already been processed',
          code: 'ENROLLMENT_ALREADY_PROCESSED',
        });
      }

      const requestIpPrefix = enrollment.requestIpPrefix ?? null;
      const [approverIpPrefix, opsSettings, activeDevices] = await Promise.all([
        deriveRequestIpPrefix(req, services),
        services.repo.getOpsSettings(),
        services.repo.listActiveDevicesForUser(authUser.userId),
      ]);
      const ipPrefixMismatch = Boolean(
        requestIpPrefix && approverIpPrefix && requestIpPrefix !== approverIpPrefix,
      );
      const maxDevicesPerUser = Math.min(10, Math.max(1, opsSettings.maxDevicesPerUser ?? 2));
      const activeDeviceCount = activeDevices.length;
      const willSignOutDevices =
        activeDeviceCount >= maxDevicesPerUser
          ? sortDevicesLeastRecentlyUsed(activeDevices)
              .slice(0, activeDeviceCount - maxDevicesPerUser + 1)
              .map((d) => ({
                deviceId: d.deviceId,
                deviceName: d.deviceName,
                os: d.os,
                arch: d.arch,
                lastSeenAt: d.lastSeenAt || null,
              }))
          : [];

      return {
        enrollmentId: enrollment.enrollmentId,
        deviceName: enrollment.deviceName,
        os: enrollment.os,
        arch: enrollment.arch,
        clientVersion: enrollment.clientVersion,
        requestIpPrefix,
        approverIpPrefix,
        ipPrefixMismatch,
        maxDevicesPerUser,
        activeDeviceCount,
        willSignOutDevices,
        createdAt: enrollment.createdAt,
        expiresAt: enrollment.expiresAt,
      };
    },
  );

  // 4. Approve Device Enrollment from Authenticated Browser Session / OIDC / IAP (NEVER unauthenticated)
  // ACC-03 / SEC-04: Strictly requires matching userCode from workstation terminal,
  // per-user rate limit (10 req / 60s), office-safe per-IP limit (300 req / 60s), and 5-attempt lockout.
  app.post('/api/v1/broker/device/approve', async (req, reply) => {
    const clientIp = await resolveTrustedClientIp(req, services);
    const rateLimiter = getAppRateLimiter(app);
    if (rateLimiter) {
      const ipRl = await rateLimiter.consume(`broker-device-approve-ip:${clientIp}`, 300, 60);
      if (!ipRl.allowed) {
        return sendRateLimitedReply(
          reply,
          ipRl,
          'Too many device approval attempts from this IP address. Please retry later.',
        );
      }
    }

    const input = parseOrReply(BrokerDeviceApproveInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const authUser = await resolveRequestAuthenticatedUser(req, services);
    if (!authUser) {
      return reply.code(401).send({
        error: 'Authenticated session, OIDC Bearer token, or IAP identity is required to approve a device',
        code: 'UNAUTHENTICATED',
      });
    }

    const freshUser = authUser.userId.startsWith('sa:')
      ? authUser
      : await services.repo.getUser(authUser.userId);
    const validated = await validateActiveUserAndCohort(freshUser, services, reply);
    if (!validated) return;

    if (rateLimiter) {
      const userRl = await rateLimiter.consume(
        `broker-device-approve-user:${validated.user.userId}`,
        10,
        60,
      );
      if (!userRl.allowed) {
        return sendRateLimitedReply(
          reply,
          userRl,
          'Too many device approval attempts for this account. Please retry later.',
        );
      }
    }

    const rawUserCode = input.userCode?.trim() ?? '';
    if (!rawUserCode) {
      return reply.code(400).send({
        error:
          'Verification userCode displayed on your workstation terminal is required to approve device enrollment',
        code: 'USER_CODE_REQUIRED',
      });
    }
    const normalizedProvidedCode = normalizeUserCode(rawUserCode);

    const enrollment = input.enrollmentId
      ? await services.repo.getBrokerEnrollment(input.enrollmentId)
      : await services.repo.getBrokerEnrollmentByUserCode(normalizedProvidedCode);

    if (!enrollment) {
      return reply.code(404).send({
        error: 'Device enrollment request not found',
        code: 'ENROLLMENT_NOT_FOUND',
      });
    }
    if (Date.parse(enrollment.expiresAt) <= Date.now() || enrollment.status === 'expired') {
      return reply.code(410).send({
        error: 'Device enrollment request has expired',
        code: 'ENROLLMENT_EXPIRED',
      });
    }
    if (enrollment.status !== 'pending') {
      return reply.code(409).send({
        error: 'Device enrollment request has already been processed',
        code: 'ENROLLMENT_ALREADY_PROCESSED',
      });
    }

    const expectedCode = enrollment.userCode ? normalizeUserCode(enrollment.userCode) : '';
    if (
      !expectedCode ||
      !services.brokerCrypto.timingSafeEqual(normalizedProvidedCode, expectedCode)
    ) {
      const failedAttempts = await incrementWrongUserCodeAttempts(
        enrollment.enrollmentId,
        enrollment.expiresAt,
      );
      if (failedAttempts >= MAX_APPROVAL_USER_CODE_ATTEMPTS) {
        await services.repo.expireBrokerEnrollment(enrollment.enrollmentId);
        await clearWrongUserCodeAttempts(enrollment.enrollmentId);
        if (!getAuthenticatedUser(req)) {
          setAuthenticatedUser(req, validated.user, 'oidc');
        }
        await recordAdminAudit(services, req, {
          action: 'device.approval_locked',
          targetType: 'broker_enrollment',
          targetId: enrollment.enrollmentId,
          buId: validated.user.buId,
          actorEmail: validated.user.email,
          actorRole: validated.user.role,
          summary: `Locked device enrollment '${enrollment.deviceName}' (${enrollment.os}/${enrollment.arch}) after ${failedAttempts} incorrect verification code attempts`,
          after: {
            enrollmentId: enrollment.enrollmentId,
            deviceName: enrollment.deviceName,
            os: enrollment.os,
            arch: enrollment.arch,
            failedAttempts,
            requestIpPrefix: enrollment.requestIpPrefix ?? null,
            approverIpPrefix: await deriveRequestIpPrefix(req, services, clientIp),
            status: 'expired',
          },
        });
        return reply.code(410).send({
          error:
            'Too many incorrect verification codes. This sign-in request has been locked — start a new sign-in from your editor.',
          code: 'ENROLLMENT_LOCKED',
        });
      }
      return reply.code(403).send({
        error: 'Provided verification userCode does not match this device enrollment request',
        code: 'USER_CODE_MISMATCH',
      });
    }

    const exchangeCode = `exc_${generateOpaqueToken(32)}`;
    const approved = await services.repo.approveBrokerEnrollment(enrollment.enrollmentId, {
      approvedUserId: validated.user.userId,
      exchangeCode,
    });
    if (!approved) {
      return reply.code(409).send({
        error: 'Device enrollment could not be approved (expired or already approved)',
        code: 'ENROLLMENT_CONFLICT',
      });
    }
    await clearWrongUserCodeAttempts(enrollment.enrollmentId);

    return {
      approved: true,
      enrollmentId: approved.enrollmentId,
      deviceName: approved.deviceName,
      os: approved.os,
      arch: approved.arch,
    };
  });

  // 5. Complete Device Enrollment (public, requires DPoP proof + PKCE S256 codeVerifier)
  app.post('/api/v1/broker/device/complete', async (req, reply) => {
    const input = parseOrReply(BrokerDeviceCompleteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const dpopHeader = extractDpopHeader(req);
    if (!dpopHeader) {
      return reply.code(401).send({
        error: 'DPoP proof header is required',
        code: 'MISSING_DPOP_HEADER',
      });
    }

    const enrollment = await services.repo.getBrokerEnrollment(input.enrollmentId);
    if (!enrollment) {
      return reply.code(404).send({
        error: 'Device enrollment session not found',
        code: 'ENROLLMENT_NOT_FOUND',
      });
    }
    if (enrollment.status === 'consumed' || enrollment.consumedAt !== null) {
      return reply.code(409).send({
        error: 'Device enrollment session has already been consumed',
        code: 'ENROLLMENT_ALREADY_CONSUMED',
      });
    }
    if (Date.parse(enrollment.expiresAt) <= Date.now()) {
      return reply.code(410).send({
        error: 'Device enrollment session has expired',
        code: 'ENROLLMENT_EXPIRED',
      });
    }
    if (enrollment.status !== 'approved' || !enrollment.approvedUserId || !enrollment.exchangeCode) {
      return reply.code(409).send({
        error: 'Device enrollment has not been approved yet',
        code: 'ENROLLMENT_NOT_APPROVED',
      });
    }

    if (!services.brokerCrypto.timingSafeEqual(input.exchangeCode, enrollment.exchangeCode)) {
      return reply.code(401).send({
        error: 'Invalid enrollment exchange code',
        code: 'INVALID_EXCHANGE_CODE',
      });
    }
    if (!services.brokerCrypto.verifyPkceS256(input.codeVerifier, enrollment.codeChallenge)) {
      return reply.code(401).send({
        error: 'PKCE codeVerifier does not match codeChallenge',
        code: 'INVALID_PKCE_VERIFIER',
      });
    }

    try {
      const { allowedOrigins, allowedRelayOrigins } = resolveAllowedDpopOrigins(
        opsSettings,
        services.config,
      );
      await services.brokerCrypto.verifyDpopProof({
        dpopHeader,
        expectedMethod: 'POST',
        expectedUrl: '/api/v1/broker/device/complete',
        allowedOrigins,
        allowedRelayOrigins,
        expectedJwkThumbprint: enrollment.jwkThumbprint,
        replayChecker: (jti) =>
          services.budgetEngine.checkAndStoreDpopJti(jti, DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS),
      });
    } catch (err) {
      return replyBrokerCryptoError(reply, err);
    }

    const user = await services.repo.getUser(enrollment.approvedUserId);
    const validated = await validateActiveUserAndCohort(user, services, reply);
    if (!validated) return;

    const consumed = await services.repo.consumeBrokerEnrollment(enrollment.enrollmentId);
    if (!consumed) {
      return reply.code(409).send({
        error: 'Device enrollment session has already been consumed or expired',
        code: 'ENROLLMENT_ALREADY_CONSUMED',
      });
    }

    return enrollDeviceAndMintTokens({
      req,
      services,
      opsSettings,
      user: validated.user,
      team: validated.team,
      deviceName: enrollment.deviceName || 'Workstation',
      os: enrollment.os || 'unknown',
      arch: enrollment.arch || 'unknown',
      clientVersion: enrollment.clientVersion || 'unknown',
      publicJwkJson: enrollment.publicJwkJson,
      jwkThumbprint: enrollment.jwkThumbprint,
    });
  });

  // 5b. One-Click Self-Bootstrap for Authenticated Portal Users (IDE extension & desktop app deep links)
  app.post('/api/v1/broker/self-bootstrap', async (req, reply) => {
    const authUser = await resolveRequestAuthenticatedUser(req, services);
    if (!authUser) {
      return reply.code(401).send({
        error:
          'Authenticated session, OIDC Bearer token, or IAP identity is required to generate a self-bootstrap code',
        code: 'UNAUTHENTICATED',
      });
    }

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const freshUser = authUser.userId.startsWith('sa:')
      ? authUser
      : await services.repo.getUser(authUser.userId);
    const validated = await validateActiveUserAndCohort(freshUser, services, reply);
    if (!validated) return;

    const bootstrapCode = `boot_${generateOpaqueToken(32)}`;
    const bootstrapCodeHash = services.brokerCrypto.hashOpaqueToken(bootstrapCode);
    const expiresAt = new Date(Date.now() + SELF_BOOTSTRAP_TTL_MS).toISOString();

    await services.repo.createBrokerEnrollment({
      userCode: null,
      status: 'approved',
      approvedUserId: validated.user.userId,
      bootstrapCodeHash,
      bootstrapTeamId: validated.team.teamId,
      expiresAt,
    });

    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    const deepLinks = buildEnrollmentDeepLinks({
      bootstrapCode,
      brokerUrl: endpoints.brokerPublicUrl,
      gatewayUrl: endpoints.gatewayPublicHost,
      controlPlaneUrl: endpoints.controlPlaneHost,
      extensionPublisherId: resolveEffectiveExtensionPublisherId(
        opsSettings.extensionPublisherId,
        services.config,
      ),
    });

    const response: SelfBootstrapResponse = {
      bootstrapCode,
      expiresAt,
      brokerUrl: endpoints.brokerPublicUrl,
      gatewayUrl: endpoints.gatewayPublicHost,
      controlPlaneUrl: endpoints.controlPlaneHost,
      deepLinks,
    };
    reply.header('Cache-Control', 'no-store');
    return response;
  });

  // 6. Complete Seamless Bootstrap Enrollment (public, DPoP + 5m single-use bootstrapCode)
  const handleCompleteBootstrap = async (
    req: FastifyRequest,
    reply: FastifyReply,
    expectedUrl: string,
  ) => {
    const input = parseOrReply(BrokerBootstrapCompleteInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const dpopHeader = extractDpopHeader(req);
    if (!dpopHeader) {
      return reply.code(401).send({
        error: 'DPoP proof header is required',
        code: 'MISSING_DPOP_HEADER',
      });
    }

    let jwkThumbprint: string;
    try {
      jwkThumbprint = services.brokerCrypto.computeJwkThumbprint(input.publicJwk);
      const { allowedOrigins, allowedRelayOrigins } = resolveAllowedDpopOrigins(
        opsSettings,
        services.config,
      );
      await services.brokerCrypto.verifyDpopProof({
        dpopHeader,
        expectedMethod: 'POST',
        expectedUrl,
        allowedOrigins,
        allowedRelayOrigins,
        expectedJwkThumbprint: jwkThumbprint,
        replayChecker: (jti) =>
          services.budgetEngine.checkAndStoreDpopJti(jti, DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS),
      });
    } catch (err) {
      return replyBrokerCryptoError(reply, err);
    }

    const bootstrapHash = services.brokerCrypto.hashOpaqueToken(input.bootstrapCode);
    const enrollment = await services.repo.getBrokerEnrollmentByBootstrapHash(bootstrapHash);
    if (!enrollment) {
      return reply.code(401).send({
        error: 'Invalid or unknown bootstrap code',
        code: 'INVALID_BOOTSTRAP_CODE',
      });
    }
    if (enrollment.status === 'consumed' || enrollment.consumedAt !== null) {
      return reply.code(409).send({
        error: 'Bootstrap code has already been used',
        code: 'BOOTSTRAP_CODE_CONSUMED',
      });
    }
    if (Date.parse(enrollment.expiresAt) <= Date.now()) {
      return reply.code(410).send({
        error: 'Bootstrap code has expired',
        code: 'BOOTSTRAP_CODE_EXPIRED',
      });
    }
    if (enrollment.status !== 'approved' || !enrollment.approvedUserId) {
      return reply.code(409).send({
        error: 'Bootstrap session is not approved',
        code: 'BOOTSTRAP_NOT_APPROVED',
      });
    }

    const user = await services.repo.getUser(enrollment.approvedUserId);
    const validated = await validateActiveUserAndCohort(user, services, reply);
    if (!validated) return;

    const consumed = await services.repo.consumeBrokerEnrollment(enrollment.enrollmentId);
    if (!consumed) {
      return reply.code(409).send({
        error: 'Bootstrap code has already been used or expired',
        code: 'BOOTSTRAP_CODE_CONSUMED',
      });
    }

    return enrollDeviceAndMintTokens({
      req,
      services,
      opsSettings,
      user: validated.user,
      team: validated.team,
      deviceName: input.deviceName,
      os: input.os,
      arch: input.arch,
      clientVersion: input.clientVersion,
      publicJwkJson: JSON.stringify(input.publicJwk),
      jwkThumbprint,
    });
  };

  app.post('/api/v1/broker/device/complete-bootstrap', async (req, reply) =>
    handleCompleteBootstrap(req, reply, '/api/v1/broker/device/complete-bootstrap'),
  );
  app.post('/api/v1/broker/bootstrap/complete', async (req, reply) =>
    handleCompleteBootstrap(req, reply, '/api/v1/broker/bootstrap/complete'),
  );

  // 7. Refresh Short-Lived ES256 Broker Token with Rotating Refresh Token,
  // Same-Device DPoP Retry Until Successor Is Used, Reuse Family Revocation, and Live Allowed Models (GW-07)
  const revokeFamilyAndReplyReuse = async (
    req: FastifyRequest,
    targetDevice: EnrolledDeviceRecord,
    reason: string,
    reply: FastifyReply,
  ) => {
    const revokedAt = new Date().toISOString();
    const revokedFamily = await services.repo.revokeDeviceFamily(
      targetDevice.refreshFamilyId,
      reason,
      revokedAt,
    );
    await services.budgetEngine.revokeDeviceInRedis(targetDevice.deviceId);
    for (const revokedDev of revokedFamily) {
      if (revokedDev.deviceId !== targetDevice.deviceId) {
        await services.budgetEngine.revokeDeviceInRedis(revokedDev.deviceId);
      }
    }
    await recordAdminAudit(services, req, {
      action: 'broker.refresh_token_reuse_detected',
      targetType: 'enrolled_device',
      targetId: targetDevice.deviceId,
      buId: targetDevice.buId ?? null,
      summary: `Revoked refresh token family for device '${targetDevice.deviceId}' (${reason}; ${revokedFamily.length} device(s) revoked)`,
      after: {
        deviceId: targetDevice.deviceId,
        userId: targetDevice.userId,
        refreshFamilyId: targetDevice.refreshFamilyId,
        reason,
        revokedCount: revokedFamily.length,
        revokedAt,
      },
    });
    return reply.code(401).send({
      error: 'Refresh token reuse detected. Entire device session family has been revoked.',
      code: 'TOKEN_REUSE_DETECTED',
    });
  };

  const isWithinPrevRefreshGrace = (
    targetDevice: EnrolledDeviceRecord,
    nowMs: number,
  ): boolean => {
    if (!targetDevice.prevRefreshRotatedAt) return false;
    const rotatedMs = Date.parse(targetDevice.prevRefreshRotatedAt);
    if (!Number.isFinite(rotatedMs)) return false;
    return nowMs - rotatedMs <= REFRESH_PREV_GRACE_WINDOW_MS;
  };

  const matchesConsumedRefreshHash = (
    targetDevice: EnrolledDeviceRecord,
    presentedHash: string,
  ): boolean =>
    (targetDevice.consumedRefreshTokenHashes ?? []).some((hash) =>
      services.brokerCrypto.timingSafeEqual(presentedHash, hash),
    );

  // Per-device in-process single-flight serializer so two concurrent IDE windows refreshing
  // the same R1 execute sequentially, keeping R2 valid in `prevRefreshTokenHash` within grace.
  const deviceRefreshChains = new Map<string, Promise<void>>();
  const withDeviceRefreshLock = async <T>(
    deviceId: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    const previous = deviceRefreshChains.get(deviceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => current);
    deviceRefreshChains.set(deviceId, tail);
    await previous.catch(() => {});
    try {
      return await work();
    } finally {
      release();
      if (deviceRefreshChains.get(deviceId) === tail) {
        deviceRefreshChains.delete(deviceId);
      }
    }
  };

  const handleTokenRefresh = async (
    req: FastifyRequest,
    reply: FastifyReply,
    expectedUrl: string,
  ) => {
    const input = parseOrReply(BrokerTokenRefreshInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const dpopHeader = extractDpopHeader(req);
    if (!dpopHeader) {
      return reply.code(401).send({
        error: 'DPoP proof header is required',
        code: 'MISSING_DPOP_HEADER',
      });
    }

    let verifiedDpopThumbprint: string;
    try {
      const { allowedOrigins, allowedRelayOrigins } = resolveAllowedDpopOrigins(
        opsSettings,
        services.config,
      );
      const verifiedDpop = await services.brokerCrypto.verifyDpopProof({
        dpopHeader,
        expectedMethod: 'POST',
        expectedUrl,
        allowedOrigins,
        allowedRelayOrigins,
        replayChecker: (jti) =>
          services.budgetEngine.checkAndStoreDpopJti(jti, DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS),
      });
      verifiedDpopThumbprint = verifiedDpop.jwkThumbprint;
    } catch (err) {
      return replyBrokerCryptoError(reply, err);
    }

    return withDeviceRefreshLock(input.deviceId, async () => {
    const device = await services.repo.getEnrolledDevice(input.deviceId);
    if (!device) {
      return reply.code(401).send({
        error: 'Enrolled device not found',
        code: 'DEVICE_NOT_FOUND',
      });
    }

    const sameDeviceKey = services.brokerCrypto.timingSafeEqual(
      verifiedDpopThumbprint,
      device.jwkThumbprint,
    );
    const presentedHash = services.brokerCrypto.hashOpaqueToken(input.refreshToken);
    const matchesCurrent = services.brokerCrypto.timingSafeEqual(
      presentedHash,
      device.refreshTokenHash,
    );
    const matchesPrev =
      device.prevRefreshTokenHash !== null &&
      services.brokerCrypto.timingSafeEqual(presentedHash, device.prevRefreshTokenHash);
    const matchesConsumed = matchesConsumedRefreshHash(device, presentedHash);

    if (!sameDeviceKey) {
      // Wrong device key presenting a current, rotated, or consumed refresh token triggers strict family revocation.
      if ((matchesCurrent || matchesPrev || matchesConsumed) && device.status === 'active') {
        return revokeFamilyAndReplyReuse(req, device, 'refresh_token_reuse_wrong_device_key', reply);
      }
      return reply.code(401).send({
        error: 'DPoP proof JWK thumbprint does not match bound device key',
        code: 'DPOP_THUMBPRINT_MISMATCH',
      });
    }

    const maxDevicesPerUser = Math.min(10, Math.max(1, opsSettings.maxDevicesPerUser ?? 2));
    const refreshTokenTtlDays = Math.min(
      90,
      Math.max(1, opsSettings.brokerRefreshTokenTtlDays ?? 14),
    );
    const nowMs = Date.now();
    const refreshExpired = Date.parse(device.refreshExpiresAt) <= nowMs;
    if (device.status !== 'active' || refreshExpired) {
      if (device.revokeReason === 'idp_only_cutover') {
        return reply.code(403).send({
          error:
            'Platform password auth has been disabled. Please run `agy-connect login` to sign in with corporate SSO.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
      const revokeReason =
        device.status === 'active' && refreshExpired
          ? 'inactivity_expired'
          : (device.revokeReason ?? null);
      return reply.code(401).send({
        error: 'Device enrollment has been revoked or expired. Re-authenticate with agy-connect login.',
        code: 'DEVICE_REVOKED',
        revokeReason,
        maxDevicesPerUser,
        refreshTokenTtlDays,
      });
    }

    let expectedHashForRotation = presentedHash;
    if (!matchesCurrent) {
      if (matchesPrev) {
        if (!isWithinPrevRefreshGrace(device, nowMs)) {
          return revokeFamilyAndReplyReuse(
            req,
            device,
            'refresh_token_reuse_grace_expired',
            reply,
          );
        }
        // Within the 60s grace window for the same DPoP-verified device: rotate from current (R2)
        // to R3 with keepPrevRefreshTokenHash=false so R2 shifts into prevRefreshTokenHash
        // (staying valid for the winning caller) and R1 retires into consumedRefreshTokenHashes.
        expectedHashForRotation = device.refreshTokenHash;
      } else if (matchesConsumed) {
        return revokeFamilyAndReplyReuse(req, device, 'refresh_token_reuse_detected', reply);
      } else {
        return reply.code(401).send({
          error: 'Invalid refresh token',
          code: 'INVALID_REFRESH_TOKEN',
        });
      }
    }

    const user = await services.repo.getUser(device.userId);
    const validated = await validateActiveUserAndCohort(user, services, reply);
    if (!validated) return;

    // Option A zero-gap idp_only cutover: reject broker token refresh for unlinked local-only
    // users once Platform Auth is disabled, prompting clean SSO re-enrollment while preserving
    // all historical spend & budget records.
    const [idpConfig, idpSources] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
    ]);
    const localAuthDisabled =
      services.config.authMode === 'gcp_identity' || idpConfig.bootstrapAdminRetired === true;
    if (localAuthDisabled) {
      const unlinkedLocalOnly = await services.repo.isUserUnlinkedLocalOnly(validated.user.userId);
      if (unlinkedLocalOnly) {
        return reply.code(403).send({
          error:
            'Platform password auth has been disabled. Please run `agy-connect login` to sign in with corporate SSO.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
    }

    // External providers without directory sync or SCIM require a fresh sign-in after 30 days.
    const createdMs = Date.parse(device.createdAt);
    let maxEnrollmentExpiresAtMs: number | null = null;
    if (
      Number.isFinite(createdMs) &&
      (await isExternalUserWithoutAutoOffboarding(services, validated.user, {
        idpConfig,
        idpSources,
      }))
    ) {
      maxEnrollmentExpiresAtMs = createdMs + MAX_UNSYNCED_DEVICE_AGE_DAYS * 86_400_000;
      if (nowMs >= maxEnrollmentExpiresAtMs) {
        return reply.code(401).send({
          error:
            'Your sign-in has reached the 30-day limit for this identity provider. Please sign in again with your company account.',
          code: 'DEVICE_REAUTH_REQUIRED',
        });
      }
    }

    const rawHeaderVersion = req.headers['x-agy-client-version'];
    const headerClientVersion =
      (Array.isArray(rawHeaderVersion) ? rawHeaderVersion[0] : rawHeaderVersion)?.trim() ?? '';
    const nextClientVersion =
      (input.clientVersion?.trim() || headerClientVersion).slice(0, 64) || undefined;

    // Enforce configured minimum client version floor before rotating the refresh token
    const minClientVersion = (opsSettings.minClientVersion ?? '').trim();
    if (minClientVersion && /^\d+\.\d+\.\d+$/.test(minClientVersion)) {
      const effectiveClientVersion = nextClientVersion || device.clientVersion?.trim() || '';
      if (
        !effectiveClientVersion ||
        effectiveClientVersion.toLowerCase() === 'unknown' ||
        compareSemver(effectiveClientVersion, minClientVersion) < 0
      ) {
        reply.header('X-AGY-Min-Client-Version', minClientVersion);
        return reply.code(426).send({
          error: `Client version '${effectiveClientVersion || 'unknown'}' is below the minimum supported version '${minClientVersion}'. Run 'agy-connect update' to upgrade.`,
          code: 'CLIENT_VERSION_UNSUPPORTED',
          minClientVersion,
          minSupportedVersion: minClientVersion,
          clientVersion: effectiveClientVersion || null,
        });
      }
    }

    const newRefreshToken = `rt_${generateOpaqueToken(36)}`;
    const newRefreshTokenHash = services.brokerCrypto.hashOpaqueToken(newRefreshToken);
    const refreshTtlDays = Math.min(90, Math.max(1, opsSettings.brokerRefreshTokenTtlDays ?? 14));
    let nextRefreshExpiresAtMs = nowMs + refreshTtlDays * 86_400_000;
    if (maxEnrollmentExpiresAtMs !== null) {
      nextRefreshExpiresAtMs = Math.min(nextRefreshExpiresAtMs, maxEnrollmentExpiresAtMs);
    }
    const newRefreshExpiresAt = new Date(nextRefreshExpiresAtMs).toISOString();

    let rotated = await services.repo.rotateDeviceRefreshToken(device.deviceId, {
      expectedRefreshTokenHash: expectedHashForRotation,
      newRefreshTokenHash,
      newRefreshExpiresAt,
      keepPrevRefreshTokenHash: false,
      ...(nextClientVersion ? { clientVersion: nextClientVersion } : {}),
    });
    if (!rotated) {
      // Handle cross-replica concurrent same-device refresh race while prev token is within 60s grace.
      const latest = await services.repo.getEnrolledDevice(device.deviceId);
      if (latest && latest.status === 'active') {
        if (
          latest.prevRefreshTokenHash &&
          services.brokerCrypto.timingSafeEqual(presentedHash, latest.prevRefreshTokenHash)
        ) {
          if (!isWithinPrevRefreshGrace(latest, Date.now())) {
            return revokeFamilyAndReplyReuse(
              req,
              latest,
              'refresh_token_reuse_grace_expired',
              reply,
            );
          }
          // Shift winning R2 into prevRefreshTokenHash instead of discarding it.
          rotated = await services.repo.rotateDeviceRefreshToken(latest.deviceId, {
            expectedRefreshTokenHash: latest.refreshTokenHash,
            newRefreshTokenHash,
            newRefreshExpiresAt,
            keepPrevRefreshTokenHash: false,
            ...(nextClientVersion ? { clientVersion: nextClientVersion } : {}),
          });
        } else if (matchesConsumedRefreshHash(latest, presentedHash)) {
          return revokeFamilyAndReplyReuse(req, latest, 'refresh_token_reuse_detected', reply);
        }
      }
      if (!rotated) {
        const revokeReason =
          latest && latest.status === 'active' && Date.parse(latest.refreshExpiresAt) <= Date.now()
            ? 'inactivity_expired'
            : (latest?.revokeReason ?? null);
        return reply.code(401).send({
          error: 'Device enrollment has been revoked or rotated concurrently',
          code: 'DEVICE_REVOKED',
          revokeReason,
          maxDevicesPerUser,
          refreshTokenTtlDays,
        });
      }
    }

    await services.budgetEngine.ensureBrokerJwksInRedis(services.brokerCrypto.getPublicJwks());

    const ttlSeconds = Math.min(3600, Math.max(300, opsSettings.brokerAccessTokenTtlSeconds ?? 900));
    const [accessToken, allowedModels] = await Promise.all([
      services.brokerCrypto.signBrokerAccessToken({
        user: validated.user,
        deviceId: device.deviceId,
        jwkThumbprint: device.jwkThumbprint,
        ttlSeconds,
        cohortExpiresAt: validated.team.expiresAt ?? null,
      }),
      computeEffectiveAllowedModelsForUser(services, validated.user),
    ]);

    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    return {
      deviceId: device.deviceId,
      accessToken,
      refreshToken: newRefreshToken,
      expiresIn: ttlSeconds,
      gatewayUrl: endpoints.gatewayPublicHost,
      otlpEndpoint: endpoints.otlpEndpoint,
      allowedModels,
      copilotSettings: buildBrokerCopilotSettings(opsSettings),
      claudeCodeSettings: buildBrokerClaudeCodeSettings(opsSettings),
      codexSettings: buildBrokerCodexSettings(opsSettings),
    };
    });
  };

  app.post('/api/v1/broker/token', async (req, reply) =>
    handleTokenRefresh(req, reply, '/api/v1/broker/token'),
  );
  app.post('/api/v1/broker/token/refresh', async (req, reply) =>
    handleTokenRefresh(req, reply, '/api/v1/broker/token/refresh'),
  );

  // 7b. CI/CD Workload Identity Federation (WIF) Token Exchange (public; verified via upstream OIDC JWKS)
  app.post('/api/v1/broker/workload-exchange', async (req, reply) => {
    const input = parseOrReply(BrokerWorkloadExchangeInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    const oidcToken = input.oidcToken?.trim() || readCallerBearer(req.headers);
    if (!oidcToken) {
      return reply.code(401).send({
        error: 'Upstream OIDC JWT is required in body.oidcToken or Authorization: Bearer header',
        code: 'MISSING_OIDC_TOKEN',
      });
    }

    const sa = await services.repo.getServiceAccount(input.saId);
    if (!sa) {
      return reply.code(404).send({
        error: `Service account '${input.saId}' not found`,
        code: 'SERVICE_ACCOUNT_NOT_FOUND',
      });
    }
    if (sa.status !== 'active') {
      return reply.code(401).send({
        error: `Service account '${sa.saId}' has been revoked`,
        code: 'SERVICE_ACCOUNT_REVOKED',
      });
    }
    if (sa.expiresAt && Date.parse(sa.expiresAt) <= Date.now()) {
      return reply.code(401).send({
        error: `Service account '${sa.saId}' has expired`,
        code: 'SERVICE_ACCOUNT_EXPIRED',
      });
    }

    const team = await services.repo.getTeam(sa.teamId);
    if (!team || !team.active) {
      return reply.code(403).send({
        error: 'Service account team is inactive',
        code: 'TEAM_INACTIVE',
      });
    }
    if (isCohortExpired(team.expiresAt)) {
      return reply.code(403).send({
        error: 'Service account team cohort has expired',
        code: 'COHORT_EXPIRED',
      });
    }

    const expectedAudience =
      sa.wifAudience?.trim() ||
      resolveControlPlaneOriginForWif(opsSettings, services.config.controlPlaneHost);

    let claims: JWTPayload;
    try {
      claims = await verifyWorkloadUpstreamOidcJwt({
        oidcToken,
        sa,
        expectedAudience,
        fetchImpl: services.oidcFetchImpl ?? fetch,
        skipDnsLookup: services.config.nodeEnv === 'test',
      });
    } catch (err) {
      if (err instanceof BrokerCryptoError) {
        return replyBrokerCryptoError(reply, err);
      }
      return reply.code(401).send({
        error: `Upstream WIF OIDC JWT verification failed: ${err instanceof Error ? err.message : String(err)}`,
        code: 'INVALID_WIF_OIDC_TOKEN',
      });
    }

    const verifiedIss = typeof claims.iss === 'string' ? normalizeIssuerUrl(claims.iss) : '';
    const expectedIss = normalizeIssuerUrl(sa.wifIssuer);
    if (!verifiedIss || verifiedIss !== expectedIss) {
      return reply.code(401).send({
        error: `OIDC token issuer '${verifiedIss || '<missing>'}' does not match configured wifIssuer '${expectedIss}'`,
        code: 'WIF_ISSUER_MISMATCH',
      });
    }

    const verifiedSub = typeof claims.sub === 'string' ? claims.sub.trim() : '';
    if (!verifiedSub || !matchesWifSubjectPattern(verifiedSub, sa.wifSubjectPattern)) {
      return reply.code(403).send({
        error: `OIDC token subject '${verifiedSub || '<missing>'}' does not match wifSubjectPattern '${sa.wifSubjectPattern}'`,
        code: 'WIF_SUBJECT_MISMATCH',
      });
    }

    if (sa.revokedBefore) {
      const revokedBeforeMs = Date.parse(sa.revokedBefore);
      if (Number.isFinite(revokedBeforeMs)) {
        const revokedBeforeSec = Math.floor(revokedBeforeMs / 1000);
        const tokenIatSec =
          typeof claims.iat === 'number' && Number.isFinite(claims.iat) ? claims.iat : null;
        if (tokenIatSec === null || tokenIatSec < revokedBeforeSec) {
          return reply.code(401).send({
            error:
              'Upstream WIF OIDC token was issued before the service account revocation timestamp; mint a fresh OIDC token and retry.',
            code: 'WIF_TOKEN_REVOKED_BEFORE',
          });
        }
      }
    }

    await services.budgetEngine.ensureBrokerJwksInRedis(services.brokerCrypto.getPublicJwks());
    // Do NOT clear `agy:revoked:sa:<saId>` here: after policy narrowing, clearing the boolean
    // tombstone on a fresh exchange would immediately un-revoke still-unexpired stale workload JWTs
    // carrying old wider claims. `syncServiceAccountIdentityToRedis` publishes `revoked_before`.
    await services.budgetEngine.syncServiceAccountIdentityToRedis(sa).catch(() => {});

    const ttlSeconds = Math.min(
      3600,
      Math.max(60, opsSettings.brokerAccessTokenTtlSeconds ?? 900),
    );
    let accessToken: string;
    try {
      accessToken = await signWorkloadBrokerToken({
        services,
        sa,
        ttlSeconds,
        wifIssuer: verifiedIss,
        wifSubject: verifiedSub,
        cohortExpiresAt: team.expiresAt ?? null,
      });
    } catch (err) {
      return replyBrokerCryptoError(reply, err);
    }

    const nowIso = new Date().toISOString();
    await services.repo.touchServiceAccountLastUsed(sa.saId, nowIso);

    await recordAdminAudit(services, req, {
      action: 'service_account.workload_exchange',
      targetType: 'service_account',
      targetId: sa.saId,
      buId: sa.buId,
      actorEmail: `sa:${sa.saId}`,
      actorRole: 'developer',
      authSource: 'wif',
      summary: `Minted short-lived workload token for SA '${sa.name}' (${sa.saId}) via WIF subject '${verifiedSub}'`,
      after: {
        saId: sa.saId,
        orgId: sa.orgId,
        buId: sa.buId,
        teamId: sa.teamId,
        wifIssuer: verifiedIss,
        wifSubject: verifiedSub,
        expiresIn: ttlSeconds,
      },
    });

    const isRelay = await isAuthenticatedBrokerRelay(req, services);
    const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
    reply.header('Cache-Control', 'no-store');
    return {
      accessToken,
      tokenType: 'Bearer',
      expiresIn: ttlSeconds,
      saId: sa.saId,
      orgId: sa.orgId,
      buId: sa.buId,
      teamId: sa.teamId,
      gatewayUrl: endpoints.gatewayPublicHost,
      otlpEndpoint: endpoints.otlpEndpoint,
      allowedCidrs: sa.allowedCidrs,
      allowedModelIds: sa.allowedModelIds,
    };
  });

  // 8. Revoke Device via DPoP Proof OR Authenticated Session (public route with self-enforced auth)
  app.post('/api/v1/broker/revoke', async (req, reply) => {
    const input = parseOrReply(BrokerRevokeInputSchema, req.body ?? {}, reply);
    if (!input) return;

    const device = await services.repo.getEnrolledDevice(input.deviceId);
    if (!device) {
      return reply.code(404).send({
        error: 'Enrolled device not found',
        code: 'DEVICE_NOT_FOUND',
      });
    }

    const dpopHeader = extractDpopHeader(req);
    let actorUser: User | null = null;
    if (dpopHeader) {
      try {
        const opsSettings = await services.repo.getOpsSettings();
        const { allowedOrigins, allowedRelayOrigins } = resolveAllowedDpopOrigins(
          opsSettings,
          services.config,
        );
        await services.brokerCrypto.verifyDpopProof({
          dpopHeader,
          expectedMethod: 'POST',
          expectedUrl: '/api/v1/broker/revoke',
          allowedOrigins,
          allowedRelayOrigins,
          expectedJwkThumbprint: device.jwkThumbprint,
          replayChecker: (jti) =>
            services.budgetEngine.checkAndStoreDpopJti(jti, DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS),
        });
      } catch (err) {
        return replyBrokerCryptoError(reply, err);
      }

      if (input.refreshToken && device.status === 'active') {
        const presentedHash = services.brokerCrypto.hashOpaqueToken(input.refreshToken);
        const matchesCurrent = services.brokerCrypto.timingSafeEqual(
          presentedHash,
          device.refreshTokenHash,
        );
        const matchesPrev =
          device.prevRefreshTokenHash !== null &&
          services.brokerCrypto.timingSafeEqual(presentedHash, device.prevRefreshTokenHash);
        if (!matchesCurrent && !matchesPrev) {
          return reply.code(401).send({
            error: 'Presented refresh token does not match enrolled device',
            code: 'INVALID_REFRESH_TOKEN',
          });
        }
      }
      actorUser = await services.repo.getUser(device.userId);
    } else {
      const authUser = await resolveRequestAuthenticatedUser(req, services);
      if (!authUser) {
        return reply.code(401).send({
          error: 'DPoP proof header or authenticated session is required to revoke a device',
          code: 'UNAUTHENTICATED',
        });
      }
      const authz = await checkDeviceManageAuthorization(authUser, device, services);
      if (!authz.allowed) {
        return reply.code(403).send({
          error: authz.error,
          code: authz.code,
        });
      }
      actorUser = authUser;
    }

    const reason = input.reason?.trim() || (dpopHeader ? 'client_revoked' : 'user_revoked');
    const revokedAt = new Date().toISOString();
    await services.repo.revokeEnrolledDevice(device.deviceId, reason, revokedAt);
    await services.budgetEngine.revokeDeviceInRedis(device.deviceId);

    if (!getAuthenticatedUser(req) && actorUser) {
      setAuthenticatedUser(req, actorUser, 'oidc');
    }
    await recordAdminAudit(services, req, {
      action: 'device.revoked',
      targetType: 'enrolled_device',
      targetId: device.deviceId,
      buId: device.buId ?? null,
      summary: `Revoked enrolled device '${device.deviceName}' (${device.os}/${device.arch}) for '${device.userEmail}' via ${dpopHeader ? 'DPoP client' : 'authenticated session'} (${reason})`,
      before: {
        status: device.status,
        userId: device.userId,
        userEmail: device.userEmail,
        deviceName: device.deviceName,
      },
      after: {
        status: 'revoked',
        revokedAt,
        revokeReason: reason,
        authMethod: dpopHeader ? 'dpop' : 'session',
      },
    });

    return {
      revoked: true,
      deviceId: device.deviceId,
    };
  });

  // Shared ES256 `agy_bt_` + RFC 9449 DPoP (`ath`/`jkt`/`jti`) authenticator for `/broker/me/*`
  const authenticateBrokerDpopMeRequest = async (
    req: FastifyRequest,
    reply: FastifyReply,
    opts: {
      expectedMethod: 'GET' | 'POST';
      expectedUrl: string;
      rateLimitPrefix: string;
      rateLimitMax: number;
      rateLimitMessage: string;
    },
  ): Promise<{ user: User; team: Team; device: EnrolledDeviceRecord; opsSettings: OpsSettings } | null> => {
    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
      return null;
    }

    const brokerToken = await extractBrokerAccessToken(req, services);
    if (!brokerToken) {
      reply.code(401).send({
        error: 'Broker access token (agy_bt_...) is required',
        code: 'MISSING_BROKER_TOKEN',
      });
      return null;
    }

    const dpopHeader = extractDpopHeader(req);
    if (!dpopHeader) {
      reply.code(401).send({
        error: 'DPoP proof header is required',
        code: 'MISSING_DPOP_HEADER',
      });
      return null;
    }

    let verifiedToken: BrokerAccessTokenClaims;
    try {
      verifiedToken = await services.brokerCrypto.verifyBrokerAccessToken(brokerToken);
    } catch (err) {
      replyBrokerCryptoError(reply, err);
      return null;
    }

    const rateLimiter = getAppRateLimiter(app);
    if (rateLimiter) {
      const rl = await rateLimiter.consume(
        `${opts.rateLimitPrefix}:${verifiedToken.did}`,
        opts.rateLimitMax,
        60,
      );
      if (!rl.allowed) {
        sendRateLimitedReply(reply, rl, opts.rateLimitMessage);
        return null;
      }
    }

    let verifiedDpop: VerifiedDpopProof;
    try {
      const { allowedOrigins, allowedRelayOrigins } = resolveAllowedDpopOrigins(
        opsSettings,
        services.config,
      );
      verifiedDpop = await services.brokerCrypto.verifyDpopProof({
        dpopHeader,
        expectedMethod: opts.expectedMethod,
        expectedUrl: opts.expectedUrl,
        allowedOrigins,
        allowedRelayOrigins,
        expectedJwkThumbprint: verifiedToken.cnf.jkt,
        expectedAccessToken: brokerToken,
        replayChecker: (jti) =>
          services.budgetEngine.checkAndStoreDpopJti(jti, DEFAULT_DPOP_JTI_REPLAY_TTL_SECONDS),
      });
    } catch (err) {
      replyBrokerCryptoError(reply, err);
      return null;
    }

    if (!services.brokerCrypto.timingSafeEqual(verifiedDpop.jwkThumbprint, verifiedToken.cnf.jkt)) {
      reply.code(401).send({
        error: 'DPoP proof JWK thumbprint does not match bound access token cnf.jkt',
        code: 'DPOP_THUMBPRINT_MISMATCH',
      });
      return null;
    }

    const device = await services.repo.getEnrolledDevice(verifiedToken.did);
    if (
      !device ||
      device.userId !== verifiedToken.sub ||
      device.status !== 'active' ||
      Date.parse(device.refreshExpiresAt) <= Date.now() ||
      !services.brokerCrypto.timingSafeEqual(device.jwkThumbprint, verifiedToken.cnf.jkt)
    ) {
      reply.code(401).send({
        error: 'Device enrollment has been revoked or expired. Re-authenticate with agy-connect login.',
        code: 'DEVICE_REVOKED',
      });
      return null;
    }

    const user = await services.repo.getUser(verifiedToken.sub);
    const validated = await validateActiveUserAndCohort(user, services, reply);
    if (!validated) return null;

    return {
      user: validated.user,
      team: validated.team,
      device,
      opsSettings,
    };
  };

  // 8b. Strict Self-Only Personal Usage Summary (ES256 agy_bt_ + RFC 9449 DPoP ath/jkt/jti)
  // Always scoped strictly to verifiedToken.sub; ignores any userId/email query params or IAP SA identity.
  app.get<{ Querystring: { details?: string | string[]; teamId?: string | string[] } }>(
    '/api/v1/broker/me/usage',
    async (req, reply) => {
      const authCtx = await authenticateBrokerDpopMeRequest(req, reply, {
        expectedMethod: 'GET',
        expectedUrl: '/api/v1/broker/me/usage',
        rateLimitPrefix: 'broker-me-usage-dev',
        rateLimitMax: 60,
        rateLimitMessage:
          'Too many personal usage polling requests from this device. Please slow down.',
      });
      if (!authCtx) return;

      const rawDetails = Array.isArray(req.query.details) ? req.query.details[0] : req.query.details;
      const normalizedDetails = (rawDetails ?? '').trim().toLowerCase();
      const includeDetails = normalizedDetails === '1' || normalizedDetails === 'true';
      const requestedTeamId = readRequestedProjectTeamId({
        headerValue: req.headers[PROJECT_TEAM_ID_HEADER.toLowerCase()],
        queryValue: req.query.teamId,
      });

      const isRelay = await isAuthenticatedBrokerRelay(req, services);
      const usagePromise = buildBrokerPersonalUsage(services, authCtx.user, authCtx.device.deviceId, {
        isRelay,
        includeDetails,
        requestedTeamId,
      });

      let telemetryHealthPromise: Promise<PortalTelemetryHealth>;
      if (!includeDetails) {
        telemetryHealthPromise = Promise.resolve({ ...EMPTY_PORTAL_TELEMETRY_HEALTH });
      } else if (services.bqTelemetry.isToolUsageEnabled) {
        const since30dDayIso = getUtcDayStartDaysAgoIso(new Date(), 30);
        telemetryHealthPromise = services.bqTelemetry
          .getPersonalTelemetryHealth(authCtx.user.userId, since30dDayIso, {
            orgId: authCtx.user.orgId,
            buId: authCtx.user.buId,
            teamId: authCtx.user.teamId,
          })
          .catch(() => ({ ...EMPTY_PORTAL_TELEMETRY_HEALTH }));
      } else if (services.bqTelemetry.isFinOpsEnabled) {
        telemetryHealthPromise = Promise.resolve({ ...EMPTY_PORTAL_TELEMETRY_HEALTH });
      } else {
        const since30dDayIso = getUtcDayStartDaysAgoIso(new Date(), 30);
        const tz = normalizeTimeZone(authCtx.opsSettings.defaultResetTimezone);
        telemetryHealthPromise = services.repo
          .getPersonalDeepDive(authCtx.user.userId, since30dDayIso, undefined, tz)
          .then((d) => d.telemetryHealth)
          .catch(() => ({ ...EMPTY_PORTAL_TELEMETRY_HEALTH }));
      }

      const [usage, telemetryHealth, catalogModels, recentUserTopUps] = await Promise.all([
        usagePromise,
        telemetryHealthPromise,
        services.repo.listModels(),
        services.repo.listTopUpRequestsForUserOrSupporter(authCtx.user.userId, 20).catch(() => []),
      ]);

      const nowMs = Date.now();
      const cutoff24hMs = nowMs - 24 * 60 * 60 * 1000;
      const activityMsOf = (r: (typeof recentUserTopUps)[number]): number => {
        const decidedMs = r.decidedAt ? Date.parse(r.decidedAt) : Number.NaN;
        const createdMs = Date.parse(r.createdAt);
        return Math.max(
          Number.isFinite(decidedMs) ? decidedMs : 0,
          Number.isFinite(createdMs) ? createdMs : 0,
        );
      };
      const eligibleTopUps = recentUserTopUps
        .filter((r) => r.status === 'pending' || activityMsOf(r) >= cutoff24hMs)
        .sort((a, b) => {
          const diff = activityMsOf(b) - activityMsOf(a);
          if (diff !== 0) return diff;
          if (a.status === 'pending' && b.status !== 'pending') return -1;
          if (b.status === 'pending' && a.status !== 'pending') return 1;
          return Date.parse(b.createdAt) - Date.parse(a.createdAt);
        });
      const latestRaw = eligibleTopUps[0] ?? null;
      const isOwnLatestTopUp = latestRaw?.requesterUserId === authCtx.user.userId;
      const latestTopUpRequest: BrokerLatestTopUpRequest | null = latestRaw
        ? {
            requestId: latestRaw.requestId,
            scopeType: latestRaw.scopeType,
            scopeId: latestRaw.scopeId,
            scopeName: latestRaw.scopeName || null,
            status: latestRaw.status,
            requestedUsd: latestRaw.requestedUsd,
            approvedUsd: latestRaw.approvedUsd ?? null,
            durationDays: latestRaw.durationDays,
            targetPeriod:
              latestRaw.targetPeriod ?? (latestRaw.scopeType === 'user' ? 'daily' : 'monthly'),
            createdAt: latestRaw.createdAt,
            decidedAt: latestRaw.decidedAt ?? null,
            expiresAt: latestRaw.expiresAt ?? null,
            approverName: latestRaw.approverName ?? null,
            approverEmail: isOwnLatestTopUp ? (latestRaw.approverEmail ?? null) : null,
            decisionNote: isOwnLatestTopUp ? (latestRaw.decisionNote ?? null) : null,
            requesterCount: Math.max(1, latestRaw.requesterCount ?? 1),
          }
        : null;

      let limitingScope: EnforcementScope | null = null;
      let limitingTeamId: string | null = null;
      let limitingTeamName: string | null = null;
      const activeTeamId = usage.selectedTeamId ?? authCtx.user.teamId;
      const activeTeamName =
        usage.sharedPoolNotice?.scope === 'team' && usage.sharedPoolNotice.scopeName
          ? usage.sharedPoolNotice.scopeName
          : (usage.selectedTeamName ?? usage.user.teamName);
      const pickLimitingForState = (state: 'blocked' | 'downgraded'): boolean => {
        if (usage.limits.daily.status === state) {
          limitingScope = 'user_daily';
          return true;
        }
        if (usage.limits.monthly.status === state) {
          limitingScope = 'user_monthly';
          return true;
        }
        if (usage.sharedPoolNotice?.state === state) {
          if (usage.sharedPoolNotice.scope === 'team') {
            limitingScope = 'team_monthly';
            limitingTeamId = activeTeamId;
            limitingTeamName = activeTeamName;
          } else if (usage.sharedPoolNotice.scope === 'bu') {
            limitingScope = 'bu_monthly';
          } else {
            limitingScope = 'org_monthly';
          }
          return true;
        }
        if (usage.limits.teamMonthly.status === state) {
          limitingScope = 'team_monthly';
          limitingTeamId = activeTeamId;
          limitingTeamName = activeTeamName;
          return true;
        }
        if (usage.limits.buMonthly.status === state) {
          limitingScope = 'bu_monthly';
          return true;
        }
        return false;
      };
      if (!pickLimitingForState('blocked')) {
        pickLimitingForState('downgraded');
      }

      const sharedPoolNotice =
        usage.sharedPoolNotice?.scope === 'team'
          ? {
              ...usage.sharedPoolNotice,
              teamId: activeTeamId,
              teamName: activeTeamName,
            }
          : usage.sharedPoolNotice;

      const modelPricing: Record<string, BrokerModelPricingEntry> = {};
      for (const m of catalogModels) {
        if (!m.enabled) continue;
        modelPricing[m.modelId] = {
          inputUsdPer1m: m.inputUsdPer1m,
          outputUsdPer1m: m.outputUsdPer1m,
          cachedInputUsdPer1m: m.cachedInputUsdPer1m,
          thinkingOutputUsdPer1m: m.thinkingOutputUsdPer1m,
          cacheWriteUsdPer1m: m.cacheWriteUsdPer1m ?? null,
          cacheWriteEffectiveAt: m.cacheWriteEffectiveAt ?? null,
          longContextThreshold: m.longContextThreshold,
          longContextMultiplier: m.longContextMultiplier,
        };
      }

      reply.header('Cache-Control', 'no-store');
      return {
        ...usage,
        sharedPoolNotice,
        latestTopUpRequest,
        limitingScope,
        limitingTeamId,
        limitingTeamName,
        telemetryHealth,
        copilotSettings: buildBrokerCopilotSettings(authCtx.opsSettings),
        claudeCodeSettings: buildBrokerClaudeCodeSettings(authCtx.opsSettings),
        codexSettings: buildBrokerCodexSettings(authCtx.opsSettings),
        modelPricing,
      };
    },
  );

  // 8c. Native Broker Top-Up Request (ES256 agy_bt_ + RFC 9449 DPoP ath/jkt/jti)
  app.post('/api/v1/broker/me/topups', async (req, reply) => {
    const authCtx = await authenticateBrokerDpopMeRequest(req, reply, {
      expectedMethod: 'POST',
      expectedUrl: '/api/v1/broker/me/topups',
      rateLimitPrefix: 'broker-me-topups-dev',
      rateLimitMax: 15,
      rateLimitMessage:
        'Too many top-up requests from this device. Please wait before submitting another.',
    });
    if (!authCtx) return;

    const { user, device } = authCtx;
    if (user.role === 'finops_viewer' || user.role === 'security_auditor') {
      return reply.code(403).send({
        error: 'Read-only roles cannot submit budget top-up requests',
        code: 'FORBIDDEN_ROLE',
      });
    }

    const input = parseOrReply(BrokerTopUpRequestSchema, req.body ?? {}, reply);
    if (!input) return;

    const scopeType = input.scopeType;
    const scopeId =
      input.scopeId?.trim() ||
      (scopeType === 'team' && input.teamId?.trim() ? input.teamId.trim() : '') ||
      (scopeType === 'user' ? user.userId : scopeType === 'team' ? user.teamId : user.buId);

    if (user.role === 'developer') {
      if (scopeType === 'user' && scopeId !== user.userId) {
        return reply.code(403).send({
          error: 'Developers can only request personal top-ups for their own account',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      if (scopeType === 'team' && !(await isUserMemberOfTeam(services, user, scopeId))) {
        return reply.code(403).send({
          error: 'Developers can only request team top-ups for teams they belong to',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
      if (scopeType === 'bu' && scopeId !== user.buId) {
        return reply.code(403).send({
          error: 'Developers can only request BU top-ups for their own business unit',
          code: 'FORBIDDEN_USER_SCOPE',
        });
      }
    } else if (user.role === 'team_manager') {
      if (scopeType === 'bu') {
        return reply.code(403).send({
          error: 'Team managers can only request top-ups for their own team or team members',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (scopeType === 'team' && !(await isUserMemberOfTeam(services, user, scopeId))) {
        return reply.code(403).send({
          error: 'Team managers can only request team top-ups for teams they belong to',
          code: 'FORBIDDEN_TEAM_SCOPE',
        });
      }
      if (scopeType === 'user') {
        const targetUser = await services.repo.getUser(scopeId);
        if (!targetUser || targetUser.teamId !== user.teamId) {
          return reply.code(403).send({
            error: 'Team managers can only request personal top-ups for members of their own team',
            code: 'FORBIDDEN_TEAM_SCOPE',
          });
        }
      }
    } else if (user.role === 'bu_admin') {
      if (scopeType === 'bu' && scopeId !== user.buId) {
        return reply.code(403).send({
          error: 'BU admins can only request business unit top-ups for their own business unit',
          code: 'FORBIDDEN_BU_SCOPE',
        });
      }
      if (scopeType === 'team') {
        const targetTeam = await services.repo.getTeam(scopeId);
        if (!targetTeam || targetTeam.buId !== user.buId) {
          return reply.code(403).send({
            error: 'BU admins can only request team top-ups for teams within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
      if (scopeType === 'user') {
        const targetUser = await services.repo.getUser(scopeId);
        if (!targetUser || targetUser.buId !== user.buId) {
          return reply.code(403).send({
            error: 'BU admins can only request personal top-ups for users within their own business unit',
            code: 'FORBIDDEN_BU_SCOPE',
          });
        }
      }
    }

    const policy = await services.repo.getBudgetPolicy(scopeType, scopeId);
    if (!policy) {
      return reply.code(404).send({
        error: `Budget policy for ${scopeType}:${scopeId} not found`,
        code: 'SCOPE_NOT_FOUND',
      });
    }

    const targetPeriod = input.targetPeriod ?? (scopeType === 'user' ? 'daily' : 'monthly');

    // Policy-driven Auto-Approve parity with POST /api/v1/topups
    const opsSettings = await services.repo.getOpsSettings();
    const autoApproveMaxUsd = opsSettings.topupAutoApproveMaxUsd ?? 0;
    const hasMonthlyCap = !Boolean(policy.monthlyUncapped);
    const totalRequestedUsd = computeAutoApproveTotalUsd(
      input.requestedUsd,
      input.durationDays,
      policy,
      targetPeriod,
    );
    if (
      autoApproveMaxUsd > 0 &&
      scopeType === 'user' &&
      totalRequestedUsd <= autoApproveMaxUsd
    ) {
      const now = new Date();
      const nowIso = now.toISOString();
      const monthStartIso = getMonthStartIsoInTz(
        now,
        normalizeTimeZone(opsSettings.defaultResetTimezone),
        normalizeBillingCycleStartDay(opsSettings.billingCycleStartDay),
      );
      const targetLockKey = `${scopeType}:${scopeId}`;
      const autoResult = await withAutoApproveTargetLock(targetLockKey, async () =>
        services.repo.withTransaction(async () => {
          await services.repo.lockBudgetPolicyScope(scopeType, scopeId);
          const alreadyAutoApprovedThisMonth = await services.repo.hasAutoApprovedTopUpInPeriod({
            userId: scopeId,
            sinceIso: monthStartIso,
            scopeType,
          });
          if (alreadyAutoApprovedThisMonth) {
            return null;
          }
          const expiresAt = computeAutoApproveExpiresAt(
            now,
            input.durationDays,
            opsSettings.defaultResetTimezone,
            opsSettings.billingCycleStartDay,
          );
          const autoDecisionNote =
            targetPeriod === 'daily' && !hasMonthlyCap
              ? `Auto-approved by policy:auto_approve ($${input.requestedUsd.toFixed(2)}/day x ${input.durationDays} ${input.durationDays === 1 ? 'day' : 'days'} = $${totalRequestedUsd.toFixed(2)} total <= $${autoApproveMaxUsd.toFixed(2)} USD monthly self-serve limit)`
              : `Auto-approved by policy:auto_approve ($${totalRequestedUsd.toFixed(2)} total <= $${autoApproveMaxUsd.toFixed(2)} USD monthly self-serve limit)`;
          const autoCreated = await services.repo.createTopUpRequest({
            requesterUserId: user.userId,
            scopeType,
            scopeId,
            requestedUsd: input.requestedUsd,
            durationDays: input.durationDays,
            targetPeriod,
            justification: input.justification,
            status: 'approved',
            approverEmail: 'policy:auto_approve',
            decisionNote: autoDecisionNote,
            decidedAt: nowIso,
            expiresAt,
            createdAt: nowIso,
          });
          const creditedPolicy = await services.repo.applyTopUpToPolicy(
            scopeType,
            scopeId,
            input.requestedUsd,
            expiresAt,
            'policy:auto_approve',
            autoCreated.requestId,
          );
          return { created: autoCreated, updatedPolicy: creditedPolicy };
        }),
      );

      if (autoResult) {
        if (autoResult.updatedPolicy) {
          await services.budgetEngine.syncPolicyToRedis(autoResult.updatedPolicy);
        }
        setAuthenticatedUser(req, user, 'oidc');
        await recordAdminAudit(services, req, {
          action: 'topup.auto_approved',
          targetType: autoResult.created.scopeType,
          targetId: autoResult.created.scopeId,
          summary: `Auto-approved $${autoResult.created.requestedUsd} user top-up (${autoResult.created.requestId}) via broker device '${device.deviceName}' under $${autoApproveMaxUsd.toFixed(2)} policy ceiling`,
          after: {
            requestId: autoResult.created.requestId,
            deviceId: device.deviceId,
            requestedUsd: autoResult.created.requestedUsd,
            durationDays: autoResult.created.durationDays,
            decidedBy: 'policy:auto_approve',
            expiresAt: autoResult.created.expiresAt,
            topupAutoApproveMaxUsd: autoApproveMaxUsd,
          },
        });
        void dispatchTopUpWebhookNotification({
          services,
          log: req.log,
          event: 'auto_approved',
          scopeLabel: `${autoResult.created.scopeType}:${autoResult.created.scopeName || autoResult.created.scopeId}`,
          amountUsd: autoResult.created.requestedUsd,
          durationDays: autoResult.created.durationDays,
          actorLabel: 'policy:auto_approve',
          requesterLabel: `${user.displayName} (${user.email})`,
          note: autoResult.created.justification,
          expiresAt: autoResult.created.expiresAt,
          requestId: autoResult.created.requestId,
        });
        reply.header('Cache-Control', 'no-store');
        return reply.code(201).send({
          ...autoResult.created,
          decidedBy: 'policy:auto_approve',
          autoApproved: true,
          policy: autoResult.updatedPolicy,
        });
      }
    }

    const nowIso = new Date().toISOString();
    const pendingLockKey = `${scopeType}:${scopeId}`;
    const submitOutcome = await withAutoApproveTargetLock(pendingLockKey, async () =>
      services.repo.withTransaction(async () => {
        await services.repo.lockBudgetPolicyScope(scopeType, scopeId);
        const existingPending = await services.repo.findPendingTopUpRequest(scopeType, scopeId);
        if (
          existingPending &&
          (scopeType !== 'user' || existingPending.requesterUserId === user.userId)
        ) {
          const joinedReq = await services.repo.addTopUpRequestSupporter(
            existingPending.requestId,
            user.userId,
          );
          if (joinedReq) {
            return { joined: true as const, request: joinedReq };
          }
        }

        const initialRouting = await resolveNearestTopUpApproverStage(
          services,
          {
            status: 'pending',
            requesterUserId: user.userId,
            scopeType,
            scopeId,
            requestedUsd: input.requestedUsd,
          },
          opsSettings,
        );

        const createdReq = await services.repo.createTopUpRequest({
          requesterUserId: user.userId,
          scopeType,
          scopeId,
          requestedUsd: input.requestedUsd,
          durationDays: input.durationDays,
          targetPeriod,
          justification: input.justification,
          escalationStage: initialRouting.stage,
          lastEscalatedAt: nowIso,
          createdAt: nowIso,
          status: 'pending',
        });
        return { joined: false as const, request: createdReq, initialRouting };
      }),
    );

    if (submitOutcome.joined) {
      reply.header('Cache-Control', 'no-store');
      return reply
        .code(200)
        .send(formatJoinedTopUpResponse(submitOutcome.request, user.userId, false));
    }

    const { request: created, initialRouting } = submitOutcome;

    setAuthenticatedUser(req, user, 'oidc');
    await recordAdminAudit(services, req, {
      action: 'topup.broker_request',
      targetType: created.scopeType,
      targetId: created.scopeId,
      summary: `Submitted +$${created.requestedUsd.toFixed(2)} (${created.durationDays}d) top-up request via broker device '${device.deviceName}' for ${created.scopeType}:${created.scopeName || created.scopeId}`,
      after: {
        requestId: created.requestId,
        deviceId: device.deviceId,
        scopeType: created.scopeType,
        scopeId: created.scopeId,
        requestedUsd: created.requestedUsd,
        durationDays: created.durationDays,
        justification: created.justification,
      },
    });

    void dispatchTopUpWebhookNotification({
      services,
      log: req.log,
      event: 'created',
      scopeLabel: `${created.scopeType}:${created.scopeName || created.scopeId}`,
      amountUsd: created.requestedUsd,
      durationDays: created.durationDays,
      actorLabel: `${user.displayName} (${user.email})`,
      extraEmailRecipients: initialRouting.emails,
      request: created,
      note: created.justification,
      requestId: created.requestId,
    });

    reply.header('Cache-Control', 'no-store');
    return reply.code(201).send(created);
  });

  // 9. Server-Paginated Enrolled Device Inventory (strictly RBAC-scoped)
  app.get('/api/v1/broker/devices', async (req, reply) => {
    const query = parseOrReply(DevicesQuerySchema, req.query ?? {}, reply);
    if (!query) return;

    const authUser = getAuthenticatedUser(req);
    let effectiveBuId = query.buId || undefined;
    let effectiveTeamId = query.teamId || undefined;
    let effectiveUserId = query.userId || undefined;

    if (authUser) {
      if (
        authUser.role !== 'org_admin' &&
        authUser.role !== 'bu_admin' &&
        authUser.role !== 'team_manager'
      ) {
        return reply.code(403).send({
          error:
            'Only organization admins, BU admins, and team managers can view the enrolled device inventory',
          code: 'FORBIDDEN_ROLE',
        });
      }
      if (authUser.role === 'team_manager') {
        effectiveBuId = undefined;
        effectiveTeamId = authUser.teamId;
      } else if (authUser.role === 'bu_admin') {
        effectiveBuId = authUser.buId;
      }
    }

    const result = await services.repo.listEnrolledDevices({
      status: query.status,
      buId: effectiveBuId,
      teamId: effectiveTeamId,
      userId: effectiveUserId,
      search: query.search,
      page: query.page,
      pageSize: query.pageSize,
    });

    const response: PaginatedDevicesResponse = {
      generatedAt: new Date().toISOString(),
      ...result,
    };
    return response;
  });

  // 10. Revoke Single Enrolled Device (strict RBAC anti-escalation + Redis instant block + audit log)
  app.delete<{
    Params: { deviceId: string };
    Querystring: { reason?: string };
  }>('/api/v1/broker/devices/:deviceId', async (req, reply) => {
    const device = await services.repo.getEnrolledDevice(req.params.deviceId);
    if (!device) {
      return reply.code(404).send({
        error: 'Enrolled device not found',
        code: 'DEVICE_NOT_FOUND',
      });
    }

    const authUser = getAuthenticatedUser(req);
    if (authUser) {
      const authz = await checkDeviceManageAuthorization(authUser, device, services);
      if (!authz.allowed) {
        return reply.code(403).send({
          error: authz.error,
          code: authz.code,
        });
      }
    }

    const bodyReason =
      req.body && typeof req.body === 'object' && 'reason' in req.body
        ? String((req.body as { reason?: unknown }).reason ?? '').trim()
        : '';
    const queryReason = req.query.reason?.trim() ?? '';
    const reason =
      queryReason ||
      bodyReason ||
      (authUser && authUser.userId === device.userId ? 'user_revoked' : 'admin_revoked');

    const revokedAt = new Date().toISOString();
    const updated = await services.repo.revokeEnrolledDevice(device.deviceId, reason, revokedAt);
    await services.budgetEngine.revokeDeviceInRedis(device.deviceId);

    await recordAdminAudit(services, req, {
      action: 'device.revoked',
      targetType: 'enrolled_device',
      targetId: device.deviceId,
      buId: device.buId ?? null,
      summary: `Revoked enrolled device '${device.deviceName}' (${device.os}/${device.arch}) for '${device.userEmail}' (${reason})`,
      before: {
        status: device.status,
        userId: device.userId,
        userEmail: device.userEmail,
        deviceName: device.deviceName,
      },
      after: {
        status: updated?.status ?? 'revoked',
        revokedAt: updated?.revokedAt ?? revokedAt,
        revokeReason: updated?.revokeReason ?? reason,
      },
    });

    return {
      revoked: true,
      deviceId: device.deviceId,
      revokedAt: updated?.revokedAt ?? revokedAt,
    };
  });
}
