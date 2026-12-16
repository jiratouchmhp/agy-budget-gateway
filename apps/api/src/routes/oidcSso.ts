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
  type User,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import { loadStarterBootstrapConfig } from '../db/bootstrap.js';
import { extractGroupsFromClaims } from '../services/idpAdapter.js';
import type { FetchImpl } from '../services/litellmClient.js';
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

  // Step 1 of Browser OIDC Authorization Code + PKCE Flow
  app.get('/api/v1/auth/oidc/start', async (req, reply) => {
    const [idpConfig, opsSettings] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.getOpsSettings(),
    ]);

    const resolved = resolveOidcClientConfig(idpConfig, services.config);
    if (!resolved || !resolved.issuer || !resolved.clientId) {
      return reply.code(400).send({
        error:
          'Enterprise OIDC SSO is not configured for the active identity provider. Configure an HTTPS issuer URL and Client ID in Identity & Access or Onboarding Step 1.',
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
    const configuredScopes = (idpConfig.oidcScopes ?? '').trim();
    const effectiveScopes =
      configuredScopes ||
      (resolved.provider === 'generic_oidc'
        ? 'openid email profile groups'
        : 'openid email profile');
    authUrl.searchParams.set('scope', effectiveScopes);
    const configuredAcrValues = (idpConfig.oidcAcrValues ?? '').trim();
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

    // Exchange authorization code + PKCE code_verifier at token_endpoint
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: stateData.redirectUri,
      client_id: stateData.clientId,
      code_verifier: stateData.codeVerifier,
    });
    if (services.config.oidcClientSecret) {
      form.set('client_secret', services.config.oidcClientSecret);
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

    const [idpConfig, opsSettings] = await Promise.all([
      services.repo.getIdpConfig(),
      services.repo.getOpsSettings(),
    ]);

    const groupsClaim = idpConfig.oidcGroupsClaim || 'groups';
    let groups = extractGroupsFromClaims(verifiedPayload, groupsClaim);
    const citizenIdClaim = (idpConfig.oidcCitizenIdClaim ?? '').trim();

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
      const requiredDomain = (idpConfig.gcpDomain || services.config.oidcGcpDomain || '')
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

    // Fallback 2: Google Cloud Identity live group lookup
    if (groups.length === 0 && stateData.provider === 'gcp_cloud_identity') {
      const lookup = await services.idpDirectorySync.lookupUserGroups(idpConfig, email);
      if (lookup.groups.length > 0) {
        groups = lookup.groups;
      }
    }

    const mappings = await services.repo.listIdpGroupMappings();
    const matchedMapping = services.idpAdapter.resolveMappingForGroups(
      stateData.provider,
      groups,
      mappings,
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

    // Strict 1-Citizen = 1-Grant lookup: match citizenIdHash first, then immutable (provider, subject).
    // ACC-07: Only link to an existing account by email when email_verified === true (strictly true)
    // AND the existing account has role === 'developer' (never hijack org_admin/bu_admin/team_manager).
    let user: User | null = null;
    if (citizenIdHash) {
      const existingByCitizen = await services.repo.getUserByCitizenIdHash(citizenIdHash);
      if (existingByCitizen) {
        if (
          opsSettings.requireCitizenIdDedup &&
          existingByCitizen.idpSubject !== subject &&
          existingByCitizen.email.toLowerCase() !== email
        ) {
          return redirectWithError(reply, 'duplicate_citizen', clearStateCookie);
        }
        user = existingByCitizen;
      }
    }
    if (!user) {
      user = await services.repo.getUserByIdpSubject(stateData.provider, subject);
    }
    if (!user) {
      const byEmail = await services.repo.getUserByEmail(email);
      if (byEmail) {
        if (emailVerified !== true) {
          return redirectWithError(reply, 'email_unverified', clearStateCookie);
        }
        if (byEmail.role !== 'developer') {
          return redirectWithError(reply, 'account_link_denied', clearStateCookie);
        }
        user = byEmail;
      }
    }
    if (user && citizenIdHash && user.citizenIdHash && user.citizenIdHash !== citizenIdHash) {
      return redirectWithError(reply, 'citizen_id_conflict', clearStateCookie);
    }

    if (user) {
      if (user.status !== 'active') {
        return redirectWithError(reply, 'account_inactive', clearStateCookie);
      }
      const existingTeam = await services.repo.getTeam(user.teamId);
      if (existingTeam && isCohortExpired(existingTeam.expiresAt)) {
        return redirectWithError(reply, 'cohort_expired', clearStateCookie);
      }
      const citizenPatch =
        citizenIdHash && !user.citizenIdHash ? { citizenIdHash } : {};
      if (matchedMapping) {
        const targetTeam = await services.repo.getTeam(matchedMapping.teamId);
        if (targetTeam) {
          if (isCohortExpired(targetTeam.expiresAt)) {
            return redirectWithError(reply, 'cohort_expired', clearStateCookie);
          }
          // ONB-02: Never demote the last active org_admin during OIDC SSO group sync
          let nextRole = matchedMapping.assignedRole;
          if (
            user.role === 'org_admin' &&
            nextRole !== 'org_admin' &&
            (await wouldLeaveZeroActiveOrgAdmins(services, user.userId, nextRole, user.status))
          ) {
            nextRole = 'org_admin';
          }
          user =
            (await services.repo.updateUser(user.userId, {
              displayName,
              buId: targetTeam.buId,
              teamId: targetTeam.teamId,
              role: nextRole,
              ...citizenPatch,
              lastIdpSyncAt: nowIso,
            })) ?? user;
        }
      } else {
        user =
          (await services.repo.updateUser(user.userId, {
            ...citizenPatch,
            lastIdpSyncAt: nowIso,
          })) ?? user;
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
          idpProvider: stateData.provider,
          idpSubject: subject,
          ...(citizenIdHash ? { citizenIdHash } : {}),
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
    } else if (idpConfig.unmappedUserPolicy === 'jit_default_team') {
      const teams = await services.repo.listTeams();
      const targetTeam =
        (idpConfig.defaultTeamId
          ? teams.find((t) => t.teamId === idpConfig.defaultTeamId && t.active)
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
          idpProvider: stateData.provider,
          idpSubject: subject,
          ...(citizenIdHash ? { citizenIdHash } : {}),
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
