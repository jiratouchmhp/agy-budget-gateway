import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  createLocalJWKSet,
  decodeJwt,
  jwtVerify,
  type JSONWebKeySet,
  type JWTPayload,
} from 'jose';
import {
  CreatePartnerFederationInputSchema,
  DEFAULT_DOWNGRADE_MAP,
  PartnerHandoffInputSchema,
  PartnerTestConnectionInputSchema,
  UpdatePartnerFederationInputSchema,
  isSafeHttpsIssuerUrl,
  type PartnerFederationConfig,
  type PartnerHandoffDownloads,
  type PartnerHandoffResponse,
  type Team,
  type User,
} from '@agy/shared';
import { resolveEffectiveExtensionPublisherId, type AppConfig } from '../config.js';
import { BrokerCryptoError, generateOpaqueToken } from '../services/brokerCrypto.js';
import {
  MIN_PARTNER_HMAC_SECRET_BYTES,
  PARTNER_SECRET_ENV_PREFIXES,
  isAllowedPartnerSecretEnvVar,
  isPartnerSecretInJsonMap,
  resolvePartnerHmacSecretWithSource,
  runPartnerLiveConnectionTest,
} from '../services/idpLiveTest.js';
import { buildSessionCookieHeader, createSessionToken } from '../services/sessionAuth.js';
import {
  assertSafePublicHttpsUrlWithDns,
  safeFetchPublicHttps,
} from '../services/ssrfGuard.js';
import {
  buildEnrollmentDeepLinks,
  isAuthenticatedBrokerRelay,
  isCohortExpired,
  parseOrReply,
  recordAdminAudit,
  resolvePublicEndpoints,
  type AppServices,
} from './context.js';

const PARTNER_ASSERTION_MAX_TTL_SECONDS = 300;
const PARTNER_ASSERTION_CLOCK_SKEW_SECONDS = 60;
const PARTNER_BOOTSTRAP_TTL_MS = 5 * 60 * 1000; // 5 minutes
const PARTNER_SSO_CODE_TTL_MS = 60 * 1000; // 60 seconds single-use browser SSO code
const PARTNER_JWKS_TIMEOUT_MS = 8_000;
const PARTNER_JWKS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const PARTNER_JWKS_CACHE_MAX_ENTRIES = 64;
const SAFE_ENROLLMENT_ID_REGEX = /^[A-Za-z0-9._-]{4,128}$/;

type PartnerFetchFn = NonNullable<AppServices['oidcFetchImpl']>;
type CachedPartnerJwks = {
  jwks: ReturnType<typeof createLocalJWKSet>;
  expiresAtMs: number;
};

const partnerJwksCachesByFetch = new WeakMap<PartnerFetchFn, Map<string, CachedPartnerJwks>>();

function getPartnerJwksCache(fetchImpl: PartnerFetchFn): Map<string, CachedPartnerJwks> {
  let map = partnerJwksCachesByFetch.get(fetchImpl);
  if (!map) {
    map = new Map<string, CachedPartnerJwks>();
    partnerJwksCachesByFetch.set(fetchImpl, map);
  }
  return map;
}

async function getCachedPartnerJwks(
  jwksUrl: string,
  customFetchImpl: PartnerFetchFn | undefined,
  options: { forceRefresh?: boolean; skipDnsLookup?: boolean } = {},
): Promise<{ jwks: ReturnType<typeof createLocalJWKSet>; fromCache: boolean }> {
  const cache = getPartnerJwksCache(customFetchImpl ?? fetch);
  const nowMs = Date.now();
  if (!options.forceRefresh) {
    const existing = cache.get(jwksUrl);
    if (existing && nowMs < existing.expiresAtMs) {
      cache.delete(jwksUrl);
      cache.set(jwksUrl, existing);
      return { jwks: existing.jwks, fromCache: true };
    }
  }
  const jwksRes = await safeFetchPublicHttps(
    jwksUrl,
    { method: 'GET' },
    {
      fetchImpl: customFetchImpl,
      skipDnsLookup: options.skipDnsLookup,
      timeoutMs: PARTNER_JWKS_TIMEOUT_MS,
      maxBytes: 1024 * 1024,
      label: 'Partner JWKS URL',
    },
  );
  if (!jwksRes.ok) {
    throw new PartnerAuthError(
      `Failed to fetch partner JWKS (HTTP ${jwksRes.status})`,
      'PARTNER_JWKS_UNAVAILABLE',
      502,
    );
  }
  const jwksDoc = (await jwksRes.json()) as JSONWebKeySet;
  const localJwks = createLocalJWKSet(jwksDoc);
  if (cache.has(jwksUrl)) {
    cache.delete(jwksUrl);
  } else if (cache.size >= PARTNER_JWKS_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of cache) {
      if (entry.expiresAtMs <= nowMs) cache.delete(k);
      if (cache.size < PARTNER_JWKS_CACHE_MAX_ENTRIES) break;
    }
    while (cache.size >= PARTNER_JWKS_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(jwksUrl, { jwks: localJwks, expiresAtMs: nowMs + PARTNER_JWKS_CACHE_TTL_MS });
  return { jwks: localJwks, fromCache: false };
}

const ASYMMETRIC_JWT_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
  'EdDSA',
];
const HMAC_JWT_ALGORITHMS = ['HS256', 'HS384', 'HS512'];

export class PartnerAuthError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code: string, statusCode = 401) {
    super(message);
    this.name = 'PartnerAuthError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface VerifiedPartnerAssertion {
  partner: PartnerFederationConfig;
  jti: string;
  iat: number;
  exp: number;
  citizenIdHash: string;
  email: string;
  displayName: string;
  claimTeamId: string | null;
}

