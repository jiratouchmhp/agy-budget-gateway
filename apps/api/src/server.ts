import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import type { Redis } from 'ioredis';
import type { User, UserRole } from '@agy/shared';
import { isPostgresUrl, loadConfig, type AppConfig } from './config.js';
import { bootstrapProductionData } from './db/bootstrap.js';
import { PgControlPlaneRepository } from './db/pgRepository.js';
import {
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from './db/repository.js';
import { seedIfEmpty } from './db/seed.js';
import { BigQueryTelemetryService } from './services/bigqueryTelemetry.js';
import { BrokerCryptoService } from './services/brokerCrypto.js';
import { BudgetEngine, BudgetServiceUnavailableError } from './services/budgetEngine.js';
import { CloudTraceClient } from './services/cloudTraceClient.js';
import { IdpAdapter, type VerifiedOidcClaims } from './services/idpAdapter.js';
import { IdpDirectorySyncService } from './services/idpDirectorySync.js';
import { LiteLlmClient, LiteLlmUpstreamError, type FetchImpl } from './services/litellmClient.js';
import {
  SESSION_COOKIE_NAME,
  parseCookieHeader,
  resolveSessionSecret,
  verifySessionToken,
} from './services/sessionAuth.js';
import {
  getAuthenticatedUser,
  getIapIdentity,
  resolveAllowlistedServiceAccountUser,
  setAuthenticatedUser,
  setIapIdentity,
  tryAutoProvisionIapUser,
  type AppServices,
  type IapIdentity,
} from './routes/context.js';
import { registerAnalyticsRoutes } from './routes/analytics.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBrokerRoutes } from './routes/broker.js';
import { registerFinOpsRoutes } from './routes/finops.js';
import { registerHierarchyRoutes } from './routes/hierarchy.js';
import { registerIdentityRoutes } from './routes/identity.js';
import { registerLiveGatewayRoutes } from './routes/liveGateway.js';
import { registerLogRoutes } from './routes/logs.js';
import { registerModelAndOpsRoutes } from './routes/models.js';
import { registerOidcSsoRoutes } from './routes/oidcSso.js';
import { registerOnboardingRoutes } from './routes/onboarding.js';
import { registerOverviewRoutes } from './routes/overview.js';
import { registerPartnerAuthRoutes } from './routes/partnerAuth.js';
import { registerPortalRoutes } from './routes/portal.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerToolRoutes } from './routes/tools.js';
import { registerTopUpRoutes } from './routes/topups.js';

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

export interface BuildAppServiceOverrides {
  bqTelemetry?: BigQueryTelemetryService;
  brokerCrypto?: BrokerCryptoService;
  cloudTraceClient?: CloudTraceClient;
  idpDirectorySync?: IdpDirectorySyncService;
  litellmClient?: LiteLlmClient;
  redisClient?: Redis;
  oidcFetchImpl?: FetchImpl;
}

const HEALTH_PROBE_PATHS = new Set(['/healthz', '/health', '/api/v1/health']);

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
  'X-AGY-Requested-Model',
  'X-AGY-Served-Model',
  'X-AGY-Triggered-Scope',
  'X-AGY-Model-Armor-Verdict',
  'X-AGY-Model-Armor-Findings',
  'X-AGY-Trace-Id',
  'X-AGY-Request-Id',
  'X-AGY-Cost-Usd',
  'X-AGY-Cache-Savings-Usd',
];

const PUBLIC_API_PATHS = new Set([
  '/api/v1/health',
  '/api/v1/ops/capabilities',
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
  '/api/v1/broker/revoke',
  '/api/v1/portal/whoami',
]);

const PUBLIC_OIDC_ENFORCE_PATHS = new Set([
  '/api/v1/auth/exchange',
  '/api/v1/health',
  '/api/v1/auth/partner/handoff',
  '/api/v1/auth/partner/sso',
  '/api/v1/broker/.well-known/jwks.json',
  '/api/v1/broker/device/start',
  '/api/v1/broker/device/poll',
  '/api/v1/broker/device/complete',
  '/api/v1/broker/device/complete-bootstrap',
  '/api/v1/broker/bootstrap/complete',
  '/api/v1/broker/token',
  '/api/v1/broker/revoke',
]);

