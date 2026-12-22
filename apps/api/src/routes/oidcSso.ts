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
import type { AppConfig } from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import { extractGroupsFromClaims } from '../services/idpAdapter.js';
import { resolveIdpClientSecret } from '../services/idpDirectorySync.js';
import type { FetchImpl } from '../services/litellmClient.js';
import {
  idpSourceToConfig,
  isExplicitPlatformManagedMode,
  resolveCanonicalUserForSource,
  resolveEffectiveRoleManagementMode,
  resolveMultiSourceMembershipChange,
} from '../services/multiIdpUserResolver.js';
import {
  buildSessionCookieHeader,
  createSessionToken,
  parseCookieHeader,
} from '../services/sessionAuth.js';
import {
  isCohortExpired,
  wouldLeaveZeroActiveOrgAdmins,
  type AppServices,
} from './context.js';

export const OIDC_STATE_COOKIE_NAME = 'agy_oidc_state';
const OIDC_STATE_TTL_SECONDS = 10 * 60; // 10 minutes
const OIDC_STATE_ISSUER = 'agy-control-plane';
const OIDC_STATE_AUDIENCE = 'agy-oidc-state';
const OIDC_FETCH_TIMEOUT_MS = 8_000;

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
    lastSyncMode: idpConfig.lastSyncMode ?? null,
    lastSyncGroupsDiscovered: idpConfig.lastSyncGroupsDiscovered ?? null,
    lastOffboardSkippedReason: idpConfig.lastOffboardSkippedReason ?? null,
    createdAt: idpConfig.updatedAt,
    updatedAt: idpConfig.updatedAt,
  };
}