function isSecureCookieRequest(req: FastifyRequest, nodeEnv: string): boolean {
  if (nodeEnv === 'production') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function extractBearerToken(req: FastifyRequest): string {
  const raw = req.headers.authorization;
  const header = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  return header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
}

function validatePartnerSecretEnvVarForConfig(
  secretEnvVar: string,
  config: Pick<AppConfig, 'partnerHmacSecretsJson'>,
): { ok: true } | { ok: false; code: string; message: string } {
  const key = secretEnvVar.trim();
  if (!key) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'secretEnvVar is required when verificationMethod is hmac_secret',
    };
  }
  const inJsonMap = isPartnerSecretInJsonMap(key, config.partnerHmacSecretsJson);
  if (!inJsonMap && !isAllowedPartnerSecretEnvVar(key)) {
    return {
      ok: false,
      code: 'INVALID_SECRET_ENV_VAR',
      message: `Partner secretEnvVar '${key}' is disallowed; store it in PARTNER_HMAC_SECRETS_JSON or use one of the allowed prefixes: ${PARTNER_SECRET_ENV_PREFIXES.join(', ')}`,
    };
  }
  const resolved = resolvePartnerHmacSecretWithSource(key, config.partnerHmacSecretsJson);
  if (!resolved.ok && (resolved.reason === 'too_short' || resolved.reason === 'placeholder')) {
    return {
      ok: false,
      code: 'PARTNER_SECRET_WEAK',
      message:
        resolved.reason === 'too_short'
          ? `Partner HMAC secret '${key}' must be at least ${MIN_PARTNER_HMAC_SECRET_BYTES} bytes`
          : `Partner HMAC secret '${key}' contains a placeholder value`,
    };
  }
  return { ok: true };
}

function validatePublicKeyPem(pem: string): crypto.KeyObject {
  try {
    return crypto.createPublicKey(pem);
  } catch (err) {
    throw new PartnerAuthError(
      `Invalid partner publicKeyPem: ${err instanceof Error ? err.message : String(err)}`,
      'INVALID_PUBLIC_KEY_PEM',
      400,
    );
  }
}

function extractNonEmptyClaimString(payload: JWTPayload, claimName: string): string {
  const raw = payload[claimName];
  if (typeof raw === 'string') return raw.trim();
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  return '';
}

function deriveCitizenDisplayName(payload: JWTPayload, citizenIdHash: string): string {
  const directName =
    extractNonEmptyClaimString(payload, 'name') ||
    extractNonEmptyClaimString(payload, 'display_name');
  if (directName.length >= 2) {
    return directName.slice(0, 120);
  }
  const given = extractNonEmptyClaimString(payload, 'given_name');
  const family = extractNonEmptyClaimString(payload, 'family_name');
  const combined = `${given} ${family}`.trim();
  if (combined.length >= 2) {
    return combined.slice(0, 120);
  }
  return `Citizen ${citizenIdHash.slice(0, 8)}`;
}

async function resolvePartnerConfigForAssertion(
  assertionJwt: string,
  explicitPartnerId: string | undefined,
  services: AppServices,
): Promise<PartnerFederationConfig> {
  if (explicitPartnerId?.trim()) {
    const partner = await services.repo.getPartnerConfig(explicitPartnerId.trim());
    if (!partner) {
      throw new PartnerAuthError(
        `Unknown partner federation '${explicitPartnerId.trim()}'`,
        'UNKNOWN_PARTNER',
        401,
      );
    }
    return partner;
  }

  let unverifiedIss = '';
  try {
    const decoded = decodeJwt(assertionJwt);
    unverifiedIss = typeof decoded.iss === 'string' ? decoded.iss.trim() : '';
  } catch {
    throw new PartnerAuthError('Malformed partner assertion JWT', 'INVALID_ASSERTION', 401);
  }
  if (!unverifiedIss) {
    throw new PartnerAuthError(
      'Partner assertion JWT is missing required iss claim',
      'INVALID_ASSERTION',
      401,
    );
  }

  const partner = await services.repo.getPartnerConfigByIssuer(unverifiedIss);
  if (!partner) {
    throw new PartnerAuthError(
      `No partner federation configured for issuer '${unverifiedIss}'`,
      'UNKNOWN_PARTNER',
      401,
    );
  }
  return partner;
}

/**
 * Cryptographically verifies a signed Partner Assertion JWT (ThaID / third-party citizen portal),
 * validates `iss`, `aud`, `exp - iat <= 300`, atomically consumes `jti` across DB + Redis to block
 * replay, and derives a PDPA-safe HMAC-SHA256 `citizenIdHash` without ever storing raw national IDs.
 */