function isPublicSetupPath(pathname: string): boolean {
  return pathname.startsWith('/api/v1/setup/');
}

function isPublicApiPath(pathname: string): boolean {
  return PUBLIC_API_PATHS.has(pathname) || isPublicSetupPath(pathname);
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

function extractIapIdentity(req: FastifyRequest): IapIdentity | null {
  const rawEmailHeader = req.headers['x-goog-authenticated-user-email'];
  const rawEmail = (Array.isArray(rawEmailHeader) ? rawEmailHeader[0] : rawEmailHeader)?.trim();
  if (!rawEmail) return null;
  const email = rawEmail.replace(/^accounts\.google\.com:/i, '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;

  const rawIdHeader = req.headers['x-goog-authenticated-user-id'];
  const rawId = (Array.isArray(rawIdHeader) ? rawIdHeader[0] : rawIdHeader)?.trim();
  const subject = rawId ? rawId.replace(/^accounts\.google\.com:/i, '').trim() : undefined;
  return subject ? { email, subject } : { email };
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
  const m = method.toUpperCase();
  // First-Time Admin Onboarding Wizard is strictly org_admin (GET /status returns minimal { completed } for non-admins)
  if (pathname.startsWith('/api/v1/onboarding/')) {
    if (m === 'GET' && pathname === '/api/v1/onboarding/status') {
      return null;
    }
    return ['org_admin'];
  }
  // Plane B SOC prompt audit requires elevated admin roles
  if (m === 'GET' && pathname.startsWith('/api/v1/logs/soc')) {
    return ['org_admin', 'bu_admin'];
  }
  // Ops guardrail settings (contains webhook URLs) & Identity config/mappings:
  // Read allowed for org_admin/bu_admin; write restricted strictly to org_admin (matches ROLE_PERMISSIONS_MATRIX).
  if (
    m === 'GET' &&
    (pathname.startsWith('/api/v1/identity') || pathname === '/api/v1/ops/settings')
  ) {
    return ['org_admin', 'bu_admin'];
  }
  // SRE System Health & SLO Summary
  if (m === 'GET' && pathname === '/api/v1/ops/health-summary') {
    return ['org_admin', 'bu_admin', 'finops_viewer'];
  }
  // Turnkey MDM Bundle Generator (route enforces BU/Team scoping for bu_admin/team_manager)
  if (m === 'GET' && pathname.startsWith('/api/v1/ops/mdm-bundle/')) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Org-Wide Active Virtual Key Inventory & Single-Key Revocation (route enforces BU/Team scope)
  if ((m === 'GET' || m === 'DELETE') && (pathname === '/api/v1/keys' || pathname.startsWith('/api/v1/keys/'))) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  // Admin audit trail requires elevated admin roles
  if (m === 'GET' && pathname.startsWith('/api/v1/logs/admin')) {
    return ['org_admin', 'bu_admin'];
  }
  // Executive Overview, full Org Hierarchy, FinOps Ledger, Traces & Org Alerts require Ops/Manager/FinOps roles
  if (
    (m === 'GET' || m === 'HEAD') &&
    (pathname === '/api/v1/overview' ||
      pathname === '/api/v1/hierarchy' ||
      pathname === '/api/v1/users' ||
      pathname === '/api/v1/users/export.csv' ||
      pathname === '/api/v1/analytics/efficiency' ||
      pathname === '/api/v1/analytics/chargeback' ||
      pathname === '/api/v1/analytics/focus/export.csv' ||
      pathname === '/api/v1/analytics/digest/preview' ||
      pathname === '/api/v1/analytics/tools' ||
      pathname === '/api/v1/analytics/tools/export.csv' ||
      pathname.startsWith('/api/v1/logs/finops') ||
      pathname.startsWith('/api/v1/logs/tools') ||
      pathname.startsWith('/api/v1/logs/alerts') ||
      pathname.startsWith('/api/v1/logs/traces/'))
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'];
  }
  if (m === 'GET' || m === 'HEAD') {
    return null; // Any active authenticated user (e.g. /portal/me, /models, /ops/mdm-config, self-scoped /topups)
  }
  // Platform-wide Identity provider config/mappings, Partner Federation writes, Ops guardrail settings, and Phase 1 kill-switch are strictly org_admin
  if (
    pathname === '/api/v1/identity/config' ||
    pathname.startsWith('/api/v1/identity/mappings') ||
    pathname.startsWith('/api/v1/identity/partners') ||
    pathname === '/api/v1/ops/settings' ||
    pathname === '/api/v1/ops/test-webhook' ||
    pathname === '/api/v1/ops/revoke-phase1-keys' ||
    pathname.startsWith('/api/v1/hierarchy/orgs') ||
    pathname.startsWith('/api/v1/hierarchy/bus')
  ) {
    return ['org_admin'];
  }
  if (
    pathname.startsWith('/api/v1/hierarchy') ||
    pathname.startsWith('/api/v1/models') ||
    pathname.startsWith('/api/v1/ops') ||
    pathname.startsWith('/api/v1/identity') ||
    pathname === '/api/v1/topups/emergency' ||
    pathname === '/api/v1/analytics/digest/send'
  ) {
    return ['org_admin', 'bu_admin'];
  }
  if (
    pathname.startsWith('/api/v1/budgets/') ||
    pathname === '/api/v1/gateway/simulate' ||
    /^\/api\/v1\/topups\/[^/]+\/decide$/.test(pathname)
  ) {
    return ['org_admin', 'bu_admin', 'team_manager'];
  }
  if (
    /^\/api\/v1\/logs\/alerts\/[^/]+\/ack$/.test(pathname) ||
    pathname === '/api/v1/logs/alerts/ack-all'
  ) {
    return ['org_admin', 'bu_admin', 'team_manager', 'finops_viewer'];
  }
  return null;
}

async function resolveOidcUser(
  bearerToken: string,
  services: AppServices,
): Promise<{ user?: User; errorCode?: string; errorMessage?: string; statusCode?: number }> {
  const idpConfig = await services.repo.getIdpConfig();
  let claims: VerifiedOidcClaims;
  try {
    claims = await services.idpAdapter.verifyOidcToken(bearerToken, idpConfig);
  } catch (err) {
    return {
      statusCode: 401,
      errorCode: 'INVALID_OIDC_TOKEN',
      errorMessage: err instanceof Error ? err.message : 'Invalid OIDC token',
    };
  }

  let authUser: User | null = resolveAllowlistedServiceAccountUser(services, {
    email: claims.email,
    subject: claims.subject,
    provider: claims.provider,
    displayName: claims.displayName,
  });
  if (!authUser) {
    authUser = await services.repo.getUserByIdpSubject(claims.provider, claims.subject);
    if (!authUser && claims.email) {
      authUser = await services.repo.getUserByEmail(claims.email);
    }
  }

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
  const sessionSecret = resolveSessionSecret(config);

  const repo: ControlPlaneRepository = isPostgresUrl(config.databaseUrl)
    ? new PgControlPlaneRepository(config.databaseUrl)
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

  const budgetEngine = new BudgetEngine(repo, config, serviceOverrides.redisClient);
  await budgetEngine.init();

  const brokerCrypto = serviceOverrides.brokerCrypto ?? new BrokerCryptoService(config);
  await budgetEngine.syncBrokerJwksToRedis(brokerCrypto.getPublicJwks());

  const idpAdapter = new IdpAdapter(config);
  const idpDirectorySync =
    serviceOverrides.idpDirectorySync ?? new IdpDirectorySyncService(config);
  const litellmClient = serviceOverrides.litellmClient ?? new LiteLlmClient(config);
  const bqTelemetry = serviceOverrides.bqTelemetry ?? new BigQueryTelemetryService(config);
  const cloudTraceClient = serviceOverrides.cloudTraceClient ?? new CloudTraceClient();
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

  // Identity Extraction Hook:
  // 1) Google Cloud IAP headers when TRUST_IAP_HEADERS=true
  // 2) Signed HTTP-only `agy_session` cookie (attached when valid so /portal/whoami & protected routes see it)
  app.addHook('onRequest', async (req) => {
    if (config.trustIapHeaders) {
      const iapIdentity = extractIapIdentity(req);
      if (iapIdentity) {
        setIapIdentity(req, iapIdentity);
      }
    }

    if (!config.oidcEnforce) {
      const cookies = parseCookieHeader(req.headers.cookie);
      const rawSession = cookies[SESSION_COOKIE_NAME];
      if (rawSession) {
        const claims = await verifySessionToken(rawSession, services.sessionSecret);
        if (claims) {
          const user = await services.repo.getUser(claims.userId);
          if (user && user.status === 'active') {
            setAuthenticatedUser(req, user, 'session');
          }
        }
      }
    }
  });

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

      // 1. Strict OIDC_ENFORCE mode (preserves mandatory OIDC Bearer check including on /portal/whoami)
      if (config.oidcEnforce) {
        if (PUBLIC_OIDC_ENFORCE_PATHS.has(pathname) || isPublicSetupPath(pathname)) {
          return;
        }
        const bearerToken = extractBearerToken(req);
        if (!bearerToken) {
          return reply.code(401).send({
            error: 'OIDC Bearer token is required when OIDC_ENFORCE=true',
            code: 'MISSING_OIDC_TOKEN',
          });
        }
        const resolved = await resolveOidcUser(bearerToken, services);
        if (!resolved.user) {
          return reply.code(resolved.statusCode ?? 401).send({
            error: resolved.errorMessage ?? 'Invalid OIDC token',
            code: resolved.errorCode ?? 'INVALID_OIDC_TOKEN',
          });
        }
        setAuthenticatedUser(req, resolved.user, 'oidc');
        const requiredRoles = getRequiredRolesForRoute(req.method, pathname);
        if (requiredRoles && !requiredRoles.includes(resolved.user.role)) {
          return reply.code(403).send({
            error: `Insufficient role '${resolved.user.role}' for ${req.method} ${pathname}`,
            code: 'FORBIDDEN_ROLE',
          });
        }
        return;
      }

      // Public endpoints exempt in oidc_sso, local_pilot/self_serve & gcp_identity modes
      if (isPublicApiPath(pathname)) {
        return;
      }

      // 2. Signed Session / OIDC SSO Mode (`AUTH_MODE=oidc_sso | local_pilot | self_serve`)
      if (isSessionOrOidcMode) {
        let authUser = getAuthenticatedUser(req);
        if (!authUser) {
          const bearerToken = extractBearerToken(req);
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
          }
        }

        if (!authUser) {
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

        // CSRF origin defense for cookie-authenticated state-changing requests
        const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
        const cookies = parseCookieHeader(req.headers.cookie);
        if (isMutating && Boolean(cookies[SESSION_COOKIE_NAME]) && !extractBearerToken(req)) {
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
          const candidateOrigin = originHeader
            ? normalizeOrigin(originHeader)
            : refererHeader
              ? normalizeOrigin(refererHeader)
              : null;
          if (candidateOrigin) {
            const derived = deriveRequestOrigin(req);
            const okOrigin =
              (derived !== null && candidateOrigin === derived) ||
              (corsAllowlist !== null && corsAllowlist.has(candidateOrigin));
            if (!okOrigin) {
              return reply.code(403).send({
                error: 'Cross-site request blocked by CSRF origin policy.',
                code: 'CSRF_ORIGIN_MISMATCH',
              });
            }
          }
        }

        const requiredRoles = getRequiredRolesForRoute(req.method, pathname);
        if (requiredRoles && !requiredRoles.includes(authUser.role)) {
          return reply.code(403).send({
            error: `Insufficient role '${authUser.role}' for ${req.method} ${pathname}`,
            code: 'FORBIDDEN_ROLE',
          });
        }
        return;
      }

      // 3. Google Cloud Identity / Cloud Run IAP Mode (`AUTH_MODE=gcp_identity`)
      if (config.authMode === 'gcp_identity') {
        let authUser: User | undefined;
        const bearerToken = extractBearerToken(req);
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
        } else {
          const iapIdentity = getIapIdentity(req);
          if (!iapIdentity) {
            return reply.code(401).send({
              error: 'Google Cloud Identity (IAP) or OIDC authentication is required',
              code: 'UNAUTHENTICATED',
            });
          }
          let matched = await services.repo.getUserByEmail(iapIdentity.email);
          if (!matched) {
            matched = resolveAllowlistedServiceAccountUser(services, {
              email: iapIdentity.email,
              subject: iapIdentity.subject,
              provider: 'gcp_cloud_identity',
            });
          }
          if (!matched) {
            // Attempt live Cloud Identity group lookup -> JIT provision mapped BU/Team/Role
            matched = await tryAutoProvisionIapUser(services, iapIdentity);
          }
          if (!matched) {
            const idpConfig = await services.repo.getIdpConfig();
            if (idpConfig.unmappedUserPolicy === 'jit_default_team') {
              if (req.method === 'POST' && pathname === '/api/v1/portal/self-enroll') {
                return;
              }
              return reply.code(403).send({
                error:
                  'Your Google Cloud Identity account is not yet enrolled. Complete self-enrollment in the Developer Portal.',
                code: 'USER_NOT_ENROLLED',
              });
            }
            return reply.code(403).send({
              error:
                'Your Google Cloud Identity account is not a member of any mapped AI Gateway IdP group. Ask your organization administrator for access.',
              code: 'UNMAPPED_IDP_GROUP',
            });
          }
          if (matched.status !== 'active') {
            return reply.code(403).send({
              error: `Access denied: enterprise account is '${matched.status}'`,
              code: 'USER_INACTIVE',
            });
          }
          authUser = matched;
          setAuthenticatedUser(req, authUser, 'iap');
        }

        const requiredRoles = getRequiredRolesForRoute(req.method, pathname);
        if (requiredRoles && !requiredRoles.includes(authUser.role)) {
          return reply.code(403).send({
            error: `Insufficient role '${authUser.role}' for ${req.method} ${pathname}`,
            code: 'FORBIDDEN_ROLE',
          });
        }
      }
    });
  }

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

  // Deep readiness / healthcheck endpoint (pings DB & Memorystore Redis).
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
    const healthy =
      dbConnected &&
      (!redisConfigured || !failClosedOnRedisError || (redisConnected && policiesSynced));

    return reply.code(healthy ? 200 : 503).send({
      status: healthy ? 'ok' : 'degraded',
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

  app.get('/healthz', handleHealthCheck);
  app.get('/health', handleHealthCheck);
  app.get('/api/v1/health', handleHealthCheck);

  // Register Control Plane REST API + Live Gateway Routes
  registerAuthRoutes(app, services);
  registerOidcSsoRoutes(app, services);
  registerBrokerRoutes(app, services);
  registerPartnerAuthRoutes(app, services);
  registerSetupRoutes(app, services);
  registerOnboardingRoutes(app, services);
  registerOverviewRoutes(app, services);
  registerAnalyticsRoutes(app, services);
  registerFinOpsRoutes(app, services);
  registerToolRoutes(app, services);
  registerHierarchyRoutes(app, services);
  registerModelAndOpsRoutes(app, services);
  registerTopUpRoutes(app, services);
  registerIdentityRoutes(app, services);
  registerPortalRoutes(app, services);
  registerLogRoutes(app, services);
  registerLiveGatewayRoutes(app, services);

  // Serve built React SPA (`apps/web/dist`) + client-side history fallback when available
  const webIndexPath = path.join(config.webDistDir, 'index.html');
  if (fs.existsSync(webIndexPath)) {
    await app.register(fastifyStatic, {
      root: config.webDistDir,
      prefix: '/',
      wildcard: false,
    });

    app.setNotFoundHandler((req, reply) => {
      const url = req.url || '';
      if (
        req.method === 'GET' &&
        !url.startsWith('/api/') &&
        !url.startsWith('/gateway/') &&
        !url.startsWith('/healthz')
      ) {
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

  app.addHook('onClose', async () => {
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
      app.log.info({ signal }, 'Shutting down Antigravity Control Plane');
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