function deriveControlPlaneOrigin(
  req: FastifyRequest,
  configuredControlPlaneHost: string,
): string {
  const rawFwdHost = req.headers['x-forwarded-host'];
  const fwdHost = (Array.isArray(rawFwdHost) ? rawFwdHost[0] : rawFwdHost)?.split(',')[0]?.trim();
  const rawHost = req.headers.host;
  const headerHost = fwdHost || (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim() || '';

  const rawProto = req.headers['x-forwarded-proto'];
  const proto =
    (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim() ||
    req.protocol ||
    'https';

  if (headerHost && headerHost !== 'localhost:80') {
    try {
      return new URL(`${proto}://${headerHost}`).origin;
    } catch {
      // Fall through to configured host
    }
  }

  try {
    return new URL(configuredControlPlaneHost).origin;
  } catch {
    return 'http://localhost:8080';
  }
}

async function fetchDiscoveryDocument(
  issuer: string,
  fetchImpl: FetchImpl,
): Promise<OidcDiscoveryDoc> {
  if (!isSafeHttpsIssuerUrl(issuer)) {
    throw new Error('OIDC issuer URL must be a safe public https:// URL');
  }
  const discoveryUrl = `${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
  const res = await fetchImpl(discoveryUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
  });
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

export function registerOidcSsoRoutes(app: FastifyInstance, services: AppServices): void {
  const getFetch = (): FetchImpl => services.oidcFetchImpl ?? fetch;

  // Step 1 of Browser OIDC Authorization Code + PKCE Flow (supports optional ?sourceId=<id> for Multi-IdP)
  app.get<{ Querystring: { sourceId?: string } }>('/api/v1/auth/oidc/start', async (req, reply) => {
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
    } else {
      const primarySource = allSources.find((s) => s.isPrimary) ?? allSources[0] ?? null;
      resolved = resolveOidcClientConfig(idpConfig, services.config);
      resolvedSourceId = primarySource?.sourceId ?? null;
    }

    if (!resolved || !resolved.issuer || !resolved.clientId) {
      return reply.code(400).send({
        error:
          'Enterprise OIDC SSO is not configured for the selected identity provider. Configure an HTTPS issuer URL and Client ID in Identity & Access or Onboarding Step 1.',
        code: 'OIDC_NOT_CONFIGURED',
      });
    }
    if (!isSafeHttpsIssuerUrl(resolved.issuer)) {
      return reply.code(400).send({
        error: 'Configured OIDC issuer URL failed HTTPS/SSRF safety validation',
        code: 'INVALID_ISSUER_URL',
      });
    }

    let doc: OidcDiscoveryDoc;
    try {
      doc = await fetchDiscoveryDocument(resolved.issuer, getFetch());
    } catch (err) {
      return reply.code(502).send({
        error: err instanceof Error ? err.message : 'Failed to fetch OIDC discovery document',
        code: 'OIDC_DISCOVERY_FAILED',
      });
    }

    if (!doc.authorization_endpoint || !isSafeHttpsIssuerUrl(doc.authorization_endpoint)) {
      return reply.code(502).send({
        error: 'OIDC discovery document missing a safe HTTPS authorization_endpoint',
        code: 'OIDC_DISCOVERY_INVALID',
      });
    }
    if (!doc.token_endpoint || !isSafeHttpsIssuerUrl(doc.token_endpoint)) {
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

    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    reply.header('Set-Cookie', buildOidcStateCookieHeader(stateJwt, secure));
    return reply.code(302).redirect(authUrl.toString());
  });

  // Step 2 of Browser OIDC Authorization Code + PKCE Flow
  app.get<{
    Querystring: { code?: string; state?: string; error?: string; error_description?: string };
  }>('/api/v1/auth/oidc/callback', async (req, reply) => {
    const secure = isSecureCookieRequest(req, services.config.nodeEnv);
    const clearStateCookie = buildClearOidcStateCookieHeader(secure);

    if (req.query.error) {
      return redirectWithError(reply, 'idp_error', clearStateCookie);
    }

    const code = req.query.code?.trim() ?? '';
    const queryState = req.query.state?.trim() ?? '';
    const cookies = parseCookieHeader(req.headers.cookie);
    const rawStateCookie = cookies[OIDC_STATE_COOKIE_NAME] ?? '';

    if (!code || !queryState || !rawStateCookie) {
      return redirectWithError(reply, 'invalid_state', clearStateCookie);
    }

    let stateData: OidcStatePayload;
    try {
      const stateKey = new TextEncoder().encode(services.sessionSecret);
      const { payload } = await jwtVerify(rawStateCookie, stateKey, {
        algorithms: ['HS256'],
        issuer: OIDC_STATE_ISSUER,
        audience: OIDC_STATE_AUDIENCE,
      });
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
      };
      if (
        !stateData.state ||
        !stateData.nonce ||
        !stateData.codeVerifier ||
        !timingSafeStringMatch(stateData.state, queryState)
      ) {
        return redirectWithError(reply, 'invalid_state', clearStateCookie);
      }
    } catch {
      return redirectWithError(reply, 'invalid_state', clearStateCookie);
    }

    const fetchImpl = getFetch();
    let doc: OidcDiscoveryDoc;
    try {
      doc = await fetchDiscoveryDocument(stateData.issuer, fetchImpl);
    } catch {
      return redirectWithError(reply, 'discovery_failed', clearStateCookie);
    }

    if (
      !doc.token_endpoint ||
      !isSafeHttpsIssuerUrl(doc.token_endpoint) ||
      !doc.jwks_uri ||
      !isSafeHttpsIssuerUrl(doc.jwks_uri)
    ) {
      return redirectWithError(reply, 'discovery_failed', clearStateCookie);
    }

    // Resolve per-source OIDC client secret (env:VAR_NAME or GCP Secret Manager with 5m cache),
    // falling back cleanly to global `services.config.oidcClientSecret`.
    const allSourcesForToken = await services.repo.listIdpSources();
    const tokenExchangeSource = stateData.sourceId
      ? (allSourcesForToken.find((s) => s.sourceId === stateData.sourceId) ?? null)
      : (allSourcesForToken.find((s) => s.isPrimary && s.provider === stateData.provider) ??
        allSourcesForToken.find((s) => s.enabled && s.provider === stateData.provider) ??
        allSourcesForToken.find((s) => s.isPrimary) ??
        null);
    const resolvedSecret = await resolveIdpClientSecret(
      tokenExchangeSource?.clientSecretRef,
      services.config.oidcClientSecret,
      { fetchImpl, nodeEnv: services.config.nodeEnv },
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
      const tokenRes = await fetchImpl(doc.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
      });
      if (!tokenRes.ok) {
        return redirectWithError(reply, 'token_exchange_failed', clearStateCookie);
      }
      const tokenBody = (await tokenRes.json()) as {
        id_token?: string;
        access_token?: string;
      };
      idToken = tokenBody.id_token?.trim() ?? '';
      accessToken = tokenBody.access_token?.trim() ?? '';
      if (!idToken) {
        return redirectWithError(reply, 'token_exchange_failed', clearStateCookie);
      }
    } catch {
      return redirectWithError(reply, 'token_exchange_failed', clearStateCookie);
    }

    // Fetch JWKS and cryptographically verify id_token signature, issuer, audience, expiry & nonce
    let verifiedPayload: Record<string, unknown>;
    try {
      const jwksRes = await fetchImpl(doc.jwks_uri, {
        method: 'GET',
        signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
      });
      if (!jwksRes.ok) {
        return redirectWithError(reply, 'jwks_failed', clearStateCookie);
      }
      const jwksDoc = (await jwksRes.json()) as JSONWebKeySet;
      const localJwks = createLocalJWKSet(jwksDoc);
      const expectedIssuer = doc.issuer || stateData.issuer;
      const { payload } = await jwtVerify(idToken, localJwks, {
        issuer: expectedIssuer,
        audience: stateData.clientId,
      });
      verifiedPayload = payload as Record<string, unknown>;
    } catch {
      return redirectWithError(reply, 'invalid_id_token', clearStateCookie);
    }

    if (
      typeof verifiedPayload.nonce !== 'string' ||
      !timingSafeStringMatch(verifiedPayload.nonce, stateData.nonce)
    ) {
      return redirectWithError(reply, 'invalid_nonce', clearStateCookie);
    }

    const subject = String(verifiedPayload.oid ?? verifiedPayload.sub ?? '').trim();
    if (!subject) {
      return redirectWithError(reply, 'missing_email', clearStateCookie);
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

    if (stateData.sourceId && persistedSource && !persistedSource.enabled) {
      return redirectWithError(reply, 'idp_source_disabled', clearStateCookie);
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
    const needsUserInfo =
      (groups.length === 0 || (Boolean(citizenIdClaim) && !rawCitizenId)) &&
      Boolean(accessToken) &&
      Boolean(doc.userinfo_endpoint) &&
      isSafeHttpsIssuerUrl(doc.userinfo_endpoint ?? '');

    if (needsUserInfo && doc.userinfo_endpoint) {
      try {
        const uiRes = await fetchImpl(doc.userinfo_endpoint, {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
          signal: AbortSignal.timeout(OIDC_FETCH_TIMEOUT_MS),
        });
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
        return redirectWithError(reply, 'invalid_citizen_id', clearStateCookie);
      }
    } else if (opsSettings.requireCitizenIdDedup && citizenIdClaim) {
      return redirectWithError(reply, 'missing_citizen_id', clearStateCookie);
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
      return redirectWithError(reply, 'missing_email', clearStateCookie);
    }

    const emailVerified =
      verifiedPayload.email_verified === true || userInfoDoc?.email_verified === true;

    if (verifiedPayload.email_verified === false) {
      return redirectWithError(reply, 'email_unverified', clearStateCookie);
    }
    if (stateData.provider === 'gcp_cloud_identity') {
      if (!emailVerified) {
        return redirectWithError(reply, 'email_unverified', clearStateCookie);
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
          return redirectWithError(reply, 'domain_mismatch', clearStateCookie);
        }
      }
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
      explicitlyPlatformManaged: isExplicitPlatformManagedMode(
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
          );

    const displayName =
      (typeof verifiedPayload.name === 'string' && verifiedPayload.name.trim()) ||
      (typeof userInfoDoc?.name === 'string' && userInfoDoc.name.trim()) ||
      deriveDisplayName(email);
    const nowIso = new Date().toISOString();

    let defaultPolicy = {
      monthlyUsdLimit: 100,
      dailyUsdLimit: 25 as number | null,
      alertPct1: 70,
      alertPct2: 85,
      downgradePct: 90,
      hardStopPct: 100,
    };
    try {
      defaultPolicy = loadStarterBootstrapConfig(services.config).defaultUserPolicy;
    } catch {
      // Fallback to built-in default user policy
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
        return redirectWithError(reply, 'duplicate_citizen', clearStateCookie);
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
        return redirectWithError(reply, 'email_unverified', clearStateCookie);
      }
      if (resolution.reason === 'email_domain_not_allowed') {
        return redirectWithError(reply, 'domain_mismatch', clearStateCookie);
      }
      if (resolution.reason === 'privileged_account_link_denied') {
        return redirectWithError(reply, 'account_link_denied', clearStateCookie);
      }
      return redirectWithError(reply, 'identity_conflict', clearStateCookie);
    }

    let user: User | null = resolution.user;
    if (user && citizenIdHash && user.citizenIdHash && user.citizenIdHash !== citizenIdHash) {
      return redirectWithError(reply, 'citizen_id_conflict', clearStateCookie);
    }

    if (user) {
      const existingUser = user;
      if (existingUser.status !== 'active') {
        return redirectWithError(reply, 'account_inactive', clearStateCookie);
      }
      const existingTeam = await services.repo.getTeam(existingUser.teamId);
      if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
        return redirectWithError(reply, 'cohort_expired', clearStateCookie);
      }
      const citizenPatch =
        citizenIdHash && !existingUser.citizenIdHash ? { citizenIdHash } : {};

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
            return redirectWithError(reply, 'cohort_expired', clearStateCookie);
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

          user =
            (await services.repo.updateUser(user.userId, {
              displayName: nextDisplayName,
              buId: membershipRes.nextBuId,
              teamId: membershipRes.nextTeamId,
              role: membershipRes.nextRole,
              authoritativeSourceId: nextAuthoritativeSourceId,
              identityConflict: nextConflict,
              identityConflictDetail: nextConflictDetail ? nextConflictDetail.slice(0, 500) : null,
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
            isAuthoritative: membershipRes.incomingIsAuthoritative,
            status: 'active',
            lastGroups: groups,
            lastSeenAt: nowIso,
          });
        } else {
          user =
            (await services.repo.updateUser(user.userId, {
              ...citizenPatch,
              lastIdpSyncAt: nowIso,
            })) ?? user;
          const incomingIsAuthoritative =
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
      } else {
        const incomingIsAuthoritative =
          !authoritativeSource ||
          (persistedSourceId !== null && authoritativeSource.sourceId === persistedSourceId);
        const authPatch =
          !user.authoritativeSourceId && incomingIsAuthoritative && persistedSourceId
            ? { authoritativeSourceId: persistedSourceId }
            : {};
        user =
          (await services.repo.updateUser(user.userId, {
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
      const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
      if (!targetTeam || !targetTeam.active) {
        return redirectWithError(reply, 'team_unavailable', clearStateCookie);
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return redirectWithError(reply, 'cohort_expired', clearStateCookie);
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
          return redirectWithError(reply, 'duplicate_citizen', clearStateCookie);
        }
        const racedBySub = racedByHash
          ? null
          : await services.repo.getUserByIdpSubject(stateData.provider, subject);
        const racedByEmail =
          !racedByHash && !racedBySub && emailVerified === true
            ? await services.repo.getUserByEmail(email)
            : null;
        const raced =
          racedByHash ??
          racedBySub ??
          (racedByEmail && racedByEmail.role === 'developer' ? racedByEmail : null);
        if (!raced) {
          return redirectWithError(reply, 'provisioning_failed', clearStateCookie);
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
      const teams = await services.repo.listTeams();
      const preferredDefaultTeamId = effectiveIdpConfig.defaultTeamId ?? idpConfig.defaultTeamId;
      const targetTeam =
        (preferredDefaultTeamId
          ? teams.find((t) => t.teamId === preferredDefaultTeamId && t.active)
          : null) ??
        teams.find((t) => t.active) ??
        teams[0] ??
        null;
      if (!targetTeam) {
        return redirectWithError(reply, 'team_unavailable', clearStateCookie);
      }
      if (isCohortExpired(targetTeam.expiresAt)) {
        return redirectWithError(reply, 'cohort_expired', clearStateCookie);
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
          return redirectWithError(reply, 'duplicate_citizen', clearStateCookie);
        }
        const racedBySub = racedByHash
          ? null
          : await services.repo.getUserByIdpSubject(stateData.provider, subject);
        const racedByEmail =
          !racedByHash && !racedBySub && emailVerified === true
            ? await services.repo.getUserByEmail(email)
            : null;
        const raced =
          racedByHash ??
          racedBySub ??
          (racedByEmail && racedByEmail.role === 'developer' ? racedByEmail : null);
        if (!raced) {
          return redirectWithError(reply, 'provisioning_failed', clearStateCookie);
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
      return redirectWithError(reply, 'unmapped_group', clearStateCookie, { email });
    }

    // ONB-01: Record verified org_admin SSO sign-in so bootstrap retirement guard unlocks cleanly
    if (user.role === 'org_admin') {
      await services.repo.recordVerifiedAdminSsoLogin(user.email, nowIso);
    }

    const sessionToken = await createSessionToken(user, services.sessionSecret);
    const sessionCookie = buildSessionCookieHeader(sessionToken, { secure });
    reply.header('Set-Cookie', [clearStateCookie, sessionCookie]);
    return reply.code(302).redirect('/');
  });
}