export async function verifyPartnerAssertion(
  assertionJwt: string,
  partner: PartnerFederationConfig,
  services: AppServices,
): Promise<VerifiedPartnerAssertion> {
  if (!partner.enabled) {
    throw new PartnerAuthError(
      `Partner federation '${partner.partnerId}' is disabled`,
      'PARTNER_DISABLED',
      403,
    );
  }

  const token = assertionJwt.trim();
  if (!token || token.split('.').length !== 3) {
    throw new PartnerAuthError('Malformed partner assertion JWT', 'INVALID_ASSERTION', 401);
  }

  let payload: JWTPayload;
  try {
    if (partner.verificationMethod === 'jwks_url') {
      const jwksCheck = partner.jwksUrl
        ? await assertSafePublicHttpsUrlWithDns(partner.jwksUrl, {
            skipDnsLookup: services.config.nodeEnv === 'test',
            label: 'Partner JWKS URL',
          })
        : { ok: false as const, error: 'Partner jwksUrl must be a safe public https:// URL' };
      if (!partner.jwksUrl || !jwksCheck.ok) {
        throw new PartnerAuthError(
          jwksCheck.ok ? 'Partner jwksUrl must be a safe public https:// URL' : jwksCheck.error,
          'INVALID_PARTNER_CONFIG',
          500,
        );
      }
      const skipDns = services.config.nodeEnv === 'test';
      const fetched = await getCachedPartnerJwks(partner.jwksUrl, services.oidcFetchImpl, {
        skipDnsLookup: skipDns,
      });
      try {
        const verified = await jwtVerify(token, fetched.jwks, {
          issuer: partner.issuer,
          audience: partner.audience,
          algorithms: ASYMMETRIC_JWT_ALGORITHMS,
        });
        payload = verified.payload;
      } catch (verifyErr) {
        if (!fetched.fromCache) {
          throw verifyErr;
        }
        // Key rotation fallback: force refresh cached JWKS once before failing
        const refreshed = await getCachedPartnerJwks(partner.jwksUrl, services.oidcFetchImpl, {
          forceRefresh: true,
          skipDnsLookup: skipDns,
        });
        const verified = await jwtVerify(token, refreshed.jwks, {
          issuer: partner.issuer,
          audience: partner.audience,
          algorithms: ASYMMETRIC_JWT_ALGORITHMS,
        });
        payload = verified.payload;
      }
    } else if (partner.verificationMethod === 'public_key_pem') {
      if (!partner.publicKeyPem) {
        throw new PartnerAuthError(
          'Partner publicKeyPem is not configured',
          'INVALID_PARTNER_CONFIG',
          500,
        );
      }
      const publicKey = validatePublicKeyPem(partner.publicKeyPem);
      const verified = await jwtVerify(token, publicKey, {
        issuer: partner.issuer,
        audience: partner.audience,
        algorithms: ASYMMETRIC_JWT_ALGORITHMS,
      });
      payload = verified.payload;
    } else {
      const secretRef = partner.secretEnvVar ?? '';
      const resolvedSecret = resolvePartnerHmacSecretWithSource(
        secretRef,
        services.config.partnerHmacSecretsJson,
      );
      if (!resolvedSecret.ok) {
        if (resolvedSecret.reason === 'disallowed_env_var') {
          throw new PartnerAuthError(
            `Partner HMAC secretEnvVar '${secretRef}' is not in an allowed prefix or PARTNER_HMAC_SECRETS_JSON`,
            'INVALID_SECRET_ENV_VAR',
            500,
          );
        }
        if (resolvedSecret.reason === 'too_short' || resolvedSecret.reason === 'placeholder') {
          throw new PartnerAuthError(
            `Partner HMAC secret '${secretRef}' does not meet the minimum ${MIN_PARTNER_HMAC_SECRET_BYTES}-byte non-placeholder requirement`,
            'PARTNER_SECRET_WEAK',
            500,
          );
        }
        throw new PartnerAuthError(
          `Partner HMAC secret '${secretRef}' is not configured in environment`,
          'PARTNER_SECRET_MISSING',
          500,
        );
      }
      const secretKey = new TextEncoder().encode(resolvedSecret.secret);
      const verified = await jwtVerify(token, secretKey, {
        issuer: partner.issuer,
        audience: partner.audience,
        algorithms: HMAC_JWT_ALGORITHMS,
      });
      payload = verified.payload;
    }
  } catch (err) {
    if (err instanceof PartnerAuthError) throw err;
    throw new PartnerAuthError(
      `Partner assertion signature or claim verification failed: ${err instanceof Error ? err.message : String(err)}`,
      'INVALID_ASSERTION',
      401,
    );
  }

  const iat = payload.iat;
  const exp = payload.exp;
  if (
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    !Number.isFinite(iat) ||
    !Number.isFinite(exp) ||
    exp <= iat
  ) {
    throw new PartnerAuthError(
      'Partner assertion JWT must include valid numeric iat and exp claims',
      'INVALID_ASSERTION_CLAIMS',
      401,
    );
  }
  if (exp - iat > PARTNER_ASSERTION_MAX_TTL_SECONDS) {
    throw new PartnerAuthError(
      `Partner assertion lifetime (${exp - iat}s) exceeds maximum allowed ${PARTNER_ASSERTION_MAX_TTL_SECONDS}s`,
      'ASSERTION_TTL_EXCEEDED',
      401,
    );
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (iat > nowSec + PARTNER_ASSERTION_CLOCK_SKEW_SECONDS) {
    throw new PartnerAuthError(
      'Partner assertion iat claim is too far in the future',
      'ASSERTION_IAT_IN_FUTURE',
      401,
    );
  }

  const jti = typeof payload.jti === 'string' ? payload.jti.trim() : '';
  if (!jti || jti.length > 256) {
    throw new PartnerAuthError(
      'Partner assertion JWT must include a unique jti claim',
      'MISSING_ASSERTION_JTI',
      401,
    );
  }

  // Dual-layer single-use jti replay guard (DB unique constraint + Redis SET NX EX)
  const jtiExpiresAt = new Date(Math.max(exp * 1000, Date.now() + 60_000)).toISOString();
  const dbFresh = await services.repo.recordPartnerJtiIfUnused(
    partner.partnerId,
    jti,
    jtiExpiresAt,
  );
  if (!dbFresh) {
    throw new PartnerAuthError(
      'Partner assertion jti has already been consumed (replay blocked)',
      'ASSERTION_REPLAYED',
      401,
    );
  }
  const redisTtlSec = Math.max(
    60,
    Math.min(600, exp - Math.floor(Date.now() / 1000) + 60),
  );
  const redisFresh = await services.budgetEngine.checkAndStoreDpopJti(
    `partner:${partner.partnerId}:${jti}`,
    redisTtlSec,
  );
  if (!redisFresh) {
    throw new PartnerAuthError(
      'Partner assertion jti replay detected in cache',
      'ASSERTION_REPLAYED',
      401,
    );
  }

  // Extract citizen identifier strictly into an HMAC-SHA256 hash; raw ID is never persisted.
  // Domain-separate `sub` by partnerId (`partner:<partnerId>:<sub>`) so colliding subjects across
  // partners can never resolve to the same citizenIdHash.
  const primaryClaim = partner.citizenIdClaim?.trim() || 'pid';
  const primaryClaimVal = extractNonEmptyClaimString(payload, primaryClaim);
  const citizenHashClaimVal = extractNonEmptyClaimString(payload, 'citizen_id_hash');
  const subClaimVal = extractNonEmptyClaimString(payload, 'sub');
  const rawCitizenId = primaryClaimVal
    ? primaryClaim === 'sub'
      ? `partner:${partner.partnerId}:${primaryClaimVal}`
      : primaryClaimVal
    : citizenHashClaimVal ||
      (subClaimVal ? `partner:${partner.partnerId}:${subClaimVal}` : '');
  if (!rawCitizenId) {
    throw new PartnerAuthError(
      `Partner assertion is missing citizen identity claim '${primaryClaim}'`,
      'MISSING_CITIZEN_ID',
      400,
    );
  }

  let citizenIdHash: string;
  try {
    citizenIdHash = services.brokerCrypto.hashCitizenId(rawCitizenId);
  } catch (err) {
    if (err instanceof BrokerCryptoError) {
      throw new PartnerAuthError(err.message, err.code, err.statusCode);
    }
    throw err;
  }

  const rawEmail = extractNonEmptyClaimString(payload, 'email').toLowerCase();
  const fallbackDomain = (partner.emailDomainFallback || 'citizen.gov.local')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  const email =
    rawEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
      ? rawEmail
      : `citizen-${citizenIdHash.slice(0, 16)}@${fallbackDomain}`;

  const displayName = deriveCitizenDisplayName(payload, citizenIdHash);
  const claimTeamId = extractNonEmptyClaimString(payload, 'team_id') || null;

  return {
    partner,
    jti,
    iat,
    exp,
    citizenIdHash,
    email,
    displayName,
    claimTeamId,
  };
}

async function resolveOrProvisionPartnerCitizen(
  verified: VerifiedPartnerAssertion,
  requestedTeamId: string | undefined,
  services: AppServices,
): Promise<{ user: User; team: Team; isNewCitizen: boolean }> {
  const partnerSubjectPrefix = `partner:${verified.partner.partnerId}:`;
  const fallbackDomain = (verified.partner.emailDomainFallback || 'citizen.gov.local')
    .trim()
    .replace(/^@/, '')
    .toLowerCase();
  const pseudonymousEmail = `citizen-${verified.citizenIdHash.slice(0, 16)}@${fallbackDomain}`;
  let effectiveEmail = verified.email;

  // 1. Strict 1-Citizen = 1-Grant lookup by HMAC citizenIdHash BEFORE email.
  // Scope citizenIdHash matches strictly to `role === 'developer'` owned by this exact partner
  // (`partner:<partnerId>:*`) so a partner assertion can never sign into a privileged user or
  // another partner's citizen account.
  let user: User | null = null;
  const byCitizenHash = await services.repo.getUserByCitizenIdHash(verified.citizenIdHash);
  if (byCitizenHash) {
    if (byCitizenHash.role !== 'developer') {
      throw new PartnerAuthError(
        'Partner assertion cannot authenticate as a non-developer account',
        'PARTNER_ACCOUNT_ROLE_FORBIDDEN',
        403,
      );
    }
    if (!byCitizenHash.idpSubject.startsWith(partnerSubjectPrefix)) {
      throw new PartnerAuthError(
        'Citizen identity belongs to a different partner federation',
        'PARTNER_SUBJECT_SCOPE_MISMATCH',
        403,
      );
    }
    user = byCitizenHash;
  }
  if (!user) {
    const byEmail = await services.repo.getUserByEmail(verified.email);
    if (byEmail) {
      const ownedBySamePartnerDeveloper =
        byEmail.idpSubject.startsWith(partnerSubjectPrefix) && byEmail.role === 'developer';
      if (ownedBySamePartnerDeveloper) {
        if (byEmail.citizenIdHash && byEmail.citizenIdHash !== verified.citizenIdHash) {
          throw new PartnerAuthError(
            'Email is already bound to a different verified citizen identity',
            'CITIZEN_ID_CONFLICT',
            409,
          );
        }
        user =
          (await services.repo.updateUser(byEmail.userId, {
            citizenIdHash: verified.citizenIdHash,
            lastIdpSyncAt: new Date().toISOString(),
          })) ?? byEmail;
      } else {
        // Isolate citizen identity cleanly with a pseudonymous email instead of taking over an existing account
        effectiveEmail = pseudonymousEmail;
      }
    }
  }

  if (user) {
    if (user.status !== 'active') {
      throw new PartnerAuthError(
        `Access denied: citizen account is '${user.status}'`,
        'USER_INACTIVE',
        403,
      );
    }
    const team = await services.repo.getTeam(user.teamId);
    if (!team || !team.active) {
      throw new PartnerAuthError(
        'Assigned program cohort team is inactive',
        'TEAM_INACTIVE',
        403,
      );
    }
    if (isCohortExpired(team.expiresAt)) {
      throw new PartnerAuthError(
        'Your program cohort grant has expired',
        'COHORT_EXPIRED',
        403,
      );
    }
    await services.budgetEngine.syncUserIdentityToRedis(user);
    return { user, team, isNewCitizen: false };
  }

  // 2. Auto-provision new citizen into an allowed cohort team (SEC-01)
  if (!verified.partner.allowAutoProvision) {
    throw new PartnerAuthError(
      'Automatic citizen provisioning is disabled for this partner',
      'AUTO_PROVISION_DISABLED',
      403,
    );
  }

  const allowedTeamIds = (verified.partner.allowedTeamIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (allowedTeamIds.length === 0 && !verified.partner.defaultTeamId) {
    throw new PartnerAuthError(
      `Partner federation '${verified.partner.partnerId}' must configure defaultTeamId or allowedTeamIds before provisioning users`,
      'PARTNER_TEAM_SCOPE_REQUIRED',
      403,
    );
  }
  const explicitTeamId = verified.claimTeamId || requestedTeamId?.trim() || null;

  let targetTeamId: string;
  if (explicitTeamId) {
    if (allowedTeamIds.length > 0) {
      if (!allowedTeamIds.includes(explicitTeamId)) {
        throw new PartnerAuthError(
          `Team '${explicitTeamId}' is not in the allowed team list for partner '${verified.partner.partnerId}'`,
          'TEAM_NOT_ALLOWED_FOR_PARTNER',
          403,
        );
      }
      targetTeamId = explicitTeamId;
    } else {
      if (explicitTeamId !== verified.partner.defaultTeamId) {
        throw new PartnerAuthError(
          `Team '${explicitTeamId}' is not allowed for partner '${verified.partner.partnerId}' (locked to defaultTeamId)`,
          'TEAM_NOT_ALLOWED_FOR_PARTNER',
          403,
        );
      }
      targetTeamId = verified.partner.defaultTeamId!;
    }
  } else {
    targetTeamId = verified.partner.defaultTeamId || allowedTeamIds[0];
  }

  const targetTeam = await services.repo.getTeam(targetTeamId);
  if (!targetTeam) {
    throw new PartnerAuthError(
      `Target cohort team '${targetTeamId}' not found`,
      'TEAM_NOT_FOUND',
      404,
    );
  }

  if (!targetTeam.active) {
    throw new PartnerAuthError(
      `Cohort team '${targetTeam.teamId}' is inactive`,
      'TEAM_INACTIVE',
      403,
    );
  }
  if (isCohortExpired(targetTeam.expiresAt)) {
    throw new PartnerAuthError(
      `Program cohort '${targetTeam.name}' has expired`,
      'COHORT_EXPIRED',
      403,
    );
  }

  const nowIso = new Date().toISOString();
  let createdUser: User;
  try {
    createdUser = await services.repo.createUser({
      email: effectiveEmail,
      displayName: verified.displayName,
      orgId: targetTeam.orgId,
      buId: targetTeam.buId,
      teamId: targetTeam.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'generic_oidc',
      idpSubject: `${partnerSubjectPrefix}${verified.citizenIdHash}`,
      citizenIdHash: verified.citizenIdHash,
      lastIdpSyncAt: nowIso,
    });
  } catch (err) {
    const racedByHash = await services.repo.getUserByCitizenIdHash(verified.citizenIdHash);
    const racedByEmail = racedByHash ? null : await services.repo.getUserByEmail(effectiveEmail);
    const isScopedDeveloper = (candidate: User | null): candidate is User =>
      Boolean(
        candidate &&
          candidate.role === 'developer' &&
          candidate.idpSubject.startsWith(partnerSubjectPrefix),
      );
    const raced = isScopedDeveloper(racedByHash)
      ? racedByHash
      : !racedByHash && isScopedDeveloper(racedByEmail)
        ? racedByEmail
        : null;
    if (raced) {
      if (raced.status !== 'active') {
        throw new PartnerAuthError(
          `Access denied: citizen account is '${raced.status}'`,
          'USER_INACTIVE',
          403,
        );
      }
      const racedTeam = await services.repo.getTeam(raced.teamId);
      if (!racedTeam || !racedTeam.active) {
        throw new PartnerAuthError('Assigned program cohort team is inactive', 'TEAM_INACTIVE', 403);
      }
      if (isCohortExpired(racedTeam.expiresAt)) {
        throw new PartnerAuthError('Program cohort grant has expired', 'COHORT_EXPIRED', 403);
      }
      return { user: raced, team: racedTeam, isNewCitizen: false };
    }
    throw err;
  }

  const policy = await services.repo.upsertBudgetPolicy('user', createdUser.userId, {
    monthlyUsdLimit: verified.partner.defaultMonthlyUsdLimit,
    dailyUsdLimit: verified.partner.defaultDailyUsdLimit,
    maxParallelRequests: verified.partner.maxParallelRequests,
    downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
    updatedBy: `partner-federation:${verified.partner.partnerId}`,
  });
  await services.budgetEngine.syncPolicyToRedis(policy);
  await services.budgetEngine.syncUserIdentityToRedis(createdUser);

  return { user: createdUser, team: targetTeam, isNewCitizen: true };
}

function replyPartnerError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof PartnerAuthError || err instanceof BrokerCryptoError) {
    return reply.code(err.statusCode).send({
      error: err.message,
      code: err.code,
    });
  }
  throw err;
}

