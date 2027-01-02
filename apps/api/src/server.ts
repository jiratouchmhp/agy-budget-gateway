import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import type { Redis } from 'ioredis';
import { BRAND_NAME, type AuthMethod, type IdpConfig, type User, type UserRole } from '@agy/shared';
import {
  assertSafeProductionAuthConfig,
  isPostgresUrl,
  loadConfig,
  type AppConfig,
  type ServiceAccountRole,
} from './config.js';
import { bootstrapProductionData } from './db/bootstrap.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from './db/repository.js';
import { seedIfEmpty } from './db/seed.js';
import { BigQueryTelemetryService } from './services/bigqueryTelemetry.js';
import { BrokerCryptoService } from './services/brokerCrypto.js';
import {
  BudgetEngine,
  BudgetServiceUnavailableError,
  buildRedisOptions,
} from './services/budgetEngine.js';
import { BudgetSnapshotService } from './services/budgetSnapshot.js';
import { CloudTraceClient } from './services/cloudTraceClient.js';
import { IdpAdapter } from './services/idpAdapter.js';
import { startIdpAutoSyncScheduler } from './services/idpAutoSyncScheduler.js';
import { IdpDirectorySyncService } from './services/idpDirectorySync.js';
import { EvalRunnerJob } from './services/evalRunnerJob.js';
import { LiteLlmClient, LiteLlmUpstreamError, type FetchImpl } from './services/litellmClient.js';
import { startMaintenanceScheduler } from './services/maintenance.js';
import {
  FixedWindowRateLimiter,
  extractClientIp,
  sendRateLimitedReply,
  setAppRateLimiter,
} from './services/rateLimiter.js';
import { bumpFinopsCacheEpoch } from './services/telemetryAggregator.js';
import {
  SESSION_COOKIE_NAME,
  parseCookieHeader,
  resolveSessionSecret,
  verifySessionToken,
} from './services/sessionAuth.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  isAuthenticatedBrokerRelay,
  recordAdminAudit,
  resolveAllowlistedServiceAccountUser,
  resolveTrustedClientIp,
  resolveVerifiedOidcBearerUser,
  setAuthenticatedUser,
  setIapIdentity,
  tryAutoProvisionIapUser,
  verifyIapJwtAssertion,
  type AppServices,
  type IapIdentity,
  type IapJwtVerificationResult,
} from './routes/context.js';
import { registerAccessReviewRoutes } from './routes/accessReviews.js';
import {
  ADMIN_API_TOKEN_PREFIX,
  canOwnerHoldAdminToken,
  hashAdminApiToken,
  parsePatScope,
  registerAdminTokenRoutes,
} from './routes/adminTokens.js';
import { registerAlertRoutes } from './routes/alerts.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { ADMIN_MFA_ROLES, registerAuthRoutes } from './routes/auth.js';
import { registerBudgetLimitRoutes } from './routes/budgetLimits.js';
import { registerBrokerRoutes } from './routes/broker.js';
import { registerDeepDiveRoutes } from './routes/deepDive.js';
import {
  hasRunnerCredentials,
  isEvalRunnerPath,
  registerEvalRunnerRoutes,
} from './routes/evalRunnerRoutes.js';
import { registerEvalRoutes } from './routes/evals.js';
import { registerFinOpsRoutes } from './routes/finops.js';
import { registerFinOpsAdvancedRoutes } from './routes/finopsAdvanced.js';
import { registerHierarchyRoutes } from './routes/hierarchy.js';
import { registerHomeRoutes } from './routes/home.js';
import { registerIdentityRoutes } from './routes/identity.js';
import { registerInboxRoutes } from './routes/inbox.js';
import { registerInternalTelemetryRoutes } from './routes/internalTelemetry.js';
import { registerLiveGatewayRoutes } from './routes/liveGateway.js';
import { registerLogRoutes } from './routes/logs.js';
import { isLocalAuthEnabledForDeployment, registerModelAndOpsRoutes } from './routes/models.js';
import { registerOidcSsoRoutes } from './routes/oidcSso.js';
import { registerOnboardingRoutes } from './routes/onboarding.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerPartnerAuthRoutes } from './routes/partnerAuth.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerSamlSsoRoutes } from './routes/samlSso.js';
import { registerScimRoutes } from './routes/scim.js';
import { registerSeriesRoutes } from './routes/series.js';
import { registerServiceAccountRoutes } from './routes/serviceAccounts.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerToolRoutes } from './routes/tools.js';
import { registerTopUpRoutes } from './routes/topups.js';

export interface RequestAuthContext {
  authType?: 'api_token' | 'session' | 'iap' | 'oidc';
  authMethod: AuthMethod;
  mfaVerified?: boolean;
  tokenId?: string;
  tokenExpiresAt?: string | null;
  ownerUserId?: string | null;
  role?: UserRole;
  buId?: string | null;
  teamId?: string | null;
  scopes?: string[];
}

declare module 'fastify' {
  interface FastifyRequest {
    authContext?: RequestAuthContext;
  }
}

export function getRequestAuthContext(req: FastifyRequest): RequestAuthContext | undefined {
  return req.authContext;
}

export function getRequestAuthMethod(req: FastifyRequest): AuthMethod | undefined {
  return req.authContext?.authMethod;
}

export function setRequestAuthMethod(
  req: FastifyRequest,
  authMethod: AuthMethod,
  authType?: RequestAuthContext['authType'],
): void {
  req.authContext = {
    ...req.authContext,
    ...(authType ? { authType } : {}),
    authMethod,
  };
}

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

export interface BuildAppServiceOverrides {
  bqTelemetry?: BigQueryTelemetryService;
  brokerCrypto?: BrokerCryptoService;
  cloudTraceClient?: CloudTraceClient;
  evalRunnerJob?: EvalRunnerJob;
  idpDirectorySync?: IdpDirectorySyncService;
  litellmClient?: LiteLlmClient;
  redisClient?: Redis;
  oidcFetchImpl?: FetchImpl;
}

const HEALTH_PROBE_PATHS = new Set(['/livez', '/healthz', '/health', '/api/v1/health']);

const BROWSER_CSP_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";

const EXECUTIVE_REPORT_CSP_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox allow-modals";

const COMPRESS_MIN_BYTES = 1024;

function isHttpsRequest(req: FastifyRequest): boolean {
  const rawProto = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(rawProto) ? rawProto[0] : rawProto)?.split(',')[0]?.trim();
  return proto === 'https' || req.protocol === 'https';
}

function isCompressibleContentType(rawHeader: unknown): boolean {
  if (typeof rawHeader !== 'string' || !rawHeader.trim()) return false;
  const mime = rawHeader.split(';', 1)[0].trim().toLowerCase();
  if (!mime) return false;
  if (mime === 'text/event-stream') return false;
  if (mime.startsWith('text/')) return true;
  if (
    mime === 'application/javascript' ||
    mime === 'application/json' ||
    mime === 'image/svg+xml'
  ) {
    return true;
  }
  return mime.endsWith('+json');
}

