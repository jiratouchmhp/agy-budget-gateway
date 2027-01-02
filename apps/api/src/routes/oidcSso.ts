import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  SignJWT,
  createLocalJWKSet,
  jwtVerify,
  type JSONWebKeySet,
} from 'jose';
import {
  DEFAULT_DOWNGRADE_MAP,
  isSafeHttpsIssuerUrl,
  type IdpConfig,
  type IdpProvider,
  type IdpSourceConfig,
  type User,
} from '@agy/shared';
import {
  isExternalIdpProvider,
  isStandaloneIdpProvider,
  type AppConfig,
} from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import { extractGroupsFromClaims } from '../services/idpAdapter.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  idpSourceToConfig,
  isEmailDomainAllowedForSource,
  isExplicitPlatformManagedMode,
  linkLocalUserToExternalIdpSource,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  resolveMultiSourceMembershipChange,
} from '../services/multiIdpUserResolver.js';
import { resolveIdpSourceClientSecret } from '../services/secretManager.js';
import {
  buildSessionCookieHeader,
  createSessionToken,
  parseCookieHeader,
} from '../services/sessionAuth.js';
import {
  assertSafePublicHttpsUrlWithDns,
  safeFetchPublicHttps,
} from '../services/ssrfGuard.js';
import {
  deriveControlPlaneOrigin,
  getAuthenticatedUser,
  getIapIdentity,
  isCohortExpired,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

export const OIDC_STATE_COOKIE_NAME = 'agy_oidc_state';
const OIDC_STATE_TTL_SECONDS = 10 * 60; // 10 minutes
const OIDC_STATE_ISSUER = 'agy-control-plane';
const OIDC_STATE_AUDIENCE = 'agy-oidc-state';
const OIDC_FETCH_TIMEOUT_MS = 8_000;
const OIDC_FETCH_MAX_BYTES = 1024 * 1024;
const OIDC_JWKS_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
const OIDC_JWKS_CACHE_MAX_ENTRIES = 64;
const ALLOWED_OIDC_ASYMMETRIC_ALGORITHMS = [
  'RS256',
  'RS384',
  'RS512',
  'ES256',
  'ES384',
  'ES512',
  'PS256',
];

function normalizeOidcIssuer(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

type CachedLocalJwks = {
  jwks: ReturnType<typeof createLocalJWKSet>;
  expiresAtMs: number;
};

const oidcJwksCachesByFetch = new WeakMap<FetchImpl, Map<string, CachedLocalJwks>>();

function getOidcJwksCache(fetchImpl: FetchImpl): Map<string, CachedLocalJwks> {
  let map = oidcJwksCachesByFetch.get(fetchImpl);
  if (!map) {
    map = new Map<string, CachedLocalJwks>();
    oidcJwksCachesByFetch.set(fetchImpl, map);
  }
  return map;
}

async function getCachedOidcJwks(
  jwksUri: string,
  customFetchImpl: FetchImpl | undefined,
  options: { forceRefresh?: boolean; skipDnsLookup?: boolean } = {},
): Promise<{ jwks: ReturnType<typeof createLocalJWKSet>; fromCache: boolean }> {
  const cache = getOidcJwksCache(customFetchImpl ?? fetch);
  const nowMs = Date.now();
  if (!options.forceRefresh) {
    const existing = cache.get(jwksUri);
    if (existing && nowMs < existing.expiresAtMs) {
      cache.delete(jwksUri);
      cache.set(jwksUri, existing);
      return { jwks: existing.jwks, fromCache: true };
    }
  }
  const jwksRes = await safeFetchPublicHttps(
    jwksUri,
    { method: 'GET' },
    {
      fetchImpl: customFetchImpl,
      skipDnsLookup: options.skipDnsLookup,
      timeoutMs: OIDC_FETCH_TIMEOUT_MS,
      maxBytes: OIDC_FETCH_MAX_BYTES,
      label: 'OIDC jwks_uri',
    },
  );
  if (!jwksRes.ok) {
    const err = new Error(`JWKS fetch failed (HTTP ${jwksRes.status})`) as Error & {
      code?: string;
    };
    err.code = 'JWKS_FETCH_FAILED';
    throw err;
  }
  const jwksDoc = (await jwksRes.json()) as JSONWebKeySet;
  const localJwks = createLocalJWKSet(jwksDoc);
  if (cache.has(jwksUri)) {
    cache.delete(jwksUri);
  } else if (cache.size >= OIDC_JWKS_CACHE_MAX_ENTRIES) {
    for (const [k, entry] of cache) {
      if (entry.expiresAtMs <= nowMs) cache.delete(k);
      if (cache.size < OIDC_JWKS_CACHE_MAX_ENTRIES) break;
    }
    while (cache.size >= OIDC_JWKS_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  cache.set(jwksUri, { jwks: localJwks, expiresAtMs: nowMs + OIDC_JWKS_CACHE_TTL_MS });
  return { jwks: localJwks, fromCache: false };
}

interface OidcDiscoveryDoc {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  jwks_uri?: string;
  userinfo_endpoint?: string;
}

interface OidcStatePayload {
  state: string;
  nonce: string;
  codeVerifier: string;
  provider: IdpProvider;
  issuer: string;
  clientId: string;
  redirectUri: string;
  sourceId: string | null;
  mode: 'login' | 'test';
  returnTo: string;
  initiatorUserId: string | null;
}

export function sanitizeSameOriginReturnTo(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (trimmed.includes('\\') || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function appendQueryParamsToRelativePath(
  basePath: string,
  params: Record<string, string | null | undefined>,
): string {
  const safeBase = sanitizeSameOriginReturnTo(basePath) ?? '/access';
  const parsed = new URL(safeBase, 'https://control-plane.invalid');
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      parsed.searchParams.set(k, v);
    }
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

async function resolveCurrentOrgAdminCaller(
  req: FastifyRequest,
  services: AppServices,
): Promise<User | null> {
  const direct = getAuthenticatedUser(req);
  if (direct) return direct;
  if (services.config.trustIapHeaders) {
    const iap = getIapIdentity(req);
    if (iap) {
      const byEmail = await services.repo.getUserByEmail(iap.email);
      if (byEmail) return byEmail;
      return resolveAllowlistedServiceAccountUser(services, {
        email: iap.email,
        subject: iap.subject,
        provider: 'gcp_cloud_identity',
      });
    }
  }
  return null;
}

function isSecureCookieRequest(req: FastifyRequest, nodeEnv: string): boolean {
  if (nodeEnv === 'production') return true;
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function buildOidcStateCookieHeader(token: string, secure: boolean): string {
  const parts = [
    `${OIDC_STATE_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${OIDC_STATE_TTL_SECONDS}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function buildClearOidcStateCookieHeader(secure: boolean): string {
  const parts = [
    `${OIDC_STATE_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

function timingSafeStringMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function deriveDisplayName(email: string): string {
  const local = email.split('@')[0] ?? 'User';
  const formatted = local
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ')
    .trim();
  return formatted.length >= 2 ? formatted.slice(0, 120) : email.slice(0, 120);
}

export function resolveOidcClientConfig(
  idpConfig: IdpConfig,
  config: AppConfig,
): {
  provider: IdpProvider;
  issuer: string;
  clientId: string;
  googleDomainHint?: string;
} | null {
  const provider = idpConfig.activeProvider;
  const explicitConfigClientId =
    config.oidcClientId && config.oidcClientId !== 'agy-enterprise-control-plane'
      ? config.oidcClientId
      : '';

  if (provider === 'gcp_cloud_identity') {
    const clientId = (idpConfig.gcpClientId || explicitConfigClientId).trim();
    const domain = (idpConfig.gcpDomain || config.oidcGcpDomain || '').trim();
    return {
      provider,
      issuer: 'https://accounts.google.com',
      clientId,
      ...(domain ? { googleDomainHint: domain } : {}),
    };
  }

  if (provider === 'entra_id') {
    const issuer = (
      idpConfig.entraIssuerUrl ||
      (idpConfig.entraTenantId
        ? `https://login.microsoftonline.com/${encodeURIComponent(idpConfig.entraTenantId.trim())}/v2.0`
        : '') ||
      config.oidcIssuerUrl
    ).trim();
    const clientId = (idpConfig.entraClientId || explicitConfigClientId).trim();
    return { provider, issuer, clientId };
  }

  if (provider === 'generic_oidc') {
    const issuer = (idpConfig.oidcIssuerUrl || config.oidcIssuerUrl).trim();
    const clientId = (idpConfig.oidcClientId || explicitConfigClientId).trim();
    return { provider, issuer, clientId };
  }

  return null;
}

export function resolveOidcClientConfigForSource(
  source: IdpSourceConfig,
  baseConfig: IdpConfig,
  config: AppConfig,
): {
  provider: IdpProvider;
  issuer: string;
  clientId: string;
  googleDomainHint?: string;
} | null {
  if (source.isPrimary) {
    return resolveOidcClientConfig(idpSourceToConfig(source, baseConfig), config);
  }

  if (source.provider === 'gcp_cloud_identity') {
    const clientId = source.gcpClientId.trim();
    const domain = source.gcpDomain.trim();
    return {
      provider: source.provider,
      issuer: 'https://accounts.google.com',
      clientId,
      ...(domain ? { googleDomainHint: domain } : {}),
    };
  }

  if (source.provider === 'entra_id') {
    const issuer = (
      source.entraIssuerUrl.trim() ||
      (source.entraTenantId.trim()
        ? `https://login.microsoftonline.com/${encodeURIComponent(source.entraTenantId.trim())}/v2.0`
        : '')
    ).trim();
    return {
      provider: source.provider,
      issuer,
      clientId: source.entraClientId.trim(),
    };
  }

  if (source.provider === 'generic_oidc') {
    return {
      provider: source.provider,
      issuer: source.oidcIssuerUrl.trim(),
      clientId: source.oidcClientId.trim(),
    };
  }

  return null;
}

function synthesizeFallbackPrimarySource(
  idpConfig: IdpConfig,
  providerOverride?: IdpProvider,
): IdpSourceConfig {
  const provider = providerOverride ?? idpConfig.activeProvider;
  const providerNameMap: Record<IdpProvider, string> = {
    gcp_cloud_identity: 'Google Cloud Identity',
    entra_id: 'Microsoft Entra ID',
    generic_oidc: 'Generic OIDC SSO',
    saml_sso: 'SAML 2.0 SSO',
    standalone_local: 'Standalone Local',
    self_serve: 'Self-Serve Auth',
  };
  return {
    sourceId: 'idp-primary',
    name: providerNameMap[provider] ?? 'Primary Identity Provider',
    provider,
    enabled: true,
    isPrimary: true,
    priority: 10,
    allowedDomains: [],
    entraTenantId: idpConfig.entraTenantId,
    entraClientId: idpConfig.entraClientId,
    entraIssuerUrl: idpConfig.entraIssuerUrl,
    gcpClientId: idpConfig.gcpClientId,
    gcpDomain: idpConfig.gcpDomain,
    gcpCustomerId: idpConfig.gcpCustomerId,
    oidcIssuerUrl: idpConfig.oidcIssuerUrl,
    oidcClientId: idpConfig.oidcClientId,
    oidcGroupsClaim: idpConfig.oidcGroupsClaim || 'groups',
    oidcScopes: idpConfig.oidcScopes ?? '',
    oidcAcrValues: idpConfig.oidcAcrValues ?? '',
    oidcCitizenIdClaim: idpConfig.oidcCitizenIdClaim ?? '',
    allowLocalSelfRegistration: idpConfig.allowLocalSelfRegistration,
    unmappedUserPolicy: idpConfig.unmappedUserPolicy,
    roleManagementMode: idpConfig.roleManagementMode ?? 'platform_managed',
    defaultTeamId: idpConfig.defaultTeamId,
    syncIntervalMinutes: idpConfig.syncIntervalMinutes,
    autoOffboardEnabled: idpConfig.autoOffboardEnabled,
    lastLiveTestAt: idpConfig.lastLiveTestAt ?? null,
    lastLiveTestStatus: idpConfig.lastLiveTestStatus ?? null,
    lastLiveTestSummary: idpConfig.lastLiveTestSummary ?? null,
    lastSyncAt: idpConfig.lastSyncAt,
    lastSyncFailedAt: idpConfig.lastSyncFailedAt ?? null,
    lastSyncError: idpConfig.lastSyncError ?? null,
    lastSyncMode: idpConfig.lastSyncMode ?? null,
    lastSyncGroupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? null,
    lastOffboardSkippedReason: idpConfig.lastOffboardSkippedReason ?? null,
    createdAt: idpConfig.updatedAt,
    updatedAt: idpConfig.updatedAt,
  };
}

async function fetchDiscoveryDocument(
  issuer: string,
  customFetchImpl: FetchImpl | undefined,
  skipDnsLookup = false,
): Promise<OidcDiscoveryDoc> {
  const issuerCheck = await assertSafePublicHttpsUrlWithDns(issuer, {
    skipDnsLookup,
    label: 'OIDC issuer URL',
  });
  if (!issuerCheck.ok) {
    throw new Error(issuerCheck.error);
  }
  const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const res = await safeFetchPublicHttps(
    discoveryUrl,
    { method: 'GET' },
    {
      fetchImpl: customFetchImpl,
      skipDnsLookup,
      timeoutMs: OIDC_FETCH_TIMEOUT_MS,
      maxBytes: OIDC_FETCH_MAX_BYTES,
      label: 'OIDC discovery URL',
    },
  );
  if (!res.ok) {
    throw new Error(`OIDC discovery failed (${res.status})`);
  }
  return (await res.json()) as OidcDiscoveryDoc;
}

function redirectWithError(
  reply: FastifyReply,
  errorCode: string,
  clearCookieHeader: string,
  extraParams?: Record<string, string>,
): FastifyReply {
  const params = new URLSearchParams({ auth_error: errorCode });
  if (extraParams) {
    for (const [k, v] of Object.entries(extraParams)) {
      if (v) params.set(k, v);
    }
  }
  reply.header('Set-Cookie', clearCookieHeader);
  return reply.code(302).redirect(`/?${params.toString()}`);
}

function redirectTestResult(
  reply: FastifyReply,
  status: 'pass' | 'fail',
  clearCookieHeader: string,
  options: {
    returnTo?: string | null;
    sourceId?: string | null;
    verifiedEmail?: string | null;
    reason?: string | null;
  },
): FastifyReply {
  const target = appendQueryParamsToRelativePath(options.returnTo || '/access', {
    sso_test: status,
    sourceId: options.sourceId ?? undefined,
    verifiedEmail: status === 'pass' ? (options.verifiedEmail ?? undefined) : undefined,
    reason: status === 'fail' ? (options.reason ?? 'sso_test_failed') : undefined,
  });
  reply.header('Set-Cookie', clearCookieHeader);
  reply.header('Cache-Control', 'no-store');
  return reply.code(302).redirect(target);
}

export function registerOidcSsoRoutes(app: FastifyInstance, services: AppServices): void {
  const getFetch = (): FetchImpl => services.oidcFetchImpl ?? fetch;

  // Step 1 of Browser OIDC Authorization Code + PKCE Flow
  // Supports optional ?sourceId=<id>, validated same-origin ?returnTo=<path>, ?mode=login|test, and ?login_hint=<email>
  app.get<{ Querystring: { sourceId?: string; returnTo?: string; mode?: string; login_hint?: string } }>(
    '/api/v1/auth/oidc/start',
    async (req, reply) => {
      const requestedMode = req.query?.mode?.trim().toLowerCase() === 'test' ? 'test' : 'login';
      const sanitizedReturnTo = sanitizeSameOriginReturnTo(req.query?.returnTo);
      const effectiveReturnTo =
        sanitizedReturnTo ?? (requestedMode === 'test' ? '/access' : '/');

      let initiatorUserId: string | null = null;
      if (requestedMode === 'test') {
        const caller = await resolveCurrentOrgAdminCaller(req, services);
        if (services.config.authMode !== 'dev_open') {
          if (!caller) {
            return reply.code(401).send({
              error: 'An authenticated organization administrator session is required to run an interactive SSO test.',
              code: 'UNAUTHENTICATED',
            });
          }
          if (caller.status !== 'active') {
            return reply.code(403).send({
              error: `Access denied: enterprise account is '${caller.status}'`,
              code: 'USER_INACTIVE',
            });
          }
          if (caller.role !== 'org_admin') {
            return reply.code(403).send({
              error: 'Only organization administrators can run an interactive SSO login test.',
              code: 'FORBIDDEN_ROLE',
            });
          }
          initiatorUserId = caller.userId;
        } else {
          initiatorUserId = caller?.userId ?? '__dev_open__';
        }
      }

      const [idpConfig, allSources, opsSettings] = await Promise.all([
        services.repo.getIdpConfig(),
        services.repo.listIdpSources(),
        services.repo.getOpsSettings(),
      ]);

      const requestedSourceId = req.query?.sourceId?.trim() || '';
      let effectiveIdpConfig: IdpConfig = idpConfig;
      let resolvedSourceId: string | null = null;
      let resolved: ReturnType<typeof resolveOidcClientConfig> = null;

      if (requestedSourceId) {
        const selectedSource = allSources.find((s) => s.sourceId === requestedSourceId) ?? null;
        if (!selectedSource) {
          return reply.code(404).send({
            error: `Identity provider source '${requestedSourceId}' not found`,
            code: 'IDP_SOURCE_NOT_FOUND',
          });
        }
        if (!selectedSource.enabled) {
          return reply.code(403).send({
            error: `Identity provider source '${selectedSource.name}' is disabled`,
            code: 'IDP_SOURCE_DISABLED',
          });
        }
        effectiveIdpConfig = idpSourceToConfig(selectedSource, idpConfig);
        resolved = resolveOidcClientConfigForSource(selectedSource, idpConfig, services.config);
        resolvedSourceId = selectedSource.sourceId;
      } else if (allSources.length > 0) {
        // When idp_sources is populated, do not fall back to legacy global idpConfig if disabled.
        const primarySource = allSources.find((s) => s.isPrimary) ?? allSources[0];
        if (!primarySource.enabled) {
          return reply.code(403).send({
            error: `Identity provider source '${primarySource.name}' is disabled`,
            code: 'IDP_SOURCE_DISABLED',
          });
        }
        effectiveIdpConfig = idpSourceToConfig(primarySource, idpConfig);
        resolved = resolveOidcClientConfigForSource(primarySource, idpConfig, services.config);
        resolvedSourceId = primarySource.sourceId;
      } else {
        resolved = resolveOidcClientConfig(idpConfig, services.config);
        resolvedSourceId = null;
      }

      if (!resolved || !resolved.issuer || !resolved.clientId) {
        return reply.code(400).send({
          error:
            'Enterprise OIDC SSO is not configured for the selected identity provider. Configure an HTTPS issuer URL and Client ID in Identity & Access or Onboarding Step 1.',
          code: 'OIDC_NOT_CONFIGURED',
        });
      }
      const skipDns = services.config.nodeEnv === 'test';
      const issuerCheck = await assertSafePublicHttpsUrlWithDns(resolved.issuer, {
        skipDnsLookup: skipDns,
        label: 'OIDC issuer URL',
      });
      if (!issuerCheck.ok) {
        return reply.code(400).send({
          error: issuerCheck.error,
          code: 'INVALID_ISSUER_URL',
        });
      }

      let doc: OidcDiscoveryDoc;
      try {
        doc = await fetchDiscoveryDocument(resolved.issuer, services.oidcFetchImpl, skipDns);
      } catch (err) {
        return reply.code(502).send({
          error: err instanceof Error ? err.message : 'Failed to fetch OIDC discovery document',
          code: 'OIDC_DISCOVERY_FAILED',
        });
      }

      if (
        !doc.issuer ||
        normalizeOidcIssuer(doc.issuer) !== normalizeOidcIssuer(resolved.issuer)
      ) {
        return reply.code(502).send({
          error: 'OIDC discovery document issuer does not match configured issuer URL',
          code: 'OIDC_DISCOVERY_INVALID',
        });
      }

      const authEndpointCheck = doc.authorization_endpoint
        ? await assertSafePublicHttpsUrlWithDns(doc.authorization_endpoint, {
            skipDnsLookup: skipDns,
            label: 'OIDC authorization_endpoint',
          })
        : { ok: false as const, error: 'Missing authorization_endpoint' };
      if (!doc.authorization_endpoint || !authEndpointCheck.ok) {
        return reply.code(502).send({
          error: 'OIDC discovery document missing a safe HTTPS authorization_endpoint',
          code: 'OIDC_DISCOVERY_INVALID',
        });
      }
      const tokenEndpointCheck = doc.token_endpoint
        ? await assertSafePublicHttpsUrlWithDns(doc.token_endpoint, {
            skipDnsLookup: skipDns,
            label: 'OIDC token_endpoint',
          })
        : { ok: false as const, error: 'Missing token_endpoint' };
      if (!doc.token_endpoint || !tokenEndpointCheck.ok) {
        return reply.code(502).send({
          error: 'OIDC discovery document missing a safe HTTPS token_endpoint',
          code: 'OIDC_DISCOVERY_INVALID',
        });
      }

      const codeVerifier = crypto.randomBytes(32).toString('base64url');
      const codeChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier)
        .digest('base64url');
      const state = crypto.randomBytes(24).toString('base64url');
      const nonce = crypto.randomBytes(24).toString('base64url');

      const origin = deriveControlPlaneOrigin(
        req,
        opsSettings.controlPlaneHost || services.config.controlPlaneHost,
        {
          nodeEnv: services.config.nodeEnv,
          fallbackControlPlaneHost: services.config.controlPlaneHost,
        },
      );
      const redirectUri = `${origin}/api/v1/auth/oidc/callback`;

      const stateKey = new TextEncoder().encode(services.sessionSecret);
      const nowSec = Math.floor(Date.now() / 1000);
      const stateJwt = await new SignJWT({
        state,
        nonce,
        codeVerifier,
        provider: resolved.provider,
        issuer: resolved.issuer,
        clientId: resolved.clientId,
        redirectUri,
        sourceId: resolvedSourceId,
        mode: requestedMode,
        returnTo: effectiveReturnTo,
        initiatorUserId,
      })
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setIssuer(OIDC_STATE_ISSUER)
        .setAudience(OIDC_STATE_AUDIENCE)
        .setIssuedAt(nowSec)
        .setExpirationTime(nowSec + OIDC_STATE_TTL_SECONDS)
        .sign(stateKey);

      const authUrl = new URL(doc.authorization_endpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', resolved.clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      const configuredScopes = (effectiveIdpConfig.oidcScopes ?? '').trim();
      const effectiveScopes =
        configuredScopes ||
        (resolved.provider === 'generic_oidc'
          ? 'openid email profile groups'
          : 'openid email profile');
      authUrl.searchParams.set('scope', effectiveScopes);
      const configuredAcrValues = (effectiveIdpConfig.oidcAcrValues ?? '').trim();
      if (configuredAcrValues) {
        authUrl.searchParams.set('acr_values', configuredAcrValues);
      }
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('nonce', nonce);
      if (resolved.provider === 'gcp_cloud_identity' && resolved.googleDomainHint) {
        authUrl.searchParams.set('hd', resolved.googleDomainHint);
      }
      const rawLoginHint = req.query?.login_hint?.trim() ?? '';
      if (
        rawLoginHint.length > 0 &&
        rawLoginHint.length <= 254 &&
        !/[\u0000-\u001f\u007f]/.test(rawLoginHint)
      ) {
        authUrl.searchParams.set('login_hint', rawLoginHint);
      }

      const secure = isSecureCookieRequest(req, services.config.nodeEnv);
      reply.header('Set-Cookie', buildOidcStateCookieHeader(stateJwt, secure));
      reply.header('Cache-Control', 'no-store');
      return reply.code(302).redirect(authUrl.toString());
    },
  );

  // Step 2 of Browser OIDC Authorization Code + PKCE Flow
  app.get<{
    Querystring: { code?: string; state?: string; error?: string; error_description?: string };
  }>('/api/v1/auth/oidc/callback', async (req, reply) => {
    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    const clearStateCookie = buildClearOidcStateCookieHeader(secure);

    const cookies = parseCookieHeader(req.headers.cookie);
    const rawStateCookie = cookies[OIDC_STATE_COOKIE_NAME] ?? '';

    let stateData: OidcStatePayload | null = null;
    if (rawStateCookie) {
      try {
        const stateKey = new TextEncoder().encode(services.sessionSecret);
        const { payload } = await jwtVerify(rawStateCookie, stateKey, {
          algorithms: ['HS256'],
          issuer: OIDC_STATE_ISSUER,
          audience: OIDC_STATE_AUDIENCE,
        });
        const mode: 'login' | 'test' = payload.mode === 'test' ? 'test' : 'login';
        const returnTo =
          sanitizeSameOriginReturnTo(
            typeof payload.returnTo === 'string' ? payload.returnTo : undefined,
          ) ?? (mode === 'test' ? '/access' : '/');
        stateData = {
          state: String(payload.state ?? ''),
          nonce: String(payload.nonce ?? ''),
          codeVerifier: String(payload.codeVerifier ?? ''),
          provider: String(payload.provider ?? '') as IdpProvider,
          issuer: String(payload.issuer ?? ''),
          clientId: String(payload.clientId ?? ''),
          redirectUri: String(payload.redirectUri ?? ''),
          sourceId:
            typeof payload.sourceId === 'string' && payload.sourceId.trim().length > 0
              ? payload.sourceId.trim()
              : null,
          mode,
          returnTo,
          initiatorUserId:
            typeof payload.initiatorUserId === 'string' && payload.initiatorUserId.trim().length > 0
              ? payload.initiatorUserId.trim()
              : null,
        };
      } catch {
        stateData = null;
      }
    }

    const failCallback = (
      errorCode: string,
      extraParams?: Record<string, string>,
    ): FastifyReply => {
      if (stateData?.mode === 'test') {
        return redirectTestResult(reply, 'fail', clearStateCookie, {
          returnTo: stateData.returnTo,
          sourceId: stateData.sourceId,
          reason: errorCode,
        });
      }
      return redirectWithError(reply, errorCode, clearStateCookie, extraParams);
    };

    if (req.query.error) {
      return failCallback('idp_error');
    }

    const code = req.query.code?.trim() ?? '';
    const queryState = req.query.state?.trim() ?? '';
    if (
      !code ||
      !queryState ||
      !stateData ||
      !stateData.state ||
      !stateData.nonce ||
      !stateData.codeVerifier ||
      !timingSafeStringMatch(stateData.state, queryState)
    ) {
      return failCallback('invalid_state');
    }

    const customFetchImpl = services.oidcFetchImpl;
    const fetchImpl = getFetch();
    const skipDns = services.config.nodeEnv === 'test';
    let doc: OidcDiscoveryDoc;
    try {
      doc = await fetchDiscoveryDocument(stateData.issuer, customFetchImpl, skipDns);
    } catch {
      return failCallback('discovery_failed');
    }

    if (
      !doc.issuer ||
      normalizeOidcIssuer(doc.issuer) !== normalizeOidcIssuer(stateData.issuer)
    ) {
      return failCallback('discovery_failed');
    }

    const [cbTokenCheck, cbJwksCheck] = await Promise.all([
      doc.token_endpoint
        ? assertSafePublicHttpsUrlWithDns(doc.token_endpoint, {
            skipDnsLookup: skipDns,
            label: 'OIDC token_endpoint',
          })
        : Promise.resolve({ ok: false as const, error: 'Missing token_endpoint' }),
      doc.jwks_uri
        ? assertSafePublicHttpsUrlWithDns(doc.jwks_uri, {
            skipDnsLookup: skipDns,
            label: 'OIDC jwks_uri',
          })
        : Promise.resolve({ ok: false as const, error: 'Missing jwks_uri' }),
    ]);

    if (!doc.token_endpoint || !cbTokenCheck.ok || !doc.jwks_uri || !cbJwksCheck.ok) {
      return failCallback('discovery_failed');
    }

    // Resolve per-source OIDC client secret via live Secret Manager (ignoring placeholders!)
    const allSourcesForToken = await services.repo.listIdpSources();
    const tokenExchangeSource = stateData.sourceId
      ? (allSourcesForToken.find((s) => s.sourceId === stateData.sourceId) ?? null)
      : (allSourcesForToken.find((s) => s.isPrimary && s.provider === stateData.provider) ??
        allSourcesForToken.find((s) => s.enabled && s.provider === stateData.provider) ??
        allSourcesForToken.find((s) => s.isPrimary) ??
        null);
    if (
      allSourcesForToken.length > 0 &&
      (!tokenExchangeSource || !tokenExchangeSource.enabled)
    ) {
      return failCallback('idp_source_disabled');
    }
    const resolvedSecret = await resolveIdpSourceClientSecret(
      tokenExchangeSource?.clientSecretRef,
      services.config,
      { fetchImpl, isPrimary: tokenExchangeSource?.isPrimary },
    );

    // Exchange authorization code + PKCE code_verifier at token_endpoint
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: stateData.redirectUri,
      client_id: stateData.clientId,
      code_verifier: stateData.codeVerifier,
    });
    if (resolvedSecret.secret) {
      form.set('client_secret', resolvedSecret.secret);
    }

    let idToken = '';
    let accessToken = '';
    try {
      const tokenRes = await safeFetchPublicHttps(
        doc.token_endpoint,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        },
        {
          fetchImpl: customFetchImpl,
          skipDnsLookup: skipDns,
          timeoutMs: OIDC_FETCH_TIMEOUT_MS,
          maxBytes: OIDC_FETCH_MAX_BYTES,
          label: 'OIDC token_endpoint',
        },
      );
      if (!tokenRes.ok) {
        return failCallback('token_exchange_failed');
      }
      const tokenBody = (await tokenRes.json()) as {
        id_token?: string;
        access_token?: string;
      };
      idToken = tokenBody.id_token?.trim() ?? '';
      accessToken = tokenBody.access_token?.trim() ?? '';
      if (!idToken) {
        return failCallback('token_exchange_failed');
      }
    } catch {
      return failCallback('token_exchange_failed');
    }

    // Fetch JWKS (15-min TTL bounded cache) and cryptographically verify id_token signature, issuer, audience, expiry & nonce
    const expectedIssuer = doc.issuer.trim();
    const acceptedIssuers = Array.from(new Set([expectedIssuer, stateData.issuer.trim()]));
    const jwtIssuerOption = acceptedIssuers.length === 1 ? acceptedIssuers[0] : acceptedIssuers;
    let verifiedPayload: Record<string, unknown>;
    try {
      const fetched = await getCachedOidcJwks(doc.jwks_uri, customFetchImpl, {
        skipDnsLookup: skipDns,
      });
      try {
        const { payload } = await jwtVerify(idToken, fetched.jwks, {
          issuer: jwtIssuerOption,
          audience: stateData.clientId,
          algorithms: ALLOWED_OIDC_ASYMMETRIC_ALGORITHMS,
        });
        verifiedPayload = payload as Record<string, unknown>;
      } catch (verifyErr) {
        if (!fetched.fromCache) {
          throw verifyErr;
        }
        // Key rotation fallback: refresh cached JWKS once before failing
        const refreshed = await getCachedOidcJwks(doc.jwks_uri, customFetchImpl, {
          forceRefresh: true,
          skipDnsLookup: skipDns,
        });
        const { payload } = await jwtVerify(idToken, refreshed.jwks, {
          issuer: jwtIssuerOption,
          audience: stateData.clientId,
          algorithms: ALLOWED_OIDC_ASYMMETRIC_ALGORITHMS,
        });
        verifiedPayload = payload as Record<string, unknown>;
      }
    } catch (err) {
      if ((err as { code?: string })?.code === 'JWKS_FETCH_FAILED') {
        return failCallback('jwks_failed');
      }
      return failCallback('invalid_id_token');
    }

    // OIDC Core §3.1.3.7: require matching azp when multiple aud values exist (or whenever azp is present)
    const hasMultipleAud =
      Array.isArray(verifiedPayload.aud) && verifiedPayload.aud.length > 1;
    const azpClaim =
      typeof verifiedPayload.azp === 'string' ? verifiedPayload.azp.trim() : '';
    if (
      (hasMultipleAud && azpClaim !== stateData.clientId) ||
      (verifiedPayload.azp !== undefined && azpClaim !== stateData.clientId)
    ) {
      return failCallback('invalid_id_token');
    }

    if (
      typeof verifiedPayload.nonce !== 'string' ||
      !timingSafeStringMatch(verifiedPayload.nonce, stateData.nonce)
    ) {
      return failCallback('invalid_nonce');
    }

    const subject = String(verifiedPayload.oid ?? verifiedPayload.sub ?? '').trim();
    if (!subject) {
      return failCallback('missing_email');
    }

    const [idpConfig, allSources, opsSettings] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.listIdpSources(),
      services.repo.getOpsSettings(),
    ]);

    const persistedSource = stateData.sourceId
      ? (allSources.find((s) => s.sourceId === stateData.sourceId) ?? null)
      : (allSources.find((s) => s.isPrimary && s.provider === stateData.provider) ??
        allSources.find((s) => s.enabled && s.provider === stateData.provider) ??
        allSources.find((s) => s.isPrimary) ??
        null);

    if (allSources.length > 0 && (!persistedSource || !persistedSource.enabled)) {
      return failCallback('idp_source_disabled');
    }

    const effectiveSource: IdpSourceConfig =
      persistedSource ?? synthesizeFallbackPrimarySource(idpConfig, stateData.provider);
    const persistedSourceId = persistedSource?.sourceId ?? null;
    const effectiveIdpConfig: IdpConfig = persistedSource
      ? idpSourceToConfig(persistedSource, idpConfig)
      : idpConfig;

    const groupsClaim = effectiveIdpConfig.oidcGroupsClaim || 'groups';
    let groups = extractGroupsFromClaims(verifiedPayload, groupsClaim);
    const citizenIdClaim = (effectiveIdpConfig.oidcCitizenIdClaim ?? '').trim();

    const extractClaimStr = (
      obj: Record<string, unknown> | null,
      claimName: string,
    ): string => {
      if (!obj || !claimName) return '';
      const v = obj[claimName];
      if (typeof v === 'string') return v.trim();
      if (typeof v === 'number' && Number.isFinite(v)) return String(v);
      return '';
    };

    let rawCitizenId = extractClaimStr(verifiedPayload, citizenIdClaim);

    // Fallback 1: query OIDC userinfo_endpoint when ID token omits groups or citizen ID claim
    let userInfoDoc: Record<string, unknown> | null = null;
    const userInfoCheck =
      (groups.length === 0 || (Boolean(citizenIdClaim) && !rawCitizenId)) &&
      Boolean(accessToken) &&
      Boolean(doc.userinfo_endpoint)
        ? await assertSafePublicHttpsUrlWithDns(doc.userinfo_endpoint!, {
            skipDnsLookup: skipDns,
            label: 'OIDC userinfo_endpoint',
          })
        : { ok: false as const, error: 'skipped' };
    const needsUserInfo = userInfoCheck.ok;

    if (needsUserInfo && doc.userinfo_endpoint) {
      try {
        const uiRes = await safeFetchPublicHttps(
          doc.userinfo_endpoint,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${accessToken}` },
          },
          {
            fetchImpl: customFetchImpl,
            skipDnsLookup: skipDns,
            timeoutMs: OIDC_FETCH_TIMEOUT_MS,
            maxBytes: OIDC_FETCH_MAX_BYTES,
            label: 'OIDC userinfo_endpoint',
          },
        );
        if (uiRes.ok) {
          userInfoDoc = (await uiRes.json()) as Record<string, unknown>;
          if (groups.length === 0) {
            groups = extractGroupsFromClaims(userInfoDoc, groupsClaim);
          }
          if (citizenIdClaim && !rawCitizenId) {
            rawCitizenId = extractClaimStr(userInfoDoc, citizenIdClaim);
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }

    let citizenIdHash: string | null = null;
    if (citizenIdClaim && rawCitizenId) {
      try {
        citizenIdHash = services.brokerCrypto.hashCitizenId(rawCitizenId);
      } catch {
        return failCallback('invalid_citizen_id');
      }
    } else if (opsSettings.requireCitizenIdDedup && citizenIdClaim) {
      return failCallback('missing_citizen_id');
    }

    const rawEmail =
      verifiedPayload.email ??
      verifiedPayload.preferred_username ??
      verifiedPayload.upn ??
      userInfoDoc?.email ??
      '';
    let email = String(rawEmail).trim().toLowerCase();
    if ((!email || !email.includes('@')) && citizenIdHash) {
      email = `citizen-${citizenIdHash.slice(0, 16)}@citizen.gov.local`;
    }
    if (!email || !email.includes('@')) {
      return failCallback('missing_email');
    }

    // Microsoft Entra ID v2 ID tokens omit `email_verified` by default on verified tenant accounts;
    // accept verified tenant claims when `email_verified !== false` while strictly rejecting `false`.
    if (verifiedPayload.email_verified === false || userInfoDoc?.email_verified === false) {
      return failCallback('email_unverified');
    }
    const isEntraTenantIssuer =
      stateData.provider === 'entra_id' ||
      /^https:\/\/login\.microsoftonline\.com\/[^/]+\/v2\.0\/?$/i.test(expectedIssuer);
    const emailVerified =
      verifiedPayload.email_verified === true ||
      userInfoDoc?.email_verified === true ||
      (isEntraTenantIssuer &&
        verifiedPayload.email_verified !== false &&
        userInfoDoc?.email_verified !== false);

    if (isEntraTenantIssuer) {
      const configuredTenantId = (effectiveSource.entraTenantId || '').trim().toLowerCase();
      const tokenTid =
        typeof verifiedPayload.tid === 'string' ? verifiedPayload.tid.trim().toLowerCase() : '';
      if (
        configuredTenantId &&
        !['common', 'organizations', 'consumers'].includes(configuredTenantId) &&
        tokenTid !== configuredTenantId
      ) {
        return failCallback('domain_mismatch');
      }
    }

    if (stateData.provider === 'gcp_cloud_identity') {
      if (!emailVerified) {
        return failCallback('email_unverified');
      }
      const requiredDomain = (
        effectiveIdpConfig.gcpDomain ||
        (effectiveSource.isPrimary ? services.config.oidcGcpDomain : '') ||
        ''
      )
        .trim()
        .toLowerCase();
      if (requiredDomain) {
        const hd =
          typeof verifiedPayload.hd === 'string'
            ? verifiedPayload.hd.trim().toLowerCase()
            : '';
        if (hd !== requiredDomain) {
          return failCallback('domain_mismatch');
        }
      }
    }

    if (!isEmailDomainAllowedForSource(email, effectiveSource)) {
      return failCallback('domain_mismatch');
    }

    const mappings = await services.repo.listIdpGroupMappings();
    const sourcesWithSameProvider = allSources.filter((s) => s.provider === stateData.provider);
    const isSoleOrPrimaryForProvider =
      effectiveSource.isPrimary || sourcesWithSameProvider.length <= 1;
    const sourceMappings = mappings.filter((m) => {
      if (m.sourceId) {
        return m.sourceId === effectiveSource.sourceId && m.idpProvider === stateData.provider;
      }
      return m.idpProvider === stateData.provider && isSoleOrPrimaryForProvider;
    });
    const effectiveRoleManagementMode = resolveEffectiveRoleManagementMode({
      configuredMode:
        effectiveSource.roleManagementMode ??
        effectiveIdpConfig.roleManagementMode ??
        idpConfig.roleManagementMode ??
        'platform_managed',
      sourceMappingsCount: sourceMappings.length,
      unmappedUserPolicy: effectiveIdpConfig.unmappedUserPolicy,
      explicitlyPlatformManaged: await isExplicitPlatformManagedMode(
        services.repo,
        effectiveSource.sourceId,
      ),
    });

    // Fallback 2: Google Cloud Identity live group lookup (only used in idp_group_mapped mode)
    if (
      effectiveRoleManagementMode !== 'platform_managed' &&
      groups.length === 0 &&
      stateData.provider === 'gcp_cloud_identity'
    ) {
      const lookup = await services.idpDirectorySync.lookupUserGroups(effectiveIdpConfig, email);
      if (lookup.groups.length > 0) {
        groups = lookup.groups;
      }
    }

    // In platform_managed mode, never derive or overwrite role/team from IdP group mappings
    const matchedMapping =
      effectiveRoleManagementMode === 'platform_managed'
        ? null
        : services.idpAdapter.resolveMappingForGroups(
            stateData.provider,
            groups,
            sourceMappings,
            persistedSourceId,
          ).primary;

    const displayName =
      (typeof verifiedPayload.name === 'string' && verifiedPayload.name.trim()) ||
      (typeof userInfoDoc?.name === 'string' && userInfoDoc.name.trim()) ||
      deriveDisplayName(email);
    const nowIso = new Date().toISOString();

    let defaultPolicy = {
      monthlyUsdLimit: opsSettings.defaultUserMonthlyUsdLimit ?? 100,
      dailyUsdLimit:
        opsSettings.defaultUserDailyUsdLimit !== undefined
          ? opsSettings.defaultUserDailyUsdLimit
          : (25 as number | null),
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
    };
    try {
      const starterDefault = loadStarterBootstrapConfig(services.config).defaultUserPolicy;
      defaultPolicy = {
        ...starterDefault,
        monthlyUsdLimit:
          opsSettings.defaultUserMonthlyUsdLimit ?? starterDefault.monthlyUsdLimit,
        dailyUsdLimit:
          opsSettings.defaultUserDailyUsdLimit !== undefined
            ? opsSettings.defaultUserDailyUsdLimit
            : starterDefault.dailyUsdLimit,
      };
    } catch {
      // Fallback to live opsSettings defaults
    }

    // Strict 1-Citizen = 1-Grant deduplication guard when requireCitizenIdDedup is enabled
    if (citizenIdHash) {
      const existingByCitizen = await services.repo.getUserByCitizenIdHash(citizenIdHash);
      if (
        existingByCitizen &&
        opsSettings.requireCitizenIdDedup &&
        existingByCitizen.idpSubject !== subject &&
        existingByCitizen.email.toLowerCase() !== email
      ) {
        return failCallback('duplicate_citizen');
      }
    }

    // Multi-IdP canonical user resolution (1 canonical user = 1 budget cap across linked sources)
    const resolution = await resolveCanonicalUserForSource({
      repo: services.repo,
      source: effectiveSource,
      idpSubject: subject,
      email,
      emailVerified,
      citizenIdHash,
      accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
      sources: allSources,
    });

    if (resolution.outcome === 'conflict') {
      if (resolution.reason === 'email_not_verified') {
        return failCallback('email_unverified');
      }
      if (resolution.reason === 'email_domain_not_allowed') {
        return failCallback('domain_mismatch');
      }
      if (resolution.reason === 'privileged_account_link_denied') {
        return failCallback('account_link_denied');
      }
      return failCallback('identity_conflict');
    }

    // Interactive SSO Login Test mode (`?mode=test`):
    // Verifies full OIDC exchange, claims, domain, and org_admin eligibility without overwriting
    // the admin's active `agy_session` cookie, then stamps per-source verification timestamps.
    if (stateData.mode === 'test') {
      const currentCaller = await resolveCurrentOrgAdminCaller(req, services);
      if (services.config.authMode !== 'dev_open') {
        if (
          !currentCaller ||
          currentCaller.status !== 'active' ||
          currentCaller.role !== 'org_admin' ||
          (stateData.initiatorUserId && currentCaller.userId !== stateData.initiatorUserId)
        ) {
          return failCallback('admin_session_required');
        }
      }

      if (resolution.user) {
        if (resolution.user.status !== 'active') {
          return failCallback('account_inactive');
        }
        const existingTeam = await services.repo.getTeam(resolution.user.teamId);
        if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
          return failCallback('cohort_expired');
        }
      } else if (stateData.provider === 'generic_oidc' && emailVerified !== true) {
        return failCallback('email_unverified');
      } else if (!matchedMapping && effectiveIdpConfig.unmappedUserPolicy !== 'jit_default_team') {
        return failCallback('unmapped_group');
      }

      const resolvedIsOrgAdmin = Boolean(
        matchedMapping?.assignedRole === 'org_admin' ||
          (resolution.user &&
            resolution.user.role === 'org_admin' &&
            resolution.user.status === 'active'),
      );

      if (persistedSourceId) {
        await services.repo.recordIdpSourceSsoVerification(persistedSourceId, {
          verifiedAt: nowIso,
          isOrgAdmin: resolvedIsOrgAdmin,
          email,
        });
      } else if (resolvedIsOrgAdmin) {
        await services.repo.recordVerifiedAdminSsoLogin(email, nowIso);
      }

      await recordAdminAudit(services, req, {
        action: 'auth.sso_interactive_test',
        targetType: 'idp_source',
        targetId: persistedSourceId ?? effectiveSource.sourceId,
        actorEmail: currentCaller?.email ?? email,
        actorRole: currentCaller?.role ?? 'org_admin',
        summary: `Interactive OIDC SSO test for '${effectiveSource.name}' completed for '${email}' (isOrgAdmin=${resolvedIsOrgAdmin})`,
        after: {
          sourceId: effectiveSource.sourceId,
          provider: stateData.provider,
          verifiedEmail: email,
          isOrgAdmin: resolvedIsOrgAdmin,
          verifiedAt: nowIso,
        },
      });

      if (!resolvedIsOrgAdmin) {
        return failCallback('not_org_admin');
      }

      return redirectTestResult(reply, 'pass', clearStateCookie, {
        returnTo: stateData.returnTo,
        sourceId: effectiveSource.sourceId,
        verifiedEmail: email,
      });
    }

    let user: User | null = resolution.user;
    if (user && citizenIdHash && user.citizenIdHash && user.citizenIdHash !== citizenIdHash) {
      return failCallback('citizen_id_conflict');
    }

    if (user) {
      const existingUser = user;
      if (existingUser.status !== 'active') {
        return failCallback('account_inactive');
      }
      const existingTeam = await services.repo.getTeam(existingUser.teamId);
      if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
        return failCallback('cohort_expired');
      }
      const citizenPatch =
        citizenIdHash && !existingUser.citizenIdHash ? { citizenIdHash } : {};
      const migratingFromLocal =
        isStandaloneIdpProvider(existingUser.idpProvider) &&
        isExternalIdpProvider(stateData.provider);

      const existingIdentities = await services.repo.listUserIdentities(existingUser.userId);
      const authoritativeSource =
        (existingUser.authoritativeSourceId
          ? allSources.find((s) => s.sourceId === existingUser.authoritativeSourceId)
          : undefined) ??
        (() => {
          const authId = existingIdentities.find(
            (id) => id.isAuthoritative && id.status === 'active' && Boolean(id.sourceId),
          );
          return authId?.sourceId
            ? allSources.find((s) => s.sourceId === authId.sourceId)
            : undefined;
        })() ??
        allSources.find((s) => s.provider === existingUser.idpProvider && s.isPrimary) ??
        allSources.find((s) => s.provider === existingUser.idpProvider) ??
        null;

      if (matchedMapping) {
        const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
        if (targetTeam) {
          if (isCohortExpired(targetTeam.expiresAt)) {
            return failCallback('cohort_expired');
          }
          // ONB-02: Never demote the last active org_admin during OIDC SSO group sync
          const isLastOrgAdmin =
            user.role === 'org_admin' &&
            (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, 'developer', user.status));
          const userWithResolvedAuthority: User =
            !user.authoritativeSourceId && authoritativeSource
              ? { ...user, authoritativeSourceId: authoritativeSource.sourceId }
              : user;

          const membershipRes = resolveMultiSourceMembershipChange({
            existingUser: userWithResolvedAuthority,
            incomingSource: effectiveSource,
            incomingMapping: {
              teamId: targetTeam.teamId,
              buId: targetTeam.buId,
              role: matchedMapping.assignedRole,
            },
            authoritativeSource,
            conflictPolicy: idpConfig.multiIdpConflictPolicy ?? 'source_priority',
            isLastOrgAdmin,
          });

          const nextDisplayName = membershipRes.incomingIsAuthoritative
            ? displayName
            : user.displayName;
          const nextConflict = membershipRes.flagConflict
            ? true
            : membershipRes.clearConflict
              ? false
              : Boolean(user.identityConflict);
          const nextConflictDetail = membershipRes.flagConflict
            ? membershipRes.conflictDetail
            : membershipRes.clearConflict
              ? null
              : (user.identityConflictDetail ?? null);
          const nextAuthoritativeSourceId = persistedSource
            ? membershipRes.nextAuthoritativeSourceId
            : (user.authoritativeSourceId ?? null);

          if (migratingFromLocal && persistedSource) {
            const linked = await linkLocalUserToExternalIdpSource({
              repo: services.repo,
              user,
              source: persistedSource,
              idpSubject: subject,
              externalEmail: email,
              emailVerified,
              isAuthoritative: true,
              lastGroups: groups,
              lastSeenAt: nowIso,
              extraUserPatch: {
                displayName: nextDisplayName,
                buId: membershipRes.nextBuId,
                teamId: membershipRes.nextTeamId,
                role: membershipRes.nextRole,
                identityConflict: nextConflict,
                identityConflictDetail: nextConflictDetail
                  ? nextConflictDetail.slice(0, 500)
                  : null,
                ...citizenPatch,
                lastIdpSyncAt: nowIso,
              },
            });
            user = linked.user;
          } else {
            user =
              (await services.repo.updateUser(user.userId, {
                displayName: nextDisplayName,
                buId: membershipRes.nextBuId,
                teamId: membershipRes.nextTeamId,
                role: membershipRes.nextRole,
                ...(migratingFromLocal
                  ? { idpProvider: stateData.provider, idpSubject: subject }
                  : {}),
                authoritativeSourceId: nextAuthoritativeSourceId,
                identityConflict: nextConflict,
                identityConflictDetail: nextConflictDetail
                  ? nextConflictDetail.slice(0, 500)
                  : null,
                ...citizenPatch,
                lastIdpSyncAt: nowIso,
              })) ?? user;

            await services.repo.upsertUserIdentity({
              userId: user.userId,
              sourceId: persistedSourceId,
              idpProvider: stateData.provider,
              idpSubject: subject,
              externalEmail: email,
              emailVerified,
              isAuthoritative: migratingFromLocal ? true : membershipRes.incomingIsAuthoritative,
              status: 'active',
              lastGroups: groups,
              lastSeenAt: nowIso,
            });
          }
        } else if (migratingFromLocal && persistedSource) {
          const linked = await linkLocalUserToExternalIdpSource({
            repo: services.repo,
            user,
            source: persistedSource,
            idpSubject: subject,
            externalEmail: email,
            emailVerified,
            isAuthoritative: true,
            lastGroups: groups,
            lastSeenAt: nowIso,
            extraUserPatch: {
              ...citizenPatch,
              lastIdpSyncAt: nowIso,
            },
          });
          user = linked.user;
        } else {
          user =
            (await services.repo.updateUser(user.userId, {
              ...(migratingFromLocal
                ? { idpProvider: stateData.provider, idpSubject: subject }
                : {}),
              ...citizenPatch,
              lastIdpSyncAt: nowIso,
            })) ?? user;
          const incomingIsAuthoritative =
            migratingFromLocal ||
            !user.authoritativeSourceId ||
            (persistedSourceId !== null && user.authoritativeSourceId === persistedSourceId);
          await services.repo.upsertUserIdentity({
            userId: user.userId,
            sourceId: persistedSourceId,
            idpProvider: stateData.provider,
            idpSubject: subject,
            externalEmail: email,
            emailVerified,
            isAuthoritative: incomingIsAuthoritative,
            status: 'active',
            lastGroups: groups,
            lastSeenAt: nowIso,
          });
        }
      } else if (migratingFromLocal && persistedSource) {
        const linked = await linkLocalUserToExternalIdpSource({
          repo: services.repo,
          user,
          source: persistedSource,
          idpSubject: subject,
          externalEmail: email,
          emailVerified,
          isAuthoritative: true,
          lastGroups: groups,
          lastSeenAt: nowIso,
          extraUserPatch: {
            ...citizenPatch,
            lastIdpSyncAt: nowIso,
          },
        });
        user = linked.user;
      } else {
        const incomingIsAuthoritative =
          migratingFromLocal ||
          !authoritativeSource ||
          (persistedSourceId !== null && authoritativeSource.sourceId === persistedSourceId);
        const authPatch =
          !user.authoritativeSourceId && incomingIsAuthoritative && persistedSourceId
            ? { authoritativeSourceId: persistedSourceId }
            : {};
        user =
          (await services.repo.updateUser(user.userId, {
            ...(migratingFromLocal
              ? { idpProvider: stateData.provider, idpSubject: subject }
              : {}),
            ...citizenPatch,
            ...authPatch,
            lastIdpSyncAt: nowIso,
          })) ?? user;
        await services.repo.upsertUserIdentity({
          userId: user.userId,
          sourceId: persistedSourceId,
          idpProvider: stateData.provider,
          idpSubject: subject,
          externalEmail: email,
          emailVerified,
          isAuthoritative: incomingIsAuthoritative,
          status: 'active',
          lastGroups: groups,
          lastSeenAt: nowIso,
        });
      }
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (matchedMapping) {
      if (stateData.provider === 'generic_oidc' && emailVerified !== true) {
        return failCallback('email_unverified');
      }
      const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
      if (!targetTeam || !targetTeam.active) {
        return failCallback('team_unavailable');
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return failCallback('cohort_expired');
      }
      try {
        user = await services.repo.createUser({
          email,
          displayName,
          orgId: targetTeam.orgId,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          role: matchedMapping.assignedRole,
          status: 'active',
          statusSource: 'idp',
          idpProvider: stateData.provider,
          idpSubject: subject,
          ...(citizenIdHash ? { citizenIdHash } : {}),
          authoritativeSourceId: persistedSourceId,
          identityConflict: false,
          identityConflictDetail: null,
          lastIdpSyncAt: nowIso,
        });
      } catch {
        const racedByHash = citizenIdHash
          ? await services.repo.getUserByCitizenIdHash(citizenIdHash)
          : null;
        if (
          racedByHash &&
          opsSettings.requireCitizenIdDedup &&
          racedByHash.idpSubject !== subject &&
          racedByHash.email.toLowerCase() !== email
        ) {
          return failCallback('duplicate_citizen');
        }
        const reResolved = await resolveCanonicalUserForSource({
          repo: services.repo,
          source: effectiveSource,
          idpSubject: subject,
          email,
          emailVerified,
          citizenIdHash,
          accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
          sources: allSources,
        });
        if (reResolved.outcome === 'conflict' || !reResolved.user) {
          return failCallback('provisioning_failed');
        }
        const raced = reResolved.user;
        if (raced.status !== 'active') {
          return failCallback('account_inactive');
        }
        const racedTeam = await services.repo.getTeam(raced.teamId);
        if (!racedTeam || !racedTeam.active || isCohortExpired(racedTeam.expiresAt)) {
          return failCallback('cohort_expired');
        }
        user = raced;
      }
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: persistedSourceId,
        idpProvider: stateData.provider,
        idpSubject: subject,
        externalEmail: email,
        emailVerified,
        isAuthoritative:
          !user.authoritativeSourceId || user.authoritativeSourceId === persistedSourceId,
        status: 'active',
        lastGroups: groups,
        lastSeenAt: nowIso,
      });
      if (!(await services.repo.getBudgetPolicy('user', user.userId))) {
        const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
          monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
          dailyUsdLimit: defaultPolicy.dailyUsdLimit,
          alertPct1: defaultPolicy.alertPct1,
          alertPct2: defaultPolicy.alertPct2,
          downgradePct: defaultPolicy.downgradePct,
          hardStopPct: defaultPolicy.hardStopPct,
          downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy: `oidc-sso:${matchedMapping.idpGroupId}`,
        });
        await services.budgetEngine.syncPolicyToRedis(policy);
      }
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else if (effectiveIdpConfig.unmappedUserPolicy === 'jit_default_team') {
      if (stateData.provider === 'generic_oidc' && emailVerified !== true) {
        return failCallback('email_unverified');
      }
      const teams = await services.repo.listTeams();
      const preferredDefaultTeamId = effectiveIdpConfig.defaultTeamId ?? idpConfig.defaultTeamId;
      const targetTeam =
        (preferredDefaultTeamId
          ? teams.find((t) => t.teamId === preferredDefaultTeamId && t.active)
          : null) ??
        teams.find((t) => t.active) ??
        null;
      if (!targetTeam) {
        return failCallback('team_unavailable');
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return failCallback('cohort_expired');
      }
      try {
        user = await services.repo.createUser({
          email,
          displayName,
          orgId: targetTeam.orgId,
          buId: targetTeam.buId,
          teamId: targetTeam.teamId,
          role: 'developer',
          status: 'active',
          statusSource: 'idp',
          idpProvider: stateData.provider,
          idpSubject: subject,
          ...(citizenIdHash ? { citizenIdHash } : {}),
          authoritativeSourceId: persistedSourceId,
          identityConflict: false,
          identityConflictDetail: null,
          lastIdpSyncAt: nowIso,
        });
      } catch {
        const racedByHash = citizenIdHash
          ? await services.repo.getUserByCitizenIdHash(citizenIdHash)
          : null;
        if (
          racedByHash &&
          opsSettings.requireCitizenIdDedup &&
          racedByHash.idpSubject !== subject &&
          racedByHash.email.toLowerCase() !== email
        ) {
          return failCallback('duplicate_citizen');
        }
        const reResolved = await resolveCanonicalUserForSource({
          repo: services.repo,
          source: effectiveSource,
          idpSubject: subject,
          email,
          emailVerified,
          citizenIdHash,
          accountLinkingPolicy: idpConfig.accountLinkingPolicy ?? 'verified_email',
          sources: allSources,
        });
        if (reResolved.outcome === 'conflict' || !reResolved.user) {
          return failCallback('provisioning_failed');
        }
        const raced = reResolved.user;
        if (raced.status !== 'active') {
          return failCallback('account_inactive');
        }
        const racedTeam = await services.repo.getTeam(raced.teamId);
        if (!racedTeam || !racedTeam.active || isCohortExpired(racedTeam.expiresAt)) {
          return failCallback('cohort_expired');
        }
        user = raced;
      }
      await services.repo.upsertUserIdentity({
        userId: user.userId,
        sourceId: persistedSourceId,
        idpProvider: stateData.provider,
        idpSubject: subject,
        externalEmail: email,
        emailVerified,
        isAuthoritative:
          !user.authoritativeSourceId || user.authoritativeSourceId === persistedSourceId,
        status: 'active',
        lastGroups: groups,
        lastSeenAt: nowIso,
      });
      if (!(await services.repo.getBudgetPolicy('user', user.userId))) {
        const policy = await services.repo.upsertBudgetPolicy('user', user.userId, {
          monthlyUsdLimit: defaultPolicy.monthlyUsdLimit,
          dailyUsdLimit: defaultPolicy.dailyUsdLimit,
          alertPct1: defaultPolicy.alertPct1,
          alertPct2: defaultPolicy.alertPct2,
          downgradePct: defaultPolicy.downgradePct,
          hardStopPct: defaultPolicy.hardStopPct,
          downgradeMap: { ...DEFAULT_DOWNGRADE_MAP },
          updatedBy: 'oidc-sso-jit-default-team',
        });
        await services.budgetEngine.syncPolicyToRedis(policy);
      }
      await services.budgetEngine.syncUserIdentityToRedis(user);
    } else {
      return failCallback('unmapped_group', { email });
    }

    // Record per-source SSO verification (stamps lastVerifiedAdminSsoAt when user is org_admin)
    if (persistedSourceId) {
      await services.repo.recordIdpSourceSsoVerification(persistedSourceId, {
        verifiedAt: nowIso,
        isOrgAdmin: user.role === 'org_admin',
        email: user.email,
      });
    } else if (user.role === 'org_admin') {
      await services.repo.recordVerifiedAdminSsoLogin(user.email, nowIso);
    }

    const sessionToken = await createSessionToken(user, services.sessionSecret, {
      authMethod: 'oidc',
    });
    const sessionCookie = buildSessionCookieHeader(sessionToken, { secure });
    reply.header('Set-Cookie', [clearStateCookie, sessionCookie]);
    reply.header('Cache-Control', 'no-store');
    return reply.code(302).redirect(stateData.returnTo || '/');
  });
}