export function registerPartnerAuthRoutes(app: FastifyInstance, services: AppServices): void {
  // -------------------------------------------------------------------------
  // Admin CRUD for Partner Federation Configs (org_admin writes; org/bu reads)
  // -------------------------------------------------------------------------

  app.get('/api/v1/identity/partners', async () => {
    const partners = await services.repo.listPartnerConfigs();
    return { partners };
  });

  app.post('/api/v1/identity/partners/test', async (req, reply) => {
    const input = parseOrReply(PartnerTestConnectionInputSchema, req.body ?? {}, reply);
    if (!input) return;
    return runPartnerLiveConnectionTest(input, services);
  });

  app.post('/api/v1/identity/partners', async (req, reply) => {
    const input = parseOrReply(CreatePartnerFederationInputSchema, req.body ?? {}, reply);
    if (!input) return;

    if (input.defaultTeamId) {
      const team = await services.repo.getTeam(input.defaultTeamId);
      if (!team) {
        return reply.code(404).send({
          error: `Default team '${input.defaultTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }
    for (const allowedTeamId of input.allowedTeamIds ?? []) {
      const team = await services.repo.getTeam(allowedTeamId);
      if (!team) {
        return reply.code(404).send({
          error: `Allowed team '${allowedTeamId}' not found`,
          code: 'TEAM_NOT_FOUND',
        });
      }
    }

    if (input.allowAutoProvision !== false && !input.defaultTeamId && (input.allowedTeamIds ?? []).length === 0) {
      return reply.code(400).send({
        error: 'Either defaultTeamId or at least one allowedTeamIds entry is required when allowAutoProvision is enabled',
        code: 'PARTNER_TEAM_SCOPE_REQUIRED',
      });
    }

    if (input.verificationMethod === 'hmac_secret') {
      const secretCheck = validatePartnerSecretEnvVarForConfig(
        input.secretEnvVar ?? '',
        services.config,
      );
      if (!secretCheck.ok) {
        return reply.code(400).send({ error: secretCheck.message, code: secretCheck.code });
      }
    }

    if (input.verificationMethod === 'public_key_pem' && input.publicKeyPem) {
      try {
        validatePublicKeyPem(input.publicKeyPem);
      } catch (err) {
        return replyPartnerError(reply, err);
      }
    }

    const created = await services.repo.createPartnerConfig(input);
    await recordAdminAudit(services, req, {
      action: 'partner.create',
      targetType: 'partner_federation',
      targetId: created.partnerId,
      summary: `Created partner federation '${created.name}' (issuer=${created.issuer}, method=${created.verificationMethod})`,
      after: {
        partnerId: created.partnerId,
        name: created.name,
        enabled: created.enabled,
        issuer: created.issuer,
        audience: created.audience,
        verificationMethod: created.verificationMethod,
        defaultTeamId: created.defaultTeamId,
        allowedTeamIds: created.allowedTeamIds ?? [],
      },
    });
    return reply.code(201).send(created);
  });

  app.patch<{ Params: { partnerId: string } }>(
    '/api/v1/identity/partners/:partnerId',
    async (req, reply) => {
      const input = parseOrReply(UpdatePartnerFederationInputSchema, req.body ?? {}, reply);
      if (!input) return;

      const existing = await services.repo.getPartnerConfig(req.params.partnerId);
      if (!existing) {
        return reply.code(404).send({
          error: `Partner federation '${req.params.partnerId}' not found`,
          code: 'NOT_FOUND',
        });
      }

      if (input.defaultTeamId) {
        const team = await services.repo.getTeam(input.defaultTeamId);
        if (!team) {
          return reply.code(404).send({
            error: `Default team '${input.defaultTeamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
      }
      for (const allowedTeamId of input.allowedTeamIds ?? []) {
        const team = await services.repo.getTeam(allowedTeamId);
        if (!team) {
          return reply.code(404).send({
            error: `Allowed team '${allowedTeamId}' not found`,
            code: 'TEAM_NOT_FOUND',
          });
        }
      }

      const nextMethod = input.verificationMethod ?? existing.verificationMethod;
      const nextJwksUrl = input.jwksUrl !== undefined ? input.jwksUrl : existing.jwksUrl;
      const nextPublicKeyPem =
        input.publicKeyPem !== undefined ? input.publicKeyPem : existing.publicKeyPem;
      const nextSecretEnvVar =
        input.secretEnvVar !== undefined ? input.secretEnvVar : existing.secretEnvVar;

      if (nextMethod === 'jwks_url' && !nextJwksUrl) {
        return reply.code(400).send({
          error: 'jwksUrl is required when verificationMethod is jwks_url',
          code: 'VALIDATION_ERROR',
        });
      }
      if (nextMethod === 'public_key_pem') {
        if (!nextPublicKeyPem) {
          return reply.code(400).send({
            error: 'publicKeyPem is required when verificationMethod is public_key_pem',
            code: 'VALIDATION_ERROR',
          });
        }
        try {
          validatePublicKeyPem(nextPublicKeyPem);
        } catch (err) {
          return replyPartnerError(reply, err);
        }
      }
      if (nextMethod === 'hmac_secret') {
        const secretCheck = validatePartnerSecretEnvVarForConfig(
          nextSecretEnvVar ?? '',
          services.config,
        );
        if (!secretCheck.ok) {
          return reply.code(400).send({ error: secretCheck.message, code: secretCheck.code });
        }
      }
      const nextAllowAutoProvision =
        input.allowAutoProvision !== undefined
          ? input.allowAutoProvision
          : existing.allowAutoProvision;
      const nextDefaultTeamId =
        input.defaultTeamId !== undefined ? input.defaultTeamId : existing.defaultTeamId;
      const nextAllowedTeamIds =
        input.allowedTeamIds !== undefined
          ? input.allowedTeamIds
          : (existing.allowedTeamIds ?? []);
      if (nextAllowAutoProvision && !nextDefaultTeamId && nextAllowedTeamIds.length === 0) {
        return reply.code(400).send({
          error: 'Either defaultTeamId or at least one allowedTeamIds entry is required when allowAutoProvision is enabled',
          code: 'PARTNER_TEAM_SCOPE_REQUIRED',
        });
      }

      const updated = await services.repo.updatePartnerConfig(req.params.partnerId, input);
      if (!updated) {
        return reply.code(404).send({ error: 'Partner federation not found', code: 'NOT_FOUND' });
      }
      await recordAdminAudit(services, req, {
        action: 'partner.update',
        targetType: 'partner_federation',
        targetId: updated.partnerId,
        summary: `Updated partner federation '${updated.name}' (enabled=${updated.enabled}, method=${updated.verificationMethod})`,
        before: {
          name: existing.name,
          enabled: existing.enabled,
          issuer: existing.issuer,
          verificationMethod: existing.verificationMethod,
          defaultTeamId: existing.defaultTeamId,
        },
        after: {
          name: updated.name,
          enabled: updated.enabled,
          issuer: updated.issuer,
          verificationMethod: updated.verificationMethod,
          defaultTeamId: updated.defaultTeamId,
        },
      });
      return updated;
    },
  );

  app.delete<{ Params: { partnerId: string } }>(
    '/api/v1/identity/partners/:partnerId',
    async (req, reply) => {
      const existing = await services.repo.getPartnerConfig(req.params.partnerId);
      const deleted = await services.repo.deletePartnerConfig(req.params.partnerId);
      if (!deleted) {
        return reply.code(404).send({ error: 'Partner federation not found', code: 'NOT_FOUND' });
      }
      await recordAdminAudit(services, req, {
        action: 'partner.delete',
        targetType: 'partner_federation',
        targetId: req.params.partnerId,
        summary: `Deleted partner federation '${existing?.name ?? req.params.partnerId}'`,
        before: existing
          ? { partnerId: existing.partnerId, name: existing.name, issuer: existing.issuer }
          : undefined,
      });
      return { deleted: true, partnerId: req.params.partnerId };
    },
  );

  // -------------------------------------------------------------------------
  // Seamless ThaID / Third-Party Citizen Portal Backchannel Handoff
  // -------------------------------------------------------------------------

  app.post('/api/v1/auth/partner/handoff', async (req, reply) => {
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const bearer = extractBearerToken(req);
    const mergedPayload = {
      ...rawBody,
      ...(typeof rawBody.assertion !== 'string' && bearer ? { assertion: bearer } : {}),
    };

    const input = parseOrReply(PartnerHandoffInputSchema, mergedPayload, reply);
    if (!input) return;

    const recaptchaConfigured = Boolean(
      services.config.recaptchaProjectId?.trim() || services.config.recaptchaSiteKey?.trim(),
    );
    if (recaptchaConfigured) {
      return reply.code(501).send({
        error: 'reCAPTCHA Enterprise verification is configured but not supported on this endpoint; failing closed',
        code: 'RECAPTCHA_NOT_IMPLEMENTED',
      });
    }
    if (input.recaptchaToken) {
      return reply.code(400).send({
        error: 'recaptchaToken is not supported on this endpoint; configure verification before submitting tokens',
        code: 'RECAPTCHA_UNSUPPORTED',
      });
    }

    const opsSettings = await services.repo.getOpsSettings();
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Zero-key-exposure token broker is disabled by organization policy',
        code: 'BROKER_DISABLED',
      });
    }

    try {
      const partner = await resolvePartnerConfigForAssertion(
        input.assertion,
        input.partnerId,
        services,
      );
      const verified = await verifyPartnerAssertion(input.assertion, partner, services);
      const { user, team, isNewCitizen } = await resolveOrProvisionPartnerCitizen(
        verified,
        input.teamId,
        services,
      );

      const bootstrapCode = `boot_${generateOpaqueToken(32)}`;
      const bootstrapCodeHash = services.brokerCrypto.hashOpaqueToken(bootstrapCode);
      const expiresAt = new Date(Date.now() + PARTNER_BOOTSTRAP_TTL_MS).toISOString();

      await services.repo.createBrokerEnrollment({
        userCode: null,
        status: 'approved',
        approvedUserId: user.userId,
        bootstrapCodeHash,
        bootstrapTeamId: team.teamId,
        expiresAt,
      });

      // ACC-08: Issue 60s single-use opaque SSO exchange code so browser redirects never leak JWTs in URLs
      const ssoCode = `sso_${generateOpaqueToken(32)}`;
      const ssoCodeHash = services.brokerCrypto.hashOpaqueToken(ssoCode);
      const ssoExpiresAt = new Date(Date.now() + PARTNER_SSO_CODE_TTL_MS).toISOString();
      await services.repo.createPartnerSsoCode({
        codeHash: ssoCodeHash,
        userId: user.userId,
        enrollmentId: null,
        expiresAt: ssoExpiresAt,
      });

      const isRelay = await isAuthenticatedBrokerRelay(req, services);
      const endpoints = resolvePublicEndpoints(opsSettings, services.config, isRelay);
      const encodedCode = encodeURIComponent(bootstrapCode);
      const pipeToShellAllowed = Boolean(opsSettings.allowPipeToShellInstallers);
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
      const downloads: PartnerHandoffDownloads = {
        vsixUrl: `${endpoints.setupBaseUrl}/extension.vsix`,
        macosPkgUrl: `${endpoints.setupBaseUrl}/package/macos-pkg`,
        windowsMsiUrl: `${endpoints.setupBaseUrl}/package/windows-msi`,
        linuxDebUrl: `${endpoints.setupBaseUrl}/package/linux-deb`,
        linuxRpmUrl: `${endpoints.setupBaseUrl}/package/linux-rpm`,
        checksumsUrl: `${endpoints.setupBaseUrl}/checksums.txt`,
        manifestUrl: `${endpoints.setupBaseUrl}/manifest`,
      };

      const response: PartnerHandoffResponse = {
        bootstrapCode,
        expiresAt,
        userId: user.userId,
        userEmail: user.email,
        teamId: team.teamId,
        teamName: team.name,
        isNewCitizen,
        ssoLaunchUrl: `${endpoints.controlPlaneHost}/api/v1/auth/partner/sso?code=${encodeURIComponent(ssoCode)}`,
        ssoCode,
        primaryDistributionChannel: opsSettings.primaryDistributionChannel ?? 'ide_extension',
        pipeToShellAllowed,
        deepLinks,
        downloads,
        installCommands: pipeToShellAllowed
          ? {
              unix: `curl -fsSL "${endpoints.setupBaseUrl}/install.sh?code=${encodedCode}" | bash`,
              windows: `irm "${endpoints.setupBaseUrl}/install.ps1?code=${encodedCode}" | iex`,
              revertUnix: `curl -fsSL "${endpoints.setupBaseUrl}/uninstall.sh" | bash`,
              revertWindows: `irm "${endpoints.setupBaseUrl}/uninstall.ps1" | iex`,
            }
          : null,
      };
      return response;
    } catch (err) {
      return replyPartnerError(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Seamless Browser SSO Redirect from Partner Portal (ACC-08: 2-Step ?code= & POST body)
  // -------------------------------------------------------------------------

  const issuePartnerSsoRedirect = async (
    req: FastifyRequest,
    reply: FastifyReply,
    user: User,
    safeEnrollmentId: string,
  ) => {
    const sessionToken = await createSessionToken(user, services.sessionSecret, {
      authMethod: 'partner_sso',
    });
    await recordAdminAudit(services, req, {
      action: 'auth.partner_sso_login',
      targetType: 'user',
      targetId: user.userId,
      actorEmail: user.email,
      actorRole: user.role,
      authSource: 'partner_sso',
      buId: user.buId,
      summary: `User '${user.email}' authenticated via partner SSO`,
      after: { userId: user.userId, email: user.email, authMethod: 'partner_sso' },
    });
    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    reply.header('Set-Cookie', buildSessionCookieHeader(sessionToken, { secure }));
    reply.header('Cache-Control', 'no-store');
    reply.header('Referrer-Policy', 'no-referrer');

    const redirectTarget = safeEnrollmentId
      ? `/?mode=approve-device&enrollmentId=${encodeURIComponent(safeEnrollmentId)}`
      : '/?mode=portal';
    return reply.code(302).redirect(redirectTarget);
  };

  app.get<{
    Querystring: {
      code?: string;
      partnerId?: string;
      assertion?: string;
      enrollmentId?: string;
    };
  }>('/api/v1/auth/partner/sso', async (req, reply) => {
    const rawEnrollmentId = req.query.enrollmentId?.trim() ?? '';
    let safeEnrollmentId = '';
    if (rawEnrollmentId) {
      if (!SAFE_ENROLLMENT_ID_REGEX.test(rawEnrollmentId)) {
        return reply.code(400).send({
          error: 'Invalid enrollmentId format',
          code: 'INVALID_ENROLLMENT_ID',
        });
      }
      safeEnrollmentId = rawEnrollmentId;
    }

    // Preferred 2-step flow: atomic single-use opaque ?code=sso_... (60s TTL, zero JWT in URL)
    const ssoCode = req.query.code?.trim() ?? '';
    if (ssoCode) {
      const codeHash = services.brokerCrypto.hashOpaqueToken(ssoCode);
      const consumed = await services.repo.consumePartnerSsoCode(codeHash);
      if (!consumed) {
        return reply.code(401).send({
          error: 'Invalid, expired, or already used partner SSO code',
          code: 'INVALID_SSO_CODE',
        });
      }

      const user = await services.repo.getUser(consumed.userId);
      if (!user) {
        return reply.code(404).send({
          error: 'Partner citizen user not found',
          code: 'USER_NOT_FOUND',
        });
      }
      if (user.status !== 'active') {
        return reply.code(403).send({
          error: `Access denied: citizen account is '${user.status}'`,
          code: 'USER_INACTIVE',
        });
      }
      const team = await services.repo.getTeam(user.teamId);
      if (!team || !team.active) {
        return reply.code(403).send({
          error: 'Assigned program cohort team is inactive',
          code: 'TEAM_INACTIVE',
        });
      }
      if (isCohortExpired(team.expiresAt)) {
        return reply.code(403).send({
          error: 'Your program cohort grant has expired',
          code: 'COHORT_EXPIRED',
        });
      }

      const effectiveEnrollmentId =
        safeEnrollmentId ||
        (consumed.enrollmentId && SAFE_ENROLLMENT_ID_REGEX.test(consumed.enrollmentId)
          ? consumed.enrollmentId
          : '');
      return issuePartnerSsoRedirect(req, reply, user, effectiveEnrollmentId);
    }

    // Deprecated GET ?assertion= endpoint removed to prevent JWT leakage in URLs/logs/referrers.
    const assertion = req.query.assertion?.trim() ?? '';
    if (assertion) {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      return reply.code(410).send({
        error:
          'GET /api/v1/auth/partner/sso?assertion= has been removed; use ?code= from POST /api/v1/auth/partner/handoff or POST /api/v1/auth/partner/sso',
        code: 'DEPRECATED_GET_ASSERTION',
      });
    }

    return reply.code(400).send({
      error: 'code (from POST /api/v1/auth/partner/handoff) query parameter is required',
      code: 'MISSING_SSO_CODE',
    });
  });

  app.post('/api/v1/auth/partner/sso', async (req, reply) => {
    const rawBody =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : {};
    const bearer = extractBearerToken(req);
    const assertion =
      (typeof rawBody.assertion === 'string' ? rawBody.assertion.trim() : '') || bearer;
    const partnerId =
      typeof rawBody.partnerId === 'string' && rawBody.partnerId.trim().length > 0
        ? rawBody.partnerId.trim()
        : undefined;
    const rawEnrollmentId =
      typeof rawBody.enrollmentId === 'string' ? rawBody.enrollmentId.trim() : '';

    if (!assertion) {
      return reply.code(400).send({
        error: 'assertion field in request body is required',
        code: 'MISSING_ASSERTION',
      });
    }

    let safeEnrollmentId = '';
    if (rawEnrollmentId) {
      if (!SAFE_ENROLLMENT_ID_REGEX.test(rawEnrollmentId)) {
        return reply.code(400).send({
          error: 'Invalid enrollmentId format',
          code: 'INVALID_ENROLLMENT_ID',
        });
      }
      safeEnrollmentId = rawEnrollmentId;
    }

    try {
      const partner = await resolvePartnerConfigForAssertion(assertion, partnerId, services);
      const verified = await verifyPartnerAssertion(assertion, partner, services);
      const { user } = await resolveOrProvisionPartnerCitizen(verified, undefined, services);
      return issuePartnerSsoRedirect(req, reply, user, safeEnrollmentId);
    } catch (err) {
      return replyPartnerError(reply, err);
    }
  });
}