function selectContentEncoding(
  acceptEncodingHeader: string | string[] | undefined,
): 'br' | 'gzip' | null {
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader;
  if (!raw || !raw.trim()) return null;

  let brQ = 0;
  let gzipQ = 0;
  let wildcardQ = 0;

  for (const part of raw.split(',')) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const [token, ...params] = trimmed.split(';').map((s) => s.trim());
    let q = 1;
    for (const p of params) {
      if (p.startsWith('q=')) {
        const parsed = Number.parseFloat(p.slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (token === 'br') brQ = q;
    else if (token === 'gzip') gzipQ = q;
    else if (token === '*') wildcardQ = q;
  }

  const effectiveBr = brQ > 0 ? brQ : wildcardQ;
  const effectiveGzip = gzipQ > 0 ? gzipQ : wildcardQ;
  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  if (effectiveBr >= effectiveGzip && effectiveBr > 0) return 'br';
  if (effectiveGzip > 0) return 'gzip';
  return null;
}

function appendVaryHeader(reply: FastifyReply, directive: string): void {
  const existing = reply.getHeader('vary');
  const tokens: string[] = [];
  if (typeof existing === 'string') {
    tokens.push(...existing.split(',').map((s) => s.trim()).filter(Boolean));
  } else if (Array.isArray(existing)) {
    for (const entry of existing) {
      tokens.push(...String(entry).split(',').map((s) => s.trim()).filter(Boolean));
    }
  }
  if (!tokens.some((t) => t.toLowerCase() === directive.toLowerCase())) {
    tokens.push(directive);
    reply.header('Vary', tokens.join(', '));
  }
}

function mapPinoLevelToCloudSeverity(label: string): string {
  switch (label.toLowerCase()) {
    case 'trace':
    case 'debug':
      return 'DEBUG';
    case 'info':
      return 'INFO';
    case 'warn':
      return 'WARNING';
    case 'error':
      return 'ERROR';
    case 'fatal':
      return 'CRITICAL';
    default:
      return 'DEFAULT';
  }
}

function extractTraceFieldsFromHeaders(
  req: FastifyRequest,
  gcpProjectId: string | null,
): Record<string, string> {
  let traceId = '';
  let spanId = '';

  const rawTp = req.headers.traceparent;
  const tp = (Array.isArray(rawTp) ? rawTp[0] : rawTp)?.trim() ?? '';
  const tpMatch = tp.match(/^([0-9a-fA-F]{2})-([0-9a-fA-F]{32})-([0-9a-fA-F]{16})-([0-9a-fA-F]{2})$/);
  if (tpMatch && !/^0{32}$/.test(tpMatch[2])) {
    traceId = tpMatch[2].toLowerCase();
    if (!/^0{16}$/.test(tpMatch[3])) {
      spanId = tpMatch[3].toLowerCase();
    }
  } else {
    const rawCtc = req.headers['x-cloud-trace-context'];
    const ctc = (Array.isArray(rawCtc) ? rawCtc[0] : rawCtc)?.trim() ?? '';
    const ctcMatch = ctc.match(/^([0-9a-fA-F]{32})(?:\/(\d+))?(?:;o=([01]))?$/);
    if (ctcMatch && !/^0{32}$/.test(ctcMatch[1])) {
      traceId = ctcMatch[1].toLowerCase();
      if (ctcMatch[2]) {
        try {
          const decSpan = BigInt(ctcMatch[2]) & 0xffffffffffffffffn;
          if (decSpan > 0n) {
            spanId = decSpan.toString(16).padStart(16, '0');
          }
        } catch {
          // ignore malformed span id
        }
      }
    }
  }

  const out: Record<string, string> = {};
  if (traceId && gcpProjectId) {
    out['logging.googleapis.com/trace'] = `projects/${gcpProjectId}/traces/${traceId}`;
  }
  if (spanId) {
    out['logging.googleapis.com/spanId'] = spanId;
  }
  return out;
}

const EXPOSED_AGY_HEADERS = [
  'X-AGY-Budget-Action',
  'X-AGY-Error-Code',
  'X-AGY-Requested-Model',
  'X-AGY-Served-Model',
  'X-AGY-Triggered-Scope',
  'X-AGY-Model-Armor-Verdict',
  'X-AGY-Model-Armor-Findings',
  'X-AGY-Trace-Id',
  'X-AGY-Request-Id',
  'X-AGY-Cost-Usd',
  'X-AGY-Cache-Savings-Usd',
  'X-AGY-User-Spend-Usd',
  'X-AGY-User-Limit-Usd',
  'X-AGY-User-Pct',
  'X-AGY-User-Daily-Spend-Usd',
  'X-AGY-User-Daily-Pct',
];

const PUBLIC_API_PATHS = new Set([
  '/api/v1/health',
  '/api/v1/ops/capabilities',
  '/api/v1/auth/methods',
  '/api/v1/auth/discover',
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/logout',
  '/api/v1/auth/teams',
  '/api/v1/auth/exchange',
  '/api/v1/auth/oidc/start',
  '/api/v1/auth/oidc/callback',
  '/api/v1/auth/partner/handoff',
  '/api/v1/auth/partner/sso',
  '/api/v1/broker/.well-known/jwks.json',
  '/api/v1/broker/device/start',
  '/api/v1/broker/device/poll',
  '/api/v1/broker/device/complete',
  '/api/v1/broker/device/complete-bootstrap',
  '/api/v1/broker/bootstrap/complete',
  '/api/v1/broker/token',
  '/api/v1/broker/token/refresh',
  '/api/v1/broker/workload-exchange',
  '/api/v1/broker/revoke',
  '/api/v1/broker/me/usage',
  '/api/v1/broker/me/topups',
  '/api/v1/internal/alerts/ingest',
  '/api/v1/internal/telemetry/ingest',
  '/api/v1/portal/whoami',
]);

const PUBLIC_OIDC_ENFORCE_PATHS = new Set([
  '/livez',
  '/api/v1/health',
  '/api/v1/ops/capabilities',
  '/api/v1/auth/methods',
  '/api/v1/auth/discover',
  '/api/v1/auth/login',
  '/api/v1/auth/logout',
  '/api/v1/auth/exchange',
  '/api/v1/auth/oidc/start',
  '/api/v1/auth/oidc/callback',
  '/api/v1/auth/partner/handoff',
  '/api/v1/auth/partner/sso',
  '/api/v1/broker/.well-known/jwks.json',
  '/api/v1/broker/device/start',
  '/api/v1/broker/device/poll',
  '/api/v1/broker/device/complete',
  '/api/v1/broker/device/complete-bootstrap',
  '/api/v1/broker/bootstrap/complete',
  '/api/v1/broker/token',
  '/api/v1/broker/token/refresh',
  '/api/v1/broker/workload-exchange',
  '/api/v1/broker/revoke',
  '/api/v1/broker/me/usage',
  '/api/v1/broker/me/topups',
  '/api/v1/internal/alerts/ingest',
  '/api/v1/internal/telemetry/ingest',
  '/api/v1/portal/whoami',
]);

const MUST_CHANGE_PASSWORD_EXEMPT_PATHS = new Set([
  '/api/v1/auth/change-password',
  '/api/v1/auth/logout',
  '/api/v1/auth/methods',
  '/api/v1/portal/whoami',
  '/api/v1/ops/capabilities',
  '/api/v1/health',
]);

function checkMustChangePassword(
  req: FastifyRequest,
  reply: FastifyReply,
  pathname: string,
  authUser: User,
): FastifyReply | null {
  if (!pathname.startsWith('/api/v1/')) {
    return null;
  }
  if (MUST_CHANGE_PASSWORD_EXEMPT_PATHS.has(pathname)) {
    return null;
  }
  const authMethod = getRequestAuthMethod(req);
  if (
    authUser.mustChangePassword === true &&
    (authMethod === 'password' || authMethod === 'break_glass')
  ) {
    return reply.code(403).send({
      error: 'PASSWORD_CHANGE_REQUIRED',
      code: 'PASSWORD_CHANGE_REQUIRED',
      message: 'You must change your temporary password before accessing the platform.',
    });
  }
  return null;
}

const ADMIN_MFA_EXEMPT_PATHS = new Set([
  '/api/v1/auth/mfa/enroll',
  '/api/v1/auth/mfa/verify',
  '/api/v1/auth/mfa/disable',
  '/api/v1/auth/change-password',
  '/api/v1/auth/logout',
  '/api/v1/auth/methods',
  '/api/v1/portal/whoami',
  '/api/v1/portal/me',
  '/api/v1/ops/capabilities',
  '/api/v1/health',
]);

async function checkRequireAdminMfa(
  req: FastifyRequest,
  reply: FastifyReply,
  pathname: string,
  authUser: User,
  config: AppConfig,
  services: AppServices,
  preloadedIdpConfig?: IdpConfig,
): Promise<FastifyReply | null> {
  if (!pathname.startsWith('/api/v1/')) return null;
  if (config.authMode === 'dev_open' && !config.oidcEnforce) return null;
  if (authUser.userId.startsWith('sa:') || authUser.userId.startsWith('pat:')) return null;
  if (!ADMIN_MFA_ROLES.has(authUser.role)) return null;
  if (req.authContext?.authType !== 'session') return null;
  const authMethod = getRequestAuthMethod(req);
  if (authMethod !== 'password' && authMethod !== 'break_glass') return null;
  if (ADMIN_MFA_EXEMPT_PATHS.has(pathname)) return null;

  const idpConfig = preloadedIdpConfig ?? (await services.repo.getIdpConfig());
  if (!idpConfig.requireAdminMfa) return null;

  if (!authUser.mfaEnabled) {
    return reply.code(403).send({
      error: 'MFA_ENROLLMENT_REQUIRED',
      code: 'MFA_ENROLLMENT_REQUIRED',
      message:
        'Multi-factor authentication (TOTP) is required for privileged accounts. Enroll and verify MFA before accessing the platform.',
    });
  }
  if (req.authContext?.mfaVerified !== true) {
    return reply.code(403).send({
      error: 'MFA_REQUIRED',
      code: 'MFA_REQUIRED',
      message: 'MFA verification is required for this privileged session. Please sign in again.',
    });
  }
  return null;
}

const CSRF_EXEMPT_NON_BROWSER_PATHS = new Set([
  '/api/v1/auth/partner/handoff',
  '/api/v1/auth/partner/sso',
  '/api/v1/auth/exchange',
  '/api/v1/broker/device/start',
  '/api/v1/broker/device/complete',
  '/api/v1/broker/device/complete-bootstrap',
  '/api/v1/broker/bootstrap/complete',
  '/api/v1/broker/token',
  '/api/v1/broker/token/refresh',
  '/api/v1/broker/workload-exchange',
  '/api/v1/broker/revoke',
  '/api/v1/broker/me/topups',
  '/api/v1/internal/alerts/ingest',
  '/api/v1/internal/telemetry/ingest',
  '/api/v1/evals/runner/claim',
  '/api/v1/evals/runner/heartbeat',
  '/api/v1/evals/runner/result',
]);

function hasBrowserSessionOrIapAuth(req: FastifyRequest): boolean {
  if (
    req.headers['x-goog-authenticated-user-email'] ||
    req.headers['x-goog-iap-jwt-assertion'] ||
    getIapIdentity(req)
  ) {
    return true;
  }
  const cookies = parseCookieHeader(req.headers.cookie);
  if (cookies[SESSION_COOKIE_NAME]) {
    return true;
  }
  for (const key of Object.keys(cookies)) {
    const upper = key.toUpperCase();
    if (upper.includes('GCP_IAAP_AUTH_TOKEN') || upper.includes('GCP_IAP_AUTH_TOKEN')) {
      return true;
    }
  }
  return false;
}

function hasDpopRequestAuth(req: FastifyRequest): boolean {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.trim().toLowerCase().startsWith('dpop ')) {
    return true;
  }
  const rawDpop = req.headers.dpop;
  return Boolean((Array.isArray(rawDpop) ? rawDpop[0] : rawDpop)?.trim());
}

function getServiceAccountRole(
  config: AppConfig,
  authUser: User | undefined,
): ServiceAccountRole | null {
  if (!authUser || !authUser.userId.startsWith('sa:')) {
    return null;
  }
  if ((authUser.role as string) === 'directory_sync') {
    return 'directory_sync';
  }
  if ((authUser.role as string) === 'finops_digest') {
    return 'finops_digest';
  }
  const configured = config.oidcServiceAccountRoles[authUser.email.trim().toLowerCase()];
  return configured ?? 'org_admin';
}

function checkRouteRbac(
  req: FastifyRequest,
  reply: FastifyReply,
  pathname: string,
  authUser: User,
  config: AppConfig,
): FastifyReply | null {
  const m = req.method.toUpperCase();
  const saRole = getServiceAccountRole(config, authUser);
  if (saRole === 'directory_sync') {
    const allowedForDirectorySync =
      (m === 'POST' && pathname === '/api/v1/identity/sync') ||
      (m === 'GET' &&
        (pathname === '/api/v1/health' || pathname === '/health' || pathname === '/healthz'));
    if (!allowedForDirectorySync) {
      return reply.code(403).send({
        error: `Service account role 'directory_sync' is strictly limited to POST /api/v1/identity/sync and GET /api/v1/health`,
        code: 'FORBIDDEN_ROLE',
      });
    }
    return null;
  }
  if (saRole === 'finops_digest') {
    const allowedForFinopsDigest =
      (m === 'POST' && pathname === '/api/v1/analytics/digest/send') ||
      (m === 'GET' &&
        (pathname === '/api/v1/health' || pathname === '/health' || pathname === '/healthz'));
    if (!allowedForFinopsDigest) {
      return reply.code(403).send({
        error: `Service account role 'finops_digest' is strictly limited to POST /api/v1/analytics/digest/send and GET /api/v1/health`,
        code: 'FORBIDDEN_ROLE',
      });
    }
    return null;
  }

  const requiredRoles = getRequiredRolesForRoute(m, pathname);
  if (requiredRoles && !requiredRoles.includes(authUser.role)) {
    return reply.code(403).send({
      error: `Insufficient role '${authUser.role}' for ${m} ${pathname}`,
      code: 'FORBIDDEN_ROLE',
    });
  }
  return null;
}

function isPublicSetupPath(pathname: string): boolean {
  return pathname.startsWith('/api/v1/setup/') && pathname !== '/api/v1/setup/admin-settings.json';
}

function isPublicSamlPath(pathname: string): boolean {
  return pathname.startsWith('/api/v1/auth/saml/');
}

function isPublicApiPath(pathname: string): boolean {
  return (
    PUBLIC_API_PATHS.has(pathname) ||
    isPublicSetupPath(pathname) ||
    isPublicSamlPath(pathname)
  );
}

function normalizeOrigin(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function deriveRequestOrigin(req: FastifyRequest): string | null {
  const rawHost = req.headers.host;
  const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim();
  if (!host) return null;
  const rawProto = req.headers['x-forwarded-proto'];
  const protoFromHeader = (Array.isArray(rawProto) ? rawProto[0] : rawProto)
    ?.split(',')[0]
    ?.trim();
  const proto = protoFromHeader || req.protocol || 'http';
  return normalizeOrigin(`${proto}://${host}`);
}

function extractBearerToken(req: FastifyRequest): string {
  const authHeader = req.headers.authorization;
  return typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
}

function buildCorsOriginAllowlist(config: AppConfig): Set<string> | null {
  if (config.corsAllowedOrigins.length > 0) {
    const allowed = new Set<string>();
    for (const entry of config.corsAllowedOrigins) {
      const origin = normalizeOrigin(entry);
      if (origin) allowed.add(origin);
    }
    return allowed;
  }
  if (config.nodeEnv === 'production') {
    const allowed = new Set<string>();
    for (const host of [config.controlPlaneHost, config.gatewayPublicHost]) {
      const origin = normalizeOrigin(host);
      if (origin) allowed.add(origin);
    }
    return allowed;
  }
  return null;
}

export function getRequiredRolesForRoute(method: string, pathname: string): UserRole[] | null {
  const m = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  // First-Time Admin Onboarding Wizard is strictly org_admin (GET /status returns minimal { completed } for non-admins)
  if (pathname.startsWith('/api/v1/onboarding/')) {
    if (m === 'GET' && pathname === '/api/v1/onboarding/status') {
      return null;
    }
    return ['org_admin'];
  }
  // Plane B SOC prompt audit requires elevated admin or security_auditor roles
  if (m === 'GET' && pathname.startsWith('/api/v1/logs/soc')) {
    return ['org_admin', 'bu_admin', 'security_auditor'];
  }
  // Plane B SOC prompt audit case triage (org_admin, bu_admin, security_auditor)
  if ((m === 'PATCH' || m === 'PUT') && /^\/api\/v1\/logs\/soc\/[^/]+\/triage$/.test(pathname)) {
    return ['org_admin', 'bu_admin', 'security_auditor'];
  }
  // Plane B SOC retention purge is strictly org_admin
  if (m === 'POST' && pathname === '/api/v1/logs/soc/enforce-retention') {
    return ['org_admin'];
  }
  if (
    (m === 'GET' || m === 'HEAD') &&
    pathname === '/api/v1/setup/admin-settings.json'
  ) {
    return ['org_admin', 'bu_admin'];
  }
  // Identity config/sources/mappings/readiness are strictly org_admin (except BU-scoped
  // /identity/users/:userId/identities, enforced inside routes/identity.ts). Ops settings read
  // stays available to org_admin/bu_admin (webhook URLs are redacted by routes/models.ts).
  if (m === 'GET' && /^\/api\/v1\/identity\/users\/[^/]+\/identities$/.test(pathname)) {
    return ['org_admin', 'bu_admin'];
  }
  if (
    m === 'GET' &&
    (pathname === '/api/v1/identity' || pathname.startsWith('/api/v1/identity/'))
  ) {
    return ['org_admin'];
  }
  if (m === 'GET' && pathname === '/api/v1/ops/settings') {
    return ['org_admin', 'bu_admin'];
  }
  // Sanitized Tenant Config Export is strictly org_admin
  if (m === 'GET' && pathname === '/api/v1/ops/export-config') {
    return ['org_admin'];
  }
  // Model Onboarding readiness & Model Garden discovery require elevated admin roles
  if (
    (m === 'GET' || m === 'HEAD') &&
    (pathname === '/api/v1/models/onboarding-readiness' ||
      pathname === '/api/v1/models/discover-model-garden')
  ) {
    return ['org_admin', 'bu_admin'];
  }
  // Model Garden live per-model GCP enablement inspection is strictly org_admin
  if ((m === 'GET' || m === 'HEAD') && pathname === '/api/v1/models/model-garden/status') {
    return ['org_admin'];
  }
  // Provider Credential Vault metadata & management is strictly org_admin (GET/POST/PATCH/DELETE)
  if (
    pathname === '/api/v1/model-credentials' ||
    pathname.startsWith('/api/v1/model-credentials/')
  ) {
    return ['org_admin'];
  }
  // SRE System Health & SLO Summary
  if (m === 'GET' && pathname === '/api/v1/ops/health-summary') {
    return ['org_admin', 'bu_admin', 'finops_viewer', 'security_auditor'];
  }
  // Per-channel alert delivery health (matches /api/v1/ops/health-summary)
  if ((m === 'GET' || m === 'HEAD') && pathname === '/api/v1/ops/alert-channels/health') {
    return ['org_admin', 'bu_admin', 'finops_viewer', 'security_auditor'];
  }
  // Live Model Armor Template Inspection (org_admin, bu_admin, security_auditor)
  if ((m === 'GET' || m === 'HEAD') && pathname === '/api/v1/ops/model-armor/template') {
    return ['org_admin', 'bu_admin', 'security_auditor'];
  }
  // Enrolled Device Inventory (matches canManageDevicesAndKeys; excludes finops_viewer & security_auditor)
  if ((m === 'GET' || m === 'HEAD') && pathname === '/api/v1/broker/devices') {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Turnkey MDM Bundle Generator (route enforces BU/Team scoping for bu_admin/team_manager)
  if (m === 'GET' && pathname.startsWith('/api/v1/ops/mdm-bundle/')) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Org-Wide Active Virtual Key Inventory & Single-Key Revocation (route enforces BU/Team scope)
  if ((m === 'GET' || m === 'DELETE') && (pathname === '/api/v1/keys' || pathname.startsWith('/api/v1/keys/'))) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Admin audit trail & SIEM/CSV exports require elevated admin or security_auditor roles
  if (m === 'GET' && pathname.startsWith('/api/v1/logs/admin')) {
    return ['org_admin', 'bu_admin', 'security_auditor'];
  }
  // Workload / Non-Human Service Accounts (read for admins/managers/auditors; write for org_admin/bu_admin)
  if (
    pathname === '/api/v1/service-accounts' ||
    pathname.startsWith('/api/v1/service-accounts/')
  ) {
    if (m === 'GET' || m === 'HEAD') {
      return ['org_admin', 'bu_admin', 'team_manager', 'security_auditor'];
    }
    return ['org_admin', 'bu_admin'];
  }
  // FinOps Spend Anomalies read & triage
  if ((m === 'GET' || m === 'HEAD') && pathname === '/api/v1/analytics/anomalies') {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor'];
  }
  if (m === 'PATCH' && /^\/api\/v1\/analytics\/anomalies\/[^/]+$/.test(pathname)) {
    return ['org_admin', 'bu_admin'];
  }
  // Wave 3: Scoped Programmatic Admin API Tokens (org_admin / BU-scoped bu_admin)
  if (
    pathname === '/api/v1/auth/api-tokens' ||
    pathname.startsWith('/api/v1/auth/api-tokens/')
  ) {
    return ['org_admin', 'bu_admin'];
  }
  // Wave 3: Quarterly Access Certification Campaigns
  if (
    pathname === '/api/v1/access-reviews' ||
    pathname.startsWith('/api/v1/access-reviews/')
  ) {
    if (m === 'GET' || m === 'HEAD') {
      return ['org_admin', 'bu_admin', 'security_auditor'];
    }
    return ['org_admin', 'bu_admin'];
  }
  // Wave 3: Advanced FinOps (Rate Cards, CUD Commitment Pools, Period Locks, Executive Report, Rebalance)
  if (pathname === '/api/v1/finops' || pathname.startsWith('/api/v1/finops/')) {
    if (m === 'GET' || m === 'HEAD') {
      if (pathname === '/api/v1/finops/period-locks' || pathname.startsWith('/api/v1/finops/period-locks/')) {
        return ['org_admin', 'bu_admin', 'finops_viewer', 'security_auditor'];
      }
      return ['org_admin', 'bu_admin', 'finops_viewer'];
    }
    return ['org_admin'];
  }
  // Wave 3: Bulk CSV User & Budget Importer (org_admin / BU-scoped bu_admin)
  if (m === 'POST' && pathname === '/api/v1/users/import.csv') {
    return ['org_admin', 'bu_admin'];
  }
  // Unified Console Inbox (role-scoped reads & idempotent closes for budget, spend, security)
  if (m === 'POST' && pathname === '/api/v1/inbox/close-all-spend') {
    return ['org_admin', 'bu_admin'];
  }
  if (pathname === '/api/v1/inbox' || pathname.startsWith('/api/v1/inbox/')) {
    if (m === 'GET' || m === 'HEAD') {
      return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor'];
    }
    return ['org_admin', 'bu_admin', 'team_manager', 'security_auditor'];
  }
  // Pre-flight offboarding & scope-deletion impact endpoints (strictly admin-scoped)
  if (
    (m === 'GET' || m === 'HEAD') &&
    /^\/api\/v1\/hierarchy\/bus\/[^/]+\/delete-impact$/.test(pathname)
  ) {
    return ['org_admin'];
  }
  if (
    (m === 'GET' || m === 'HEAD') &&
    (/^\/api\/v1\/hierarchy\/users\/[^/]+\/offboard-impact$/.test(pathname) ||
      /^\/api\/v1\/hierarchy\/teams\/[^/]+\/delete-impact$/.test(pathname))
  ) {
    return ['org_admin', 'bu_admin'];
  }
  // Executive Overview, full Org Hierarchy, FinOps Ledger, Traces, Usage Export, Roles Matrix & Org Alerts require Ops/Manager/FinOps/Auditor roles
  if (
    (m === 'GET' || m === 'HEAD') &&
    (pathname === '/api/v1/home' ||
      pathname === '/api/v1/overview' ||
      pathname === '/api/v1/hierarchy' ||
      pathname === '/api/v1/users' ||
      pathname === '/api/v1/users/export.csv' ||
      pathname === '/api/v1/roles/matrix' ||
      pathname === '/api/v1/analytics/usage/export.csv' ||
      pathname === '/api/v1/analytics/series' ||
      pathname.startsWith('/api/v1/analytics/deep-dive/') ||
      pathname === '/api/v1/analytics/efficiency' ||
      pathname === '/api/v1/analytics/chargeback' ||
      pathname === '/api/v1/analytics/focus/export.csv' ||
      pathname === '/api/v1/analytics/digest/preview' ||
      pathname === '/api/v1/analytics/tools' ||
      pathname === '/api/v1/analytics/tools/deep-dive' ||
      pathname === '/api/v1/analytics/tools/export.csv' ||
      pathname === '/api/v1/analytics/top-spenders' ||
      pathname === '/api/v1/analytics/top-spenders/export.csv' ||
      pathname.startsWith('/api/v1/logs/finops') ||
      pathname.startsWith('/api/v1/logs/tools') ||
      pathname.startsWith('/api/v1/logs/alerts') ||
      pathname.startsWith('/api/v1/logs/traces/'))
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor'];
  }
  // The rule for all budgets: read by everyone who can open Guardrails, changed by organization admins.
  if (pathname === '/api/v1/budgets/limits') {
    return m === 'GET' || m === 'HEAD' ? ['org_admin', 'bu_admin'] : ['org_admin'];
  }
  // Cascading company-wide per-developer allowance defaults
  if (
    pathname === '/api/v1/budgets/developer-defaults/undo' ||
    pathname === '/api/v1/budgets/developer-defaults/pending'
  ) {
    return ['org_admin'];
  }
  if (pathname === '/api/v1/budgets/developer-defaults') {
    return m === 'GET' || m === 'HEAD'
      ? ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer']
      : ['org_admin'];
  }
  // Live budget cap & active block monitor
  if (pathname === '/api/v1/budgets/cap-status') {
    return m === 'GET' || m === 'HEAD'
      ? ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer']
      : ['org_admin'];
  }
  // Unified Model Routing & Failover Rules
  if (pathname === '/api/v1/models/routing-rules') {
    return m === 'GET' || m === 'HEAD'
      ? ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor']
      : ['org_admin'];
  }
  // Coding Agent Evaluations & Model Comparisons (matches canViewModelEvaluations / canRunModelEvaluations;
  // Plane B SOC prompt access is further restricted to org_admin / BU-scoped bu_admin inside routes/evals.ts)
  if (pathname === '/api/v1/evals' || pathname.startsWith('/api/v1/evals/')) {
    if (pathname === '/api/v1/evals/log-candidates') {
      return ['org_admin', 'bu_admin', 'team_manager'];
    }
    if (
      m === 'POST' &&
      (/^\/api\/v1\/evals\/runs\/[^/]+\/resume$/.test(pathname) ||
        /^\/api\/v1\/evals\/suites\/[^/]+\/restore$/.test(pathname))
    ) {
      return ['org_admin', 'bu_admin', 'team_manager'];
    }
    if (
      (m === 'GET' || m === 'HEAD') &&
      (pathname === '/api/v1/evals/preflight' ||
        /^\/api\/v1\/evals\/runs\/[^/]+\/export\.csv$/.test(pathname))
    ) {
      return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'];
    }
    if (m === 'GET' || m === 'HEAD') {
      return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'];
    }
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  if (m === 'GET' || m === 'HEAD') {
    return null; // Any active authenticated user (e.g. /portal/me, /models, /ops/mdm-config, self-scoped /topups)
  }
  // Authenticated user self-service local password change & TOTP MFA management (any active role, never unauthenticated)
  if (
    m === 'POST' &&
    (pathname === '/api/v1/auth/change-password' ||
      pathname === '/api/v1/auth/mfa/enroll' ||
      pathname === '/api/v1/auth/mfa/verify' ||
      pathname === '/api/v1/auth/mfa/disable')
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor', 'developer'];
  }
  // Platform-wide Identity provider config/sources/policies/live-tests/mappings/sync,
  // multi-IdP identity unlink/conflict resolution, Partner Federation writes/tests, Model Catalog writes,
  // Ops guardrail settings, Tenant Config Import, and Phase 1 kill-switch are strictly org_admin (SEC-06).
  if (
    pathname === '/api/v1/identity/config' ||
    pathname === '/api/v1/identity/auth-posture' ||
    pathname.startsWith('/api/v1/identity/auth-posture/') ||
    pathname === '/api/v1/identity/sync' ||
    pathname === '/api/v1/identity/test-connection' ||
    pathname === '/api/v1/identity/policies' ||
    pathname === '/api/v1/identity/sources' ||
    pathname.startsWith('/api/v1/identity/sources/') ||
    pathname.startsWith('/api/v1/identity/mappings') ||
    pathname === '/api/v1/identity/partners/test' ||
    pathname.startsWith('/api/v1/identity/partners') ||
    /^\/api\/v1\/identity\/users\/[^/]+\/unlink-identity\/[^/]+$/.test(pathname) ||
    /^\/api\/v1\/identity\/users\/[^/]+\/resolve-conflict$/.test(pathname) ||
    (m === 'POST' && /^\/api\/v1\/hierarchy\/users\/[^/]+\/mfa\/reset$/.test(pathname)) ||
    pathname === '/api/v1/models' ||
    pathname === '/api/v1/models/test-candidate' ||
    /^\/api\/v1\/models\/[^/]+\/sync-gateway$/.test(pathname) ||
    /^\/api\/v1\/models\/[^/]+\/promote$/.test(pathname) ||
    pathname.startsWith('/api/v1/models/') ||
    pathname === '/api/v1/model-credentials' ||
    pathname.startsWith('/api/v1/model-credentials/') ||
    pathname === '/api/v1/ops/settings' ||
    pathname === '/api/v1/ops/export-config' ||
    pathname === '/api/v1/ops/import-config' ||
    pathname === '/api/v1/ops/test-webhook' ||
    pathname === '/api/v1/ops/test-email' ||
    pathname === '/api/v1/ops/test-telemetry-source' ||
    pathname === '/api/v1/ops/revoke-phase1-keys' ||
    // Covers POST/PATCH/DELETE on /api/v1/hierarchy/orgs(/:orgId) and /api/v1/hierarchy/bus(/:buId)
    pathname.startsWith('/api/v1/hierarchy/orgs') ||
    pathname.startsWith('/api/v1/hierarchy/bus')
  ) {
    return ['org_admin'];
  }
  if (
    m === 'DELETE' &&
    /^\/api\/v1\/hierarchy\/users\/[^/]+\/memberships\/[^/]+$/.test(pathname)
  ) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  if (
    (m === 'POST' && /^\/api\/v1\/hierarchy\/users\/[^/]+\/password$/.test(pathname)) ||
    (m === 'POST' && pathname === '/api/v1/hierarchy/users/bulk-assign') ||
    (m === 'DELETE' &&
      (pathname.startsWith('/api/v1/hierarchy/teams/') ||
        pathname.startsWith('/api/v1/hierarchy/users/')))
  ) {
    return ['org_admin', 'bu_admin'];
  }
  if (m === 'POST' && pathname === '/api/v1/hierarchy/bulk-apply-cap') {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  if (
    pathname.startsWith('/api/v1/hierarchy') ||
    pathname.startsWith('/api/v1/ops') ||
    pathname.startsWith('/api/v1/identity') ||
    pathname === '/api/v1/analytics/digest/send'
  ) {
    return ['org_admin', 'bu_admin'];
  }
  if (pathname === '/api/v1/gateway/simulate') {
    return ['org_admin', 'bu_admin', 'team_manager', 'security_auditor'];
  }
  if (
    pathname.startsWith('/api/v1/budgets/') ||
    pathname === '/api/v1/topups/emergency' ||
    /^\/api\/v1\/topups\/[^/]+\/decide$/.test(pathname)
  ) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  if (
    (m === 'POST' && pathname === '/api/v1/topups') ||
    (m === 'DELETE' && /^\/api\/v1\/topups\/[^/]+$/.test(pathname))
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'developer'];
  }
  if (
    /^\/api\/v1\/logs\/alerts\/[^/]+\/ack$/.test(pathname) ||
    pathname === '/api/v1/logs/alerts/ack-all'
  ) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Authenticated self-service device enrollment, device revocation, portal key, and self-enrollment
  // routes (handlers enforce self-ownership or admin/manager scoping).
  if (
    (m === 'POST' &&
      (pathname === '/api/v1/broker/device/approve' ||
        pathname === '/api/v1/broker/self-bootstrap' ||
        pathname === '/api/v1/portal/keys/issue' ||
        pathname === '/api/v1/portal/self-enroll')) ||
    (m === 'DELETE' &&
      (/^\/api\/v1\/broker\/devices\/[^/]+$/.test(pathname) ||
        /^\/api\/v1\/portal\/keys\/[^/]+$/.test(pathname)))
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer', 'security_auditor', 'developer'];
  }
  // Default-deny for any unmatched mutating route.
  return ['org_admin'];
}

const PAT_SCOPE_ALWAYS_ALLOWED_PATHS = new Set([
  '/api/v1/health',
  '/api/v1/portal/whoami',
  '/api/v1/ops/capabilities',
]);

const PAT_SCOPE_ROUTE_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  budgets: ['/api/v1/budgets', '/api/v1/topups', '/api/v1/gateway/simulate'],
  models: ['/api/v1/models', '/api/v1/model-credentials', '/api/v1/evals'],
  evals: ['/api/v1/evals'],
  analytics: ['/api/v1/analytics', '/api/v1/overview', '/api/v1/home', '/api/v1/series'],
  finops: [
    '/api/v1/finops',
    '/api/v1/analytics',
    '/api/v1/overview',
    '/api/v1/home',
    '/api/v1/series',
  ],
  logs: ['/api/v1/logs', '/api/v1/inbox'],
  identity: [
    '/api/v1/identity',
    '/api/v1/service-accounts',
    '/api/v1/access-reviews',
    '/api/v1/keys',
    '/api/v1/broker/devices',
    '/api/v1/auth/api-tokens',
    '/api/v1/roles/matrix',
  ],
  users: [
    '/api/v1/users',
    '/api/v1/hierarchy/users',
    '/api/v1/keys',
    '/api/v1/broker/devices',
    '/api/v1/portal',
  ],
  hierarchy: ['/api/v1/hierarchy', '/api/v1/users'],
  ops: ['/api/v1/ops', '/api/v1/onboarding', '/api/v1/health', '/api/v1/setup'],
};

function pathnameMatchesPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Evaluates whether a Personal Access Token's granular `scopes` permit `method` on `pathname`.
 * Supports wildcard scopes (`*`, `admin:*`), action-prefixed (`read:users`, `write:budgets`),
 * and domain-prefixed (`budgets:write`, `finops:read`, `models:*`) formats.
 * Fails closed when `scopes` is empty.
 */
export function isRouteAllowedByPatScopes(
  scopes: readonly string[],
  method: string,
  pathname: string,
): boolean {
  if (scopes.length === 0) {
    return false;
  }
  const m = method.toUpperCase();
  const isReadMethod = m === 'GET' || m === 'HEAD';
  if (isReadMethod && PAT_SCOPE_ALWAYS_ALLOWED_PATHS.has(pathname)) {
    return true;
  }

  for (const rawScope of scopes) {
    const parsed = parsePatScope(rawScope);
    if (!parsed) continue;

    if (parsed.kind === 'all') {
      return true;
    }
    if (parsed.kind === 'all_read') {
      if (isReadMethod) return true;
      continue;
    }

    const allowedPrefixes = PAT_SCOPE_ROUTE_PREFIXES[parsed.domain];
    if (!allowedPrefixes) continue;
    if (!allowedPrefixes.some((prefix) => pathnameMatchesPrefix(pathname, prefix))) {
      continue;
    }
    if (parsed.access === 'read' && !isReadMethod) {
      continue;
    }
    return true;
  }

  return false;
}

async function authenticateAdminApiToken(
  req: FastifyRequest,
  reply: FastifyReply,
  bearerToken: string,
  pathname: string,
  services: AppServices,
  config: AppConfig,
): Promise<{ replied?: FastifyReply; user?: User }> {
  const tokenHash = hashAdminApiToken(bearerToken);
  const apiToken = await services.repo.findActiveAdminApiTokenByHash(tokenHash);
  if (
    !apiToken ||
    apiToken.status !== 'active' ||
    (apiToken.expiresAt && Number.isFinite(Date.parse(apiToken.expiresAt)) && Date.parse(apiToken.expiresAt) <= Date.now())
  ) {
    return {
      replied: reply.code(401).send({
        error: 'Invalid, expired, or revoked admin API token',
        code: 'INVALID_API_TOKEN',
      }),
    };
  }

  if (apiToken.ownerUserId) {
    const ownerUser = await services.repo.getUser(apiToken.ownerUserId);
    if (!ownerUser || ownerUser.status !== 'active') {
      return {
        replied: reply.code(403).send({
          error: 'Admin API token owner account is inactive or no longer exists',
          code: 'USER_INACTIVE',
        }),
      };
    }
    if (!(await canOwnerHoldAdminToken(ownerUser, apiToken, services.repo))) {
      return {
        replied: reply.code(403).send({
          error: 'Admin API token owner no longer holds the privileges required for this token',
          code: 'TOKEN_OWNER_PRIVILEGE_REVOKED',
        }),
      };
    }
  } else if (config.authMode !== 'dev_open') {
    return {
      replied: reply.code(403).send({
        error: 'Admin API token has no active owner account',
        code: 'USER_INACTIVE',
      }),
    };
  }

  let resolvedOrgId = 'org-enterprise';
  if (apiToken.buId) {
    const bu = await services.repo.getBusinessUnit(apiToken.buId);
    if (bu?.orgId) {
      resolvedOrgId = bu.orgId;
    }
  } else {
    const orgs = await services.repo.listOrganizations();
    if (orgs[0]?.orgId) {
      resolvedOrgId = orgs[0].orgId;
    }
  }

  const nowIso = new Date().toISOString();
  const syntheticUser: User & { ownerUserId: string | null } = {
    userId: `pat:${apiToken.tokenId}`,
    ownerUserId: apiToken.ownerUserId ?? null,
    idpProvider: 'standalone_local',
    idpSubject: `pat:${apiToken.tokenId}`,
    email: `pat-${apiToken.tokenId}@api-token.local`,
    displayName: apiToken.name,
    orgId: resolvedOrgId,
    buId: apiToken.buId ?? 'system',
    teamId: apiToken.teamId ?? 'system',
    role: apiToken.role,
    status: 'active',
    lastIdpSyncAt: nowIso,
    createdAt: apiToken.createdAt,
    updatedAt: nowIso,
  };

  req.authContext = {
    authType: 'api_token',
    authMethod: 'pat',
    tokenId: apiToken.tokenId,
    tokenExpiresAt: apiToken.expiresAt ?? null,
    ownerUserId: apiToken.ownerUserId ?? null,
    role: apiToken.role,
    buId: apiToken.buId,
    teamId: apiToken.teamId ?? null,
    scopes: apiToken.scopes,
  };
  setAuthenticatedUser(req, syntheticUser, 'oidc');

  await services.repo.touchAdminApiTokenLastUsed(apiToken.tokenId).catch(() => {});

  const m = req.method.toUpperCase();
  if (!isRouteAllowedByPatScopes(apiToken.scopes, m, pathname)) {
    return {
      replied: reply.code(403).send({
        error: `Admin API token scopes [${apiToken.scopes.join(', ')}] do not permit ${m} ${pathname}`,
        code: 'INSUFFICIENT_TOKEN_SCOPE',
      }),
    };
  }

  const denied = checkRouteRbac(req, reply, pathname, syntheticUser, config);
  if (denied) {
    return { replied: denied };
  }
  return { user: syntheticUser };
}

async function resolveOidcUser(
  bearerToken: string,
  services: AppServices,
): Promise<{ user?: User; errorCode?: string; errorMessage?: string; statusCode?: number }> {
  return resolveVerifiedOidcBearerUser(bearerToken, services);
}

function mapKnownDatabaseError(
  err: unknown,
): { statusCode: number; code: string; message: string } | null {
  const dbErr = err as { code?: unknown; errstr?: unknown; message?: unknown };
  const pgCode = typeof dbErr?.code === 'string' ? dbErr.code : '';
  const rawMsg = err instanceof Error ? err.message : '';

  if (
    pgCode === '23505' ||
    pgCode === 'SQLITE_CONSTRAINT_UNIQUE' ||
    pgCode === 'SQLITE_CONSTRAINT_PRIMARYKEY' ||
    rawMsg.includes('UNIQUE constraint failed')
  ) {
    return {
      statusCode: 409,
      code: 'CONFLICT',
      message: 'Resource already exists or violates a uniqueness constraint',
    };
  }
  if (
    pgCode === '23503' ||
    pgCode === 'SQLITE_CONSTRAINT_FOREIGNKEY' ||
    rawMsg.includes('FOREIGN KEY constraint failed')
  ) {
    return {
      statusCode: 400,
      code: 'INVALID_REFERENCE',
      message: 'Referenced parent resource does not exist',
    };
  }
  if (pgCode === '22P02' || pgCode === '22007' || pgCode === '22003') {
    return {
      statusCode: 400,
      code: 'INVALID_INPUT',
      message: 'Invalid identifier, timestamp, or numeric value format',
    };
  }
  return null;
}

export async function buildApp(
  configOverrides: Partial<AppConfig> = {},
  serviceOverrides: BuildAppServiceOverrides = {},
): Promise<BuiltApp> {
  const config = loadConfig(configOverrides);
  assertSafeProductionAuthConfig(config);
  const sessionSecret = resolveSessionSecret(config);

  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl, {
        ...(config.pgCaCert ? { sslCaCert: config.pgCaCert } : {}),
        ...(config.pgSslMode ? { sslMode: config.pgSslMode } : {}),
      })
    : new SqliteControlPlaneRepository(config.sqlitePath);

  await repo.withBootstrapLock(async () => {
    await repo.init();
    if (config.seedMode === 'bootstrap') {
      await bootstrapProductionData(repo, config);
    } else if (config.seedMode === 'demo') {
      await seedIfEmpty(repo, config);
    }
    if (config.syncPublicHostsFromEnv) {
      const currentOps = await repo.getOpsSettings();
      const needsHostSync =
        currentOps.gatewayPublicHost !== config.gatewayPublicHost ||
        currentOps.controlPlaneHost !== config.controlPlaneHost;
      const needsBillingSync =
        Boolean(config.bqBillingExportTable) && !currentOps.bqBillingExportTable;
      if (needsHostSync || needsBillingSync) {
        await repo.upsertOpsSettings({
          gatewayPublicHost: config.gatewayPublicHost,
          controlPlaneHost: config.controlPlaneHost,
          ...(needsBillingSync ? { bqBillingExportTable: config.bqBillingExportTable } : {}),
          updatedBy: 'env-sync',
        });
      }
    }
  });

  const bqTelemetry = serviceOverrides.bqTelemetry ?? new BigQueryTelemetryService(config);
  const budgetEngine = new BudgetEngine(repo, config, serviceOverrides.redisClient, bqTelemetry);
  await budgetEngine.init();
  const budgetSnapshot = new BudgetSnapshotService({ repo, budgetEngine });

  const rateLimiter = new FixedWindowRateLimiter({
    redis: serviceOverrides.redisClient ?? null,
    redisUrl: serviceOverrides.redisClient ? undefined : config.redisUrl,
    redisOptions: buildRedisOptions(config),
  });
  await rateLimiter.init();

  const brokerCrypto = serviceOverrides.brokerCrypto ?? new BrokerCryptoService(config);
  await budgetEngine.syncBrokerJwksToRedis(brokerCrypto.getPublicJwks());

  const idpAdapter = new IdpAdapter(config, repo);
  const idpDirectorySync =
    serviceOverrides.idpDirectorySync ?? new IdpDirectorySyncService(config);
  const litellmClient = serviceOverrides.litellmClient ?? new LiteLlmClient(config);
  const cloudTraceClient = serviceOverrides.cloudTraceClient ?? new CloudTraceClient();
  const evalRunnerJob = serviceOverrides.evalRunnerJob ?? new EvalRunnerJob(config.evalRunnerJob);
  const gcpProjectIdForLogs =
    process.env.GCP_PROJECT_ID?.trim() ||
    process.env.GOOGLE_CLOUD_PROJECT?.trim() ||
    bqTelemetry.finopsProjectId ||
    null;

  const services: AppServices = {
    config,
    repo,
    budgetEngine,
    brokerCrypto,
    idpAdapter,
    idpDirectorySync,
    litellmClient,
    bqTelemetry,
    cloudTraceClient,
    evalRunnerJob,
    sessionSecret,
    oidcFetchImpl: serviceOverrides.oidcFetchImpl,
  };

  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            messageKey: 'message',
            formatters: {
              level(label) {
                return { severity: mapPinoLevelToCloudSeverity(label) };
              },
            },
          },
    disableRequestLogging: true,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  setAppRateLimiter(app, rateLimiter);

  // Allow empty JSON bodies on DELETE requests (e.g., clients sending
  // `Content-Type: application/json` without a body) while preserving Fastify's
  // prototype-poisoning-safe JSON parser for all non-empty and non-DELETE payloads.
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (req.method.toUpperCase() === 'DELETE' && raw.trim().length === 0) {
      done(null, undefined);
      return;
    }
    defaultJsonParser(req, raw, done);
  });

  const auditedExchangeRequests = new WeakSet<FastifyRequest>();

  // Browser Security Headers (LIVE-06) & Zero-Dep Gzip/Brotli Compression (LIVE-09)
  app.addHook('onSend', async (req, reply, payload) => {
    const pathname = (req.url || '').split('?')[0];

    if (
      req.method.toUpperCase() === 'POST' &&
      pathname === '/api/v1/auth/exchange' &&
      !auditedExchangeRequests.has(req) &&
      (reply.statusCode === 200 || reply.statusCode === 401 || reply.statusCode === 403)
    ) {
      auditedExchangeRequests.add(req);
      let parsedBody: Record<string, unknown> | null = null;
      if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
        try {
          const parsed: unknown = JSON.parse(
            typeof payload === 'string' ? payload : payload.toString('utf8'),
          );
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            parsedBody = parsed as Record<string, unknown>;
          }
        } catch {
          parsedBody = null;
        }
      }
      if (reply.statusCode === 200) {
        const keyId = typeof parsedBody?.keyId === 'string' ? parsedBody.keyId : 'unknown';
        const targetEmail =
          typeof parsedBody?.userEmail === 'string'
            ? parsedBody.userEmail
            : typeof parsedBody?.email === 'string'
              ? parsedBody.email
              : (getAuthenticatedUser(req)?.email ?? 'unknown');
        await recordAdminAudit(services, req, {
          action: 'auth.token_exchange',
          targetType: 'issued_key',
          targetId: keyId,
          summary: `Issued ephemeral Phase 2 token-exchange key '${keyId}' for '${targetEmail}'`,
          after: {
            keyId,
            authPhase: 'phase2_broker',
            ttlSeconds: typeof parsedBody?.ttlSeconds === 'number' ? parsedBody.ttlSeconds : 14_400,
          },
        });
      } else {
        const denyCode = typeof parsedBody?.code === 'string' ? parsedBody.code : `HTTP_${reply.statusCode}`;
        await recordAdminAudit(services, req, {
          action: 'auth.token_exchange_denied',
          targetType: 'auth_exchange',
          targetId: getAuthenticatedUser(req)?.userId ?? 'anonymous',
          summary: `Denied POST /api/v1/auth/exchange (${reply.statusCode} ${denyCode})`,
          after: { statusCode: reply.statusCode, code: denyCode },
        });
      }
    }

    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    if (!reply.getHeader('referrer-policy')) {
      reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (config.nodeEnv === 'production' || isHttpsRequest(req)) {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    const responseMime = String(reply.getHeader('content-type') ?? '')
      .split(';', 1)[0]
      .trim()
      .toLowerCase();
    const isExecutiveReportHtml =
      (pathname === '/api/v1/finops/executive-report' && responseMime === 'text/html') ||
      pathname.endsWith('/executive-report.html');
    reply.header(
      'Content-Security-Policy',
      isExecutiveReportHtml ? EXECUTIVE_REPORT_CSP_POLICY : BROWSER_CSP_POLICY,
    );

    if (pathname.startsWith('/api/') || pathname.startsWith('/scim/')) {
      const existingCacheControl = reply.getHeader('cache-control');
      const hasExplicitPublicCache =
        typeof existingCacheControl === 'string' &&
        existingCacheControl.toLowerCase().includes('public');
      if (!hasExplicitPublicCache && !existingCacheControl) {
        reply.header('Cache-Control', 'no-store');
      }
    }

    if (
      req.method.toUpperCase() === 'HEAD' ||
      reply.statusCode === 204 ||
      reply.statusCode === 304 ||
      reply.getHeader('content-encoding') ||
      payload === null ||
      payload === undefined
    ) {
      return payload;
    }

    if (!isCompressibleContentType(reply.getHeader('content-type'))) {
      return payload;
    }

    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const rawBuf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
      if (rawBuf.byteLength <= COMPRESS_MIN_BYTES) {
        return payload;
      }
      appendVaryHeader(reply, 'Accept-Encoding');
      const encoding = selectContentEncoding(req.headers['accept-encoding']);
      if (!encoding) {
        return payload;
      }
      const compressed =
        encoding === 'br'
          ? zlib.brotliCompressSync(rawBuf, {
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.gzipSync(rawBuf, { level: 6 });
      reply.header('Content-Encoding', encoding);
      reply.header('Content-Length', String(compressed.byteLength));
      return compressed;
    }

    if (payload instanceof Readable) {
      const rawLen = Number(reply.getHeader('content-length') ?? 0);
      if (rawLen <= COMPRESS_MIN_BYTES) {
        return payload;
      }
      appendVaryHeader(reply, 'Accept-Encoding');
      const encoding = selectContentEncoding(req.headers['accept-encoding']);
      if (!encoding) {
        return payload;
      }
      reply.header('Content-Encoding', encoding);
      reply.removeHeader('content-length');
      const existingEtag = reply.getHeader('etag');
      if (typeof existingEtag === 'string' && !existingEtag.startsWith('W/')) {
        reply.header('ETag', `W/${existingEtag}`);
      }
      const transform =
        encoding === 'br'
          ? zlib.createBrotliCompress({
              params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : zlib.createGzip({ level: 6 });
      return payload.pipe(transform);
    }

    return payload;
  });

  // Correlate Control Plane structured logs with Google Cloud Trace and suppress 200 /healthz probe noise
  const reqStartTimes = new WeakMap<FastifyRequest, number>();
  app.addHook('onRequest', async (req) => {
    reqStartTimes.set(req, Date.now());
    const traceFields = extractTraceFieldsFromHeaders(req, gcpProjectIdForLogs);
    if (Object.keys(traceFields).length > 0) {
      req.log = req.log.child(traceFields);
    }
  });
  app.addHook('onResponse', async (req, reply) => {
    const pathname = (req.url || '').split('?')[0];
    if (
      reply.statusCode >= 200 &&
      reply.statusCode < 400 &&
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.method !== 'OPTIONS' &&
      /^\/api\/v1\/(?:budgets|topups|hierarchy|users|teams|bus|organizations|orgs|models|finops|broker\/me\/topups|idp\/sync|identity\/sync)(?:\/|$)/.test(
        pathname,
      )
    ) {
      bumpFinopsCacheEpoch(services);
    }
    if (HEALTH_PROBE_PATHS.has(pathname) && reply.statusCode < 400) {
      return;
    }
    const elapsedMs = Math.max(0, Date.now() - (reqStartTimes.get(req) ?? Date.now()));
    const authUser = getAuthenticatedUser(req);
    const meta = {
      method: req.method,
      path: pathname,
      statusCode: reply.statusCode,
      responseTimeMs: elapsedMs,
      ...(authUser ? { userEmail: authUser.email, userRole: authUser.role } : {}),
    };
    if (reply.statusCode >= 500) {
      req.log.error(meta, 'request completed with server error');
    } else if (reply.statusCode >= 400) {
      req.log.warn(meta, 'request completed with client error');
    } else {
      req.log.info(meta, 'request completed');
    }
  });

  const corsAllowlist = buildCorsOriginAllowlist(config);
  await app.register(
    cors,
    corsAllowlist
      ? {
          delegator: (req, cb) => {
            const rawOrigin = req.headers.origin;
            const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
            if (!originHeader) {
              cb(null, {
                origin: true,
                credentials: true,
                exposedHeaders: EXPOSED_AGY_HEADERS,
              });
              return;
            }
            const normalizedOrigin = normalizeOrigin(originHeader);
            const derivedRequestOrigin = deriveRequestOrigin(req);
            const allowed =
              normalizedOrigin !== null &&
              (corsAllowlist.has(normalizedOrigin) ||
                (derivedRequestOrigin !== null && normalizedOrigin === derivedRequestOrigin));
            cb(null, {
              origin: allowed,
              credentials: true,
              exposedHeaders: EXPOSED_AGY_HEADERS,
            });
          },
        }
      : {
          origin: true,
          credentials: true,
          exposedHeaders: EXPOSED_AGY_HEADERS,
        },
  );

  // Fixed-Window IP Rate Limiting for High-Risk Public Auth & Device Endpoints (SEC-08)
  app.addHook('onRequest', async (req, reply) => {
    const method = req.method.toUpperCase();
    const pathname = (req.url || '').split('?')[0];
    const clientIp = extractClientIp(req, config.trustedProxyHops);

    if (method === 'GET' && pathname === '/api/v1/broker/me/usage') {
      const isRelay = await isAuthenticatedBrokerRelay(req, services);
      const usageIp = await resolveTrustedClientIp(req, services, isRelay);
      const rawDpop = req.headers.dpop;
      const hasDpop = Boolean((Array.isArray(rawDpop) ? rawDpop[0] : rawDpop)?.trim());
      const rawRelayToken = isRelay ? req.headers['x-agy-broker-access-token'] : undefined;
      const relayCandidate =
        (Array.isArray(rawRelayToken) ? rawRelayToken[0] : rawRelayToken)
          ?.trim()
          .replace(/^(bearer|dpop)\s+/i, '')
          .trim() ?? '';
      const rawAuth = req.headers.authorization;
      const authCandidate =
        (Array.isArray(rawAuth) ? rawAuth[0] : rawAuth)
          ?.trim()
          .replace(/^(bearer|dpop)\s+/i, '')
          .trim() ?? '';
      const brokerCandidate =
        relayCandidate || (authCandidate.startsWith('agy_bt_') ? authCandidate : '');
      let hasVerifiedBrokerToken = false;
      if (hasDpop && brokerCandidate.startsWith('agy_bt_')) {
        try {
          await brokerCrypto.verifyBrokerAccessToken(brokerCandidate);
          hasVerifiedBrokerToken = true;
        } catch {
          hasVerifiedBrokerToken = false;
        }
      }
      // Verified DPoP broker tokens are governed by the per-device 60/min cap inside routes/broker.ts
      // so a shared office NAT is not throttled at the unauthenticated per-IP backstop.
      if (!hasVerifiedBrokerToken) {
        const limit = isRelay ? 3000 : 120;
        const res = await rateLimiter.consume(`broker-me-usage-ip:${usageIp}`, limit, 60);
        if (!res.allowed) {
          return sendRateLimitedReply(
            reply,
            res,
            'Too many personal usage requests from this IP address. Please retry later.',
          );
        }
      }
      return;
    }

    if (pathname === '/api/v1/auth/partner/sso' && (method === 'GET' || method === 'POST')) {
      const res = await rateLimiter.consume(`partner-sso-ip:${clientIp}`, 60, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many partner SSO requests from this IP address. Please retry later.',
        );
      }
      return;
    }

    if (pathname === '/scim/v2' || pathname.startsWith('/scim/v2/')) {
      const res = await rateLimiter.consume(`scim-ip:${clientIp}`, 300, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many SCIM requests from this IP address. Please retry later.',
        );
      }
      return;
    }

    if (pathname.startsWith('/api/v1/auth/saml/')) {
      const res = await rateLimiter.consume(`auth-saml-ip:${clientIp}`, 120, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many SAML authentication requests from this IP address. Please retry later.',
        );
      }
      return;
    }

    if (pathname.startsWith('/api/v1/auth/oidc/')) {
      const res = await rateLimiter.consume(`auth-oidc-ip:${clientIp}`, 120, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many OIDC authentication requests from this IP address. Please retry later.',
        );
      }
      return;
    }

    if (pathname.startsWith('/api/v1/setup/')) {
      const res = await rateLimiter.consume(`setup-public-ip:${clientIp}`, 300, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many setup requests from this IP address. Please retry later.',
        );
      }
      return;
    }

    if (method !== 'POST') return;

    if (pathname === '/api/v1/auth/login') {
      const res = await rateLimiter.consume(`login-ip:${clientIp}`, 10, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many login attempts from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/mfa/verify') {
      const res = await rateLimiter.consume(`mfa-verify-ip:${clientIp}`, 10, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many MFA verification attempts from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/mfa/disable') {
      const res = await rateLimiter.consume(`mfa-disable-ip:${clientIp}`, 10, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many MFA disable attempts from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/change-password') {
      const res = await rateLimiter.consume(`change-password-ip:${clientIp}`, 10, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many password change attempts from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/discover') {
      const res = await rateLimiter.consume(`auth-discover-ip:${clientIp}`, 30, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many sign-in discovery requests from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/register') {
      const res = await rateLimiter.consume(`auth-register-ip:${clientIp}`, 30, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many registration requests from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/exchange') {
      const res = await rateLimiter.consume(`auth-exchange-ip:${clientIp}`, 60, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many token exchange requests from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/internal/alerts/ingest') {
      const res = await rateLimiter.consume(`alerts-ingest-ip:${clientIp}`, 300, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many alert ingest requests from this IP address. Please retry later.',
        );
      }
    } else if (
      pathname === '/api/v1/broker/device/complete' ||
      pathname === '/api/v1/broker/device/complete-bootstrap' ||
      pathname === '/api/v1/broker/bootstrap/complete' ||
      pathname === '/api/v1/broker/token' ||
      pathname === '/api/v1/broker/token/refresh' ||
      pathname === '/api/v1/broker/workload-exchange' ||
      pathname === '/api/v1/broker/revoke'
    ) {
      const isRelay = await isAuthenticatedBrokerRelay(req, services);
      const brokerIp = await resolveTrustedClientIp(req, services, isRelay);
      const limit = isRelay ? 600 : 180;
      const bucketSlug = pathname.slice('/api/v1/broker/'.length).replace(/\//g, '-');
      const res = await rateLimiter.consume(`broker-${bucketSlug}-ip:${brokerIp}`, limit, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many broker requests from this IP address. Please retry later.',
        );
      }
    } else if (pathname === '/api/v1/auth/partner/handoff') {
      const res = await rateLimiter.consume(`partner-handoff-ip:${clientIp}`, 60, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many partner handoff requests from this IP address. Please retry later.',
        );
      }
    // Note: /api/v1/broker/device/start (300/60s per IP) and /api/v1/broker/device/poll
    // (60/60s per enrollment, 3000/60s per IP) enforce rate limiting directly inside routes/broker.ts.
    } else if (pathname === '/api/v1/broker/me/topups') {
      const isRelay = await isAuthenticatedBrokerRelay(req, services);
      const topupIp = await resolveTrustedClientIp(req, services, isRelay);
      const limit = isRelay ? 300 : 30;
      const res = await rateLimiter.consume(`broker-me-topups-ip:${topupIp}`, limit, 60);
      if (!res.allowed) {
        return sendRateLimitedReply(
          reply,
          res,
          'Too many broker top-up requests from this IP address. Please retry later.',
        );
      }
    }
  });

  // The evaluation runner has no user session. Its routes answer only to a caller that has the
  // relay secret and a run token. The route then checks that the token belongs to the run.
  app.addHook('onRequest', async (req, reply) => {
    if (!isEvalRunnerPath((req.url || '').split('?')[0])) return;
    const allowed = hasRunnerCredentials(req, config);
    const clientIp = extractClientIp(req, config.trustedProxyHops);
    const limit = await rateLimiter.consume(
      `eval-runner-${allowed ? 'relay' : 'denied'}-ip:${clientIp}`,
      allowed ? 3000 : 60,
      60,
    );
    if (!limit.allowed) {
      return sendRateLimitedReply(reply, limit, 'Too many evaluation runner requests.');
    }
    if (!allowed) {
      return reply.code(401).send({
        error: 'Evaluation runner credentials are missing or not valid.',
        code: 'EVAL_RUNNER_UNAUTHORIZED',
      });
    }
  });

  // Identity Extraction Hook:
  // 1) Google Cloud IAP headers when TRUST_IAP_HEADERS=true
  // 2) Signed HTTP-only `agy_session` cookie (attached in ALL modes including OIDC_ENFORCE=true)
  // Inactive (suspended/offboarded) and revoked (sessionVersion mismatch) session cookies are
  // tracked separately so protected routes immediately reject with 403 USER_INACTIVE or
  // 401 SESSION_REVOKED while public endpoints (e.g. /portal/whoami) never treat them as active.
  const inactiveSessionUsers = new WeakMap<FastifyRequest, User>();
  const revokedSessionRequests = new WeakMap<FastifyRequest, boolean>();
  const iapRejectionErrors = new WeakMap<
    FastifyRequest,
    Extract<IapJwtVerificationResult, { ok: false }>
  >();
  app.addHook('onRequest', async (req) => {
    let iapDetected = false;
    if (config.trustIapHeaders) {
      const hasIapHeader = Boolean(
        req.headers['x-goog-iap-jwt-assertion'] || req.headers['x-goog-authenticated-user-email'],
      );
      if (hasIapHeader) {
        const iapRes = await verifyIapJwtAssertion(req, services);
        if (iapRes.ok) {
          setIapIdentity(req, iapRes.identity);
          iapDetected = true;
        } else {
          iapRejectionErrors.set(req, iapRes);
        }
      }
    }

    const cookies = parseCookieHeader(req.headers.cookie);
    const rawSession = cookies[SESSION_COOKIE_NAME];
    if (rawSession) {
      const claims = await verifySessionToken(rawSession, services.sessionSecret);
      if (claims) {
        const user = await services.repo.getUser(claims.userId);
        if (user) {
          const currentSessionVersion = user.sessionVersion ?? 1;
          if (user.status !== 'active') {
            inactiveSessionUsers.set(req, user);
          } else if (claims.sv !== currentSessionVersion) {
            revokedSessionRequests.set(req, true);
          } else {
            setAuthenticatedUser(req, user, 'session');
            setRequestAuthMethod(req, claims.am, 'session');
            if (req.authContext) {
              req.authContext.mfaVerified =
                claims.mfaVerified !== undefined
                  ? claims.mfaVerified
                  : Boolean(user.mfaEnabled);
            }
          }
        }
      }
    }

    if (iapDetected && !getRequestAuthMethod(req)) {
      setRequestAuthMethod(req, 'iap', 'iap');
    }
  });

  // Cross-Mode CSRF Protection (SEC-03 / API-45):
  // Enforces Origin / Referer / Sec-Fetch-Site validation on EVERY non-GET /api/v1/* browser
  // request across ALL auth modes (including gcp_identity IAP and OIDC_ENFORCE=true), exempting
  // explicit Authorization Bearer/DPoP, authenticated broker relays, SAML ACS POST, and
  // non-browser / internal webhook paths carrying no browser session or IAP cookie.
  const requireCsrfOriginHeader =
    config.nodeEnv !== 'test' ||
    process.env.CSRF_REQUIRE_ORIGIN?.trim().toLowerCase() === 'true';
  app.addHook('onRequest', async (req, reply) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return;
    }
    const pathname = (req.url || '').split('?')[0];
    if (!pathname.startsWith('/api/v1/')) {
      return;
    }
    if (extractBearerToken(req) || hasDpopRequestAuth(req)) {
      return;
    }
    if (isPublicSamlPath(pathname)) {
      return;
    }
    if (await isAuthenticatedBrokerRelay(req, services)) {
      return;
    }
    const hasBrowserAuth = hasBrowserSessionOrIapAuth(req);
    if (!hasBrowserAuth && CSRF_EXEMPT_NON_BROWSER_PATHS.has(pathname)) {
      return;
    }

    const fetchSite = String(req.headers['sec-fetch-site'] ?? '').trim().toLowerCase();
    if (fetchSite === 'cross-site') {
      return reply.code(403).send({
        error: 'Cross-site request blocked by CSRF policy.',
        code: 'CSRF_ORIGIN_MISMATCH',
      });
    }

    const rawOrigin = req.headers.origin;
    const rawReferer = req.headers.referer;
    const originHeader = (Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin)?.trim();
    const refererHeader = (Array.isArray(rawReferer) ? rawReferer[0] : rawReferer)?.trim();

    if (originHeader) {
      const candidateOrigin = normalizeOrigin(originHeader);
      const derived = deriveRequestOrigin(req);
      const okOrigin =
        candidateOrigin !== null &&
        ((derived !== null && candidateOrigin === derived) ||
          (corsAllowlist !== null && corsAllowlist.has(candidateOrigin)));
      if (!okOrigin) {
        return reply.code(403).send({
          error: 'Cross-site request blocked by CSRF origin policy.',
          code: 'CSRF_ORIGIN_MISMATCH',
        });
      }
    } else if (refererHeader) {
      const candidateReferer = normalizeOrigin(refererHeader);
      const derived = deriveRequestOrigin(req);
      const okReferer =
        candidateReferer !== null &&
        ((derived !== null && candidateReferer === derived) ||
          (corsAllowlist !== null && corsAllowlist.has(candidateReferer)));
      if (!okReferer) {
        return reply.code(403).send({
          error: 'Cross-site request blocked by CSRF referer policy.',
          code: 'CSRF_ORIGIN_MISMATCH',
        });
      }
    } else if (hasBrowserAuth && fetchSite !== 'same-origin') {
      if (fetchSite !== '' || requireCsrfOriginHeader) {
        return reply.code(403).send({
          error:
            'Missing Origin, Referer, or Sec-Fetch-Site: same-origin header on authenticated state-changing request.',
          code: 'CSRF_ORIGIN_MISSING',
        });
      }
    }
  });

  // Helper to resolve an IAP-authenticated identity to an active User (or reply 403)
  const resolveIapAuthenticatedUser = async (
    req: FastifyRequest,
    reply: FastifyReply,
    pathname: string,
    iapIdentity: IapIdentity,
  ): Promise<
    | { kind: 'user'; user: User }
    | { kind: 'allow_self_enroll' }
    | { kind: 'replied'; reply: FastifyReply }
  > => {
    let matched = await services.repo.getUserByEmail(iapIdentity.email);
    if (!matched) {
      matched = resolveAllowlistedServiceAccountUser(services, {
        email: iapIdentity.email,
        subject: iapIdentity.subject,
        provider: 'gcp_cloud_identity',
      });
    }
    if (!matched) {
      matched = await tryAutoProvisionIapUser(services, iapIdentity);
    }
    if (!matched) {
      const idpConfig = await services.repo.getIdpConfig();
      if (idpConfig.unmappedUserPolicy === 'jit_default_team') {
        if (req.method === 'POST' && pathname === '/api/v1/portal/self-enroll') {
          return { kind: 'allow_self_enroll' };
        }
        return {
          kind: 'replied',
          reply: reply.code(403).send({
            error:
              'Your Google Cloud Identity account is not yet enrolled. Complete self-enrollment in the Developer Portal.',
            code: 'USER_NOT_ENROLLED',
          }),
        };
      }
      return {
        kind: 'replied',
        reply: reply.code(403).send({
          error:
            'Your Google Cloud Identity account is not a member of any mapped AI Gateway IdP group. Ask your organization administrator for access.',
          code: 'UNMAPPED_IDP_GROUP',
        }),
      };
    }
    if (matched.status !== 'active') {
      return {
        kind: 'replied',
        reply: reply.code(403).send({
          error: `Access denied: enterprise account is '${matched.status}'`,
          code: 'USER_INACTIVE',
        }),
      };
    }
    setAuthenticatedUser(req, matched, 'iap');
    setRequestAuthMethod(req, 'iap', 'iap');
    return { kind: 'user', user: matched };
  };

  // Unified Authentication & RBAC Enforcement Hook
  const isSessionOrOidcMode =
    config.authMode === 'self_serve' ||
    config.authMode === 'local_pilot' ||
    config.authMode === 'oidc_sso';

  if (config.oidcEnforce || isSessionOrOidcMode || config.authMode === 'gcp_identity') {
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'OPTIONS') return;
      const pathname = (req.url || '').split('?')[0];
      if (!pathname.startsWith('/api/v1/')) {
        return;
      }
      // Already checked by the runner hook above.
      if (isEvalRunnerPath(pathname)) return;

      // 1. OIDC_ENFORCE=true mode (SEC-02):
      // Accepts Scoped Admin API Tokens (`pat_agy_*`), OIDC Bearer tokens, verified signed
      // `agy_session` cookies, AND verified Cloud Run IAP identities (when TRUST_IAP_HEADERS=true).
      if (config.oidcEnforce) {
        if (
          PUBLIC_OIDC_ENFORCE_PATHS.has(pathname) ||
          isPublicSetupPath(pathname) ||
          isPublicSamlPath(pathname)
        ) {
          return;
        }
        let authUser: User | undefined;
        const bearerToken = extractBearerToken(req);
        if (bearerToken && bearerToken.startsWith(ADMIN_API_TOKEN_PREFIX)) {
          const patResult = await authenticateAdminApiToken(
            req,
            reply,
            bearerToken,
            pathname,
            services,
            config,
          );
          if (patResult.replied) return patResult.replied;
          return;
        }
        if (bearerToken) {
          const resolved = await resolveOidcUser(bearerToken, services);
          if (!resolved.user) {
            return reply.code(resolved.statusCode ?? 401).send({
              error: resolved.errorMessage ?? 'Invalid OIDC token',
              code: resolved.errorCode ?? 'INVALID_OIDC_TOKEN',
            });
          }
          authUser = resolved.user;
          setAuthenticatedUser(req, authUser, 'oidc');
          setRequestAuthMethod(req, 'oidc', 'oidc');
        } else {
          const sessionUser = getAuthenticatedUser(req);
          if (sessionUser) {
            if (sessionUser.status !== 'active') {
              return reply.code(403).send({
                error: `Access denied: enterprise account is '${sessionUser.status}'`,
                code: 'USER_INACTIVE',
              });
            }
            authUser = sessionUser;
          } else if (revokedSessionRequests.has(req)) {
            return reply.code(401).send({
              error: 'Session has been revoked. Please sign in again.',
              code: 'SESSION_REVOKED',
            });
          } else if (inactiveSessionUsers.has(req)) {
            const inactiveUser = inactiveSessionUsers.get(req)!;
            return reply.code(403).send({
              error: `Access denied: enterprise account is '${inactiveUser.status}'`,
              code: 'USER_INACTIVE',
            });
          } else if (config.trustIapHeaders) {
            const iapIdentity = getIapIdentity(req);
            if (iapIdentity) {
              const iapResolved = await resolveIapAuthenticatedUser(
                req,
                reply,
                pathname,
                iapIdentity,
              );
              if (iapResolved.kind === 'allow_self_enroll') return;
              if (iapResolved.kind === 'replied') return iapResolved.reply;
              authUser = iapResolved.user;
            } else {
              const iapErr = iapRejectionErrors.get(req);
              if (iapErr) {
                return reply.code(401).send({
                  error: iapErr.error,
                  code:
                    iapErr.reason === 'missing_assertion'
                      ? 'MISSING_IAP_JWT_ASSERTION'
                      : 'INVALID_IAP_JWT_ASSERTION',
                  reason: iapErr.reason,
                });
              }
            }
          }
        }

        if (!authUser) {
          return reply.code(401).send({
            error:
              'OIDC Bearer token, verified session cookie, or trusted IAP identity is required when OIDC_ENFORCE=true',
            code: 'MISSING_OIDC_TOKEN',
          });
        }
        const mustChangeReply = checkMustChangePassword(req, reply, pathname, authUser);
        if (mustChangeReply) return mustChangeReply;
        const mfaReply = await checkRequireAdminMfa(
          req,
          reply,
          pathname,
          authUser,
          config,
          services,
        );
        if (mfaReply) return mfaReply;
        const denied = checkRouteRbac(req, reply, pathname, authUser, config);
        if (denied) return denied;
        return;
      }

      // Public endpoints exempt in oidc_sso, local_pilot/self_serve & gcp_identity modes
      if (isPublicApiPath(pathname)) {
        return;
      }

      // 2. Signed Session / OIDC SSO Mode (`AUTH_MODE=oidc_sso | local_pilot | self_serve`)
      if (isSessionOrOidcMode) {
        const bearerToken = extractBearerToken(req);
        if (bearerToken && bearerToken.startsWith(ADMIN_API_TOKEN_PREFIX)) {
          const patResult = await authenticateAdminApiToken(
            req,
            reply,
            bearerToken,
            pathname,
            services,
            config,
          );
          if (patResult.replied) return patResult.replied;
          return;
        }

        let authUser = getAuthenticatedUser(req);
        if (!authUser) {
          if (bearerToken) {
            const resolved = await resolveOidcUser(bearerToken, services);
            if (!resolved.user) {
              return reply.code(resolved.statusCode ?? 401).send({
                error: resolved.errorMessage ?? 'Invalid OIDC token',
                code: resolved.errorCode ?? 'INVALID_OIDC_TOKEN',
              });
            }
            authUser = resolved.user;
            setAuthenticatedUser(req, authUser, 'oidc');
            setRequestAuthMethod(req, 'oidc', 'oidc');
          }
        }

        if (!authUser) {
          if (revokedSessionRequests.has(req)) {
            return reply.code(401).send({
              error: 'Session has been revoked. Please sign in again.',
              code: 'SESSION_REVOKED',
            });
          }
          const inactiveUser = inactiveSessionUsers.get(req);
          if (inactiveUser) {
            return reply.code(403).send({
              error: `Access denied: enterprise account is '${inactiveUser.status}'`,
              code: 'USER_INACTIVE',
            });
          }
          return reply.code(401).send({
            error: 'Authentication required. Please sign in to continue.',
            code: 'UNAUTHENTICATED',
          });
        }
        if (authUser.status !== 'active') {
          return reply.code(403).send({
            error: `Access denied: enterprise account is '${authUser.status}'`,
            code: 'USER_INACTIVE',
          });
        }

        const mustChangeReply = checkMustChangePassword(req, reply, pathname, authUser);
        if (mustChangeReply) return mustChangeReply;
        const mfaReply = await checkRequireAdminMfa(
          req,
          reply,
          pathname,
          authUser,
          config,
          services,
        );
        if (mfaReply) return mfaReply;
        const denied = checkRouteRbac(req, reply, pathname, authUser, config);
        if (denied) return denied;
        return;
      }

      // 3. Google Cloud Identity / Cloud Run IAP Mode (`AUTH_MODE=gcp_identity`)
      //    AUTH-03: Also honors valid signed `agy_session` cookies (from break-glass recovery or
      //    secondary OIDC/SAML SSO) while keeping IAP header trust strictly env-gated.
      if (config.authMode === 'gcp_identity') {
        let authUser: User | undefined;
        const bearerToken = extractBearerToken(req);
        if (bearerToken && bearerToken.startsWith(ADMIN_API_TOKEN_PREFIX)) {
          const patResult = await authenticateAdminApiToken(
            req,
            reply,
            bearerToken,
            pathname,
            services,
            config,
          );
          if (patResult.replied) return patResult.replied;
          return;
        }
        if (bearerToken) {
          const resolved = await resolveOidcUser(bearerToken, services);
          if (!resolved.user) {
            return reply.code(resolved.statusCode ?? 401).send({
              error: resolved.errorMessage ?? 'Invalid OIDC token',
              code: resolved.errorCode ?? 'INVALID_OIDC_TOKEN',
            });
          }
          authUser = resolved.user;
          setAuthenticatedUser(req, authUser, 'oidc');
          setRequestAuthMethod(req, 'oidc', 'oidc');
        } else {
          const sessionUser = getAuthenticatedUser(req);
          if (sessionUser) {
            if (sessionUser.status !== 'active') {
              return reply.code(403).send({
                error: `Access denied: enterprise account is '${sessionUser.status}'`,
                code: 'USER_INACTIVE',
              });
            }
            authUser = sessionUser;
          } else {
            const iapIdentity = config.trustIapHeaders ? getIapIdentity(req) : undefined;
            const iapErr = config.trustIapHeaders ? iapRejectionErrors.get(req) : undefined;
            if (iapIdentity) {
              const iapResolved = await resolveIapAuthenticatedUser(
                req,
                reply,
                pathname,
                iapIdentity,
              );
              if (iapResolved.kind === 'allow_self_enroll') return;
              if (iapResolved.kind === 'replied') return iapResolved.reply;
              authUser = iapResolved.user;
            } else if (iapErr) {
              return reply.code(401).send({
                error: iapErr.error,
                code:
                  iapErr.reason === 'missing_assertion'
                    ? 'MISSING_IAP_JWT_ASSERTION'
                    : 'INVALID_IAP_JWT_ASSERTION',
                reason: iapErr.reason,
              });
            } else if (revokedSessionRequests.has(req)) {
              return reply.code(401).send({
                error: 'Session has been revoked. Please sign in again.',
                code: 'SESSION_REVOKED',
              });
            } else if (inactiveSessionUsers.has(req)) {
              const inactiveUser = inactiveSessionUsers.get(req)!;
              return reply.code(403).send({
                error: `Access denied: enterprise account is '${inactiveUser.status}'`,
                code: 'USER_INACTIVE',
              });
            } else {
              return reply.code(401).send({
                error: 'Google Cloud Identity (IAP), verified session cookie, or OIDC authentication is required',
                code: 'UNAUTHENTICATED',
              });
            }
          }
        }

        const mustChangeReply = checkMustChangePassword(req, reply, pathname, authUser);
        if (mustChangeReply) return mustChangeReply;
        const mfaReply = await checkRequireAdminMfa(
          req,
          reply,
          pathname,
          authUser,
          config,
          services,
        );
        if (mfaReply) return mfaReply;
        const denied = checkRouteRbac(req, reply, pathname, authUser, config);
        if (denied) return denied;
      }
    });
  } else {
    // Even in dev_open mode, explicitly authenticate `Bearer pat_agy_*` tokens (enforcing
    // expiration, revocation, and RBAC), reject session cookies for inactive/revoked users,
    // and enforce `mustChangePassword` on password sessions.
    app.addHook('onRequest', async (req, reply) => {
      if (req.method === 'OPTIONS') return;
      const pathname = (req.url || '').split('?')[0];
      if (
        !pathname.startsWith('/api/v1/') ||
        isPublicApiPath(pathname) ||
        isEvalRunnerPath(pathname)
      ) {
        return;
      }
      const bearerToken = extractBearerToken(req);
      if (bearerToken && bearerToken.startsWith(ADMIN_API_TOKEN_PREFIX)) {
        const patResult = await authenticateAdminApiToken(
          req,
          reply,
          bearerToken,
          pathname,
          services,
          config,
        );
        if (patResult.replied) return patResult.replied;
        return;
      }
      const sessionUser = getAuthenticatedUser(req);
      if (sessionUser) {
        const mustChangeReply = checkMustChangePassword(req, reply, pathname, sessionUser);
        if (mustChangeReply) return mustChangeReply;
      }
      const inactiveUser = inactiveSessionUsers.get(req);
      if (inactiveUser && !sessionUser) {
        return reply.code(403).send({
          error: `Access denied: enterprise account is '${inactiveUser.status}'`,
          code: 'USER_INACTIVE',
        });
      }
      if (revokedSessionRequests.has(req) && !sessionUser) {
        return reply.code(401).send({
          error: 'Session has been revoked. Please sign in again.',
          code: 'SESSION_REVOKED',
        });
      }
    });
  }

  // API-11 preHandler guard for POST /api/v1/auth/exchange (registered in routes/portal.ts):
  // enforces policy toggles, canonical resolveVerifiedOidcBearerUser linking, mustChangePassword,
  // requireAdminMfa, and IAP JWT verification before the route handler mints an ephemeral key.
  app.addHook('preHandler', async (req, reply) => {
    if (req.method.toUpperCase() !== 'POST') return;
    const pathname = (req.url || '').split('?')[0];
    if (pathname !== '/api/v1/auth/exchange') return;

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    const rawBodyToken = typeof body?.oidcToken === 'string' ? body.oidcToken.trim() : '';
    const bearerToken = extractBearerToken(req);
    const rawOidcToken = rawBodyToken || bearerToken;

    if (rawOidcToken && rawOidcToken.startsWith(ADMIN_API_TOKEN_PREFIX)) {
      return reply.code(401).send({
        error: 'Admin API tokens cannot be exchanged via /api/v1/auth/exchange',
        code: 'INVALID_OIDC_TOKEN',
      });
    }

    const [opsSettings, idpConfig] = await Promise.all([
      services.repo.getOpsSettings(),
      services.repo.getIdpConfig(),
    ]);

    if (opsSettings.deploymentProfile === 'government_citizen') {
      return reply.code(403).send({
        error: 'Ephemeral key exchange is disabled for the government_citizen deployment profile.',
        code: 'EXCHANGE_DISABLED',
      });
    }
    if (opsSettings.zeroExposureBrokerEnabled === false) {
      return reply.code(403).send({
        error: 'Token exchange is disabled because the zero-exposure token broker is disabled by organization policy.',
        code: 'BROKER_DISABLED',
      });
    }

    if (rawOidcToken) {
      const resolved = await resolveVerifiedOidcBearerUser(rawOidcToken, services);
      if (!resolved.user) {
        return reply.code(resolved.statusCode ?? 401).send({
          error: resolved.errorMessage ?? 'Invalid OIDC token',
          code: resolved.errorCode ?? 'INVALID_OIDC_TOKEN',
        });
      }
      if (resolved.user.userId.startsWith('sa:')) {
        return reply.code(403).send({
          error: 'Service accounts cannot exchange tokens for user virtual keys',
          code: 'FORBIDDEN_ROLE',
        });
      }
      setAuthenticatedUser(req, resolved.user, 'oidc');
      setRequestAuthMethod(req, 'oidc', 'oidc');
      return;
    }

    const sessionUser = getAuthenticatedUser(req);
    if (sessionUser) {
      if (sessionUser.status !== 'active') {
        return reply.code(403).send({
          error: `Access denied: enterprise account is '${sessionUser.status}'`,
          code: 'USER_INACTIVE',
        });
      }
      const authMethod = getRequestAuthMethod(req);
      if (authMethod === 'password' && !isLocalAuthEnabledForDeployment(config, idpConfig)) {
        return reply.code(403).send({
          error:
            'Platform password authentication has been disabled. Sign in with your enterprise identity provider.',
          code: 'LOCAL_AUTH_DISABLED',
        });
      }
      const mustChangeReply = checkMustChangePassword(req, reply, pathname, sessionUser);
      if (mustChangeReply) return mustChangeReply;
      const mfaReply = await checkRequireAdminMfa(
        req,
        reply,
        pathname,
        sessionUser,
        config,
        services,
        idpConfig,
      );
      if (mfaReply) return mfaReply;
      return;
    }

    if (revokedSessionRequests.has(req)) {
      return reply.code(401).send({
        error: 'Session has been revoked. Please sign in again.',
        code: 'SESSION_REVOKED',
      });
    }
    const inactiveUser = inactiveSessionUsers.get(req);
    if (inactiveUser) {
      return reply.code(403).send({
        error: `Access denied: enterprise account is '${inactiveUser.status}'`,
        code: 'USER_INACTIVE',
      });
    }
    const iapErr = config.trustIapHeaders ? iapRejectionErrors.get(req) : undefined;
    if (iapErr && !getIapIdentity(req)) {
      return reply.code(401).send({
        error: iapErr.error,
        code:
          iapErr.reason === 'missing_assertion'
            ? 'MISSING_IAP_JWT_ASSERTION'
            : 'INVALID_IAP_JWT_ASSERTION',
        reason: iapErr.reason,
      });
    }
  });

  // Global error handler mapping DB/upstream errors and sanitizing 5xx details in production
  app.setErrorHandler((err, _req, reply) => {
    const dbMapped = mapKnownDatabaseError(err);
    if (dbMapped) {
      return reply.code(dbMapped.statusCode).send({
        error: dbMapped.message,
        code: dbMapped.code,
      });
    }

    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const rawMessage = err instanceof Error ? err.message : 'Internal server error';
    const rawCode = (err as { code?: unknown }).code;

    if (statusCode >= 500) {
      app.log.error(err);
      if (config.nodeEnv === 'production') {
        if (err instanceof BudgetServiceUnavailableError) {
          return reply.code(503).send({
            error: 'Enterprise AI budget service temporarily unavailable',
            code: err.code,
          });
        }
        if (err instanceof LiteLlmUpstreamError) {
          return reply.code(err.statusCode).send({
            error:
              err.statusCode === 504
                ? 'Upstream LiteLLM gateway request timed out'
                : 'Upstream LiteLLM gateway request failed',
            code: err.code,
          });
        }
        return reply.code(statusCode).send({
          error: 'Internal server error',
          code: 'INTERNAL_ERROR',
        });
      }
    }

    return reply.code(statusCode).send({
      error: rawMessage,
      code:
        typeof rawCode === 'string' && rawCode
          ? rawCode
          : statusCode >= 500
            ? 'INTERNAL_ERROR'
            : 'BAD_REQUEST',
    });
  });

  // Process liveness probe (SRE-1): returns 200 whenever Node is alive, independent of DB/Redis
  app.get('/livez', async (_req, reply) => {
    return reply.code(200).send({
      status: 'alive',
      service: 'agy-control-plane',
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness / healthcheck endpoint (SRE-1):
  // Returns 200 whenever PostgreSQL/SQLite DB is reachable (status: 'degraded' when Redis is
  // temporarily unreachable so Cloud Run never crash-loops the Control Plane during a Redis
  // incident); returns 503 ONLY if the DB itself is unreachable.
  // Registered on /healthz (internal Cloud Run probes), /health, and /api/v1/health
  // because Google Frontend (GFE) intercepts external /healthz requests on *.run.app.
  const handleHealthCheck = async (_req: FastifyRequest, reply: FastifyReply) => {
    const [dbConnected, redisPingOk] = await Promise.all([
      repo.ping(2_000),
      budgetEngine.ping(2_000),
    ]);

    let failClosedOnRedisError = true;
    if (dbConnected) {
      try {
        const ops = await repo.getOpsSettings();
        failClosedOnRedisError = ops.failClosedOnRedisError;
      } catch {
        failClosedOnRedisError = true;
      }
    }

    const redisConfigured = budgetEngine.mode === 'redis';
    const redisConnected = redisConfigured ? redisPingOk : false;
    const policiesSynced = redisConfigured ? budgetEngine.policiesSynced : true;
    const fullyHealthy =
      dbConnected &&
      (!redisConfigured || !failClosedOnRedisError || (redisConnected && policiesSynced));

    return reply.code(dbConnected ? 200 : 503).send({
      status: fullyHealthy ? 'ok' : 'degraded',
      service: 'agy-control-plane',
      authMode: config.authMode,
      seedMode: config.seedMode,
      telemetrySource: bqTelemetry.isFinOpsEnabled ? 'bigquery' : 'sql',
      dbDriver: repo.driver,
      dbConnected,
      redisMode: budgetEngine.mode,
      redisConnected,
      policiesSynced,
      litellmMode: litellmClient.isRemote ? 'remote' : 'local',
      timestamp: new Date().toISOString(),
    });
  };

  const webIndexPath = path.join(config.webDistDir, 'index.html');
  app.get('/healthz', handleHealthCheck);
  app.get('/health', async (req, reply) => {
    appendVaryHeader(reply, 'Accept');
    const accept = String(req.headers.accept ?? '');
    if (
      accept.includes('text/html') &&
      !accept.includes('application/json') &&
      fs.existsSync(webIndexPath)
    ) {
      reply.header('Cache-Control', 'no-cache');
      return reply
        .type('text/html; charset=utf-8')
        .send(await fs.promises.readFile(webIndexPath, 'utf8'));
    }
    return handleHealthCheck(req, reply);
  });
  app.get('/api/v1/health', handleHealthCheck);

  // Register Control Plane REST API + SCIM 2.0 + Service Accounts + Alerts + Live Gateway Routes
  registerAuthRoutes(app, services);
  registerAdminTokenRoutes(app, services);
  registerOidcSsoRoutes(app, services);
  registerSamlSsoRoutes(app, services);
  registerAccessReviewRoutes(app, services);
  registerBrokerRoutes(app, services);
  registerPartnerAuthRoutes(app, services);
  registerSetupRoutes(app, services);
  registerOnboardingRoutes(app, services);
  registerOverviewRoutes(app, services);
  registerHomeRoutes(app, services);
  registerAnalyticsRoutes(app, services);
  registerSeriesRoutes(app, services);
  registerDeepDiveRoutes(app, services);
  registerFinOpsRoutes(app, services);
  registerFinOpsAdvancedRoutes(app, services);
  registerToolRoutes(app, services);
  registerBudgetLimitRoutes(app, services);
  registerHierarchyRoutes(app, services);
  registerModelAndOpsRoutes(app, services);
  registerEvalRoutes(app, services);
  registerEvalRunnerRoutes(app, services);
  registerTopUpRoutes(app, services);
  registerIdentityRoutes(app, services);
  registerPortalRoutes(app, services);
  registerLogRoutes(app, services);
  registerAlertRoutes(app, services);
  registerInternalTelemetryRoutes(app, services);
  registerInboxRoutes(app, services);
  registerScimRoutes(app, services);
  registerServiceAccountRoutes(app, services);
  registerLiveGatewayRoutes(app, services);

  // Support RFC 7644 SCIM 2.0 `application/scim+json` payloads if not already registered by scim.ts
  if (!app.hasContentTypeParser('application/scim+json')) {
    app.addContentTypeParser('application/scim+json', { parseAs: 'string' }, (req, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      if (req.method.toUpperCase() === 'DELETE' && raw.trim().length === 0) {
        done(null, undefined);
        return;
      }
      defaultJsonParser(req, raw, done);
    });
  }

  // Serve built React SPA (`apps/web/dist`) + client-side history fallback when available (LIVE-09)
  if (fs.existsSync(webIndexPath)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: false,
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        const normalized = filePath.split(path.sep).join('/');
        if (normalized.includes('/assets/')) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else if (path.basename(filePath) === 'index.html') {
          reply.header('Cache-Control', 'no-cache');
        }
      },
    });

    app.setNotFoundHandler((req, reply) => {
      const url = req.url || '';
      if (
        req.method === 'GET' &&
        !url.startsWith('/api/') &&
        !url.startsWith('/scim/') &&
        !url.startsWith('/gateway/') &&
        !url.startsWith('/healthz') &&
        !url.startsWith('/livez')
      ) {
        reply.header('Cache-Control', 'no-cache');
        return reply.type('text/html; charset=utf-8').sendFile('index.html');
      }
      return reply.code(404).send({
        error: `Route ${req.method} ${url} not found`,
        code: 'NOT_FOUND',
      });
    });
  } else {
    app.setNotFoundHandler((req, reply) => {
      return reply.code(404).send({
        error: `Route ${req.method} ${req.url} not found`,
        code: 'NOT_FOUND',
      });
    });
  }

  const idpAutoSync = startIdpAutoSyncScheduler(services);
  const maintenance = startMaintenanceScheduler(services);
  if (
    config.nodeEnv !== 'test' &&
    process.env.DISABLE_BUDGET_SNAPSHOT !== 'true'
  ) {
    // Runs independently of DISABLE_IN_PROCESS_MAINTENANCE (which is true in Terraform Cloud Run)
    // and coordinates across replicas via the Redis lock `agy:lock:budget_snapshot`.
    budgetSnapshot.start();
  }

  app.addHook('onClose', async () => {
    idpAutoSync.stop();
    maintenance.stop();
    budgetSnapshot.stop();
    await rateLimiter.close();
    await budgetEngine.close();
    await repo.close();
  });

  return { app, services };
}

function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    const current = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(process.argv[1]);
    return current === entry;
  } catch {
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  }
}

if (isMainModule()) {
  const start = async () => {
    const { app, services } = await buildApp();
    const shutdown = async (signal: string) => {
      app.log.info({ signal }, `Shutting down ${BRAND_NAME} control plane`);
      await app.close();
      process.exit(0);
    };
    process.once('SIGTERM', () => void shutdown('SIGTERM'));
    process.once('SIGINT', () => void shutdown('SIGINT'));

    await app.listen({
      port: services.config.port,
      host: services.config.host,
    });
  };

  start().catch((err) => {
    console.error('Failed to start @agy/api server:', err);
    process.exit(1);
  });
}
