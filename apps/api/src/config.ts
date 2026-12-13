import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IdpProvider } from '@agy/shared';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  /** PostgreSQL connection string (GCP Cloud SQL / Docker). When unset, uses local node:sqlite. */
  databaseUrl: string;
  /** PostgreSQL SSL mode (e.g. `require` for Cloud SQL ENCRYPTED_ONLY over Private IP). */
  pgSslMode: string;
  /** SQLite file path (or `:memory:`) used when `databaseUrl` is not a Postgres URL. */
  sqlitePath: string;
  /** Redis connection URL (Memorystore / Docker). When unset, uses local atomic engine. */
  redisUrl: string;
  redisHost: string;
  redisPort: number;
  redisPassword: string;
  redisSsl: boolean;
  /** PEM Server CA certificate for Memorystore Redis SERVER_AUTHENTICATION TLS. */
  redisCaCert: string;
  /** LiteLLM OSS internal service URL. When unset, uses local virtual key store. */
  litellmInternalUrl: string;
  litellmMasterKey: string;
  /** Cloud Run IAM OIDC audience URL for authenticating calls to a private LiteLLM service. */
  litellmIamAudience: string;
  /** OIDC / Identity Provider configuration */
  idpProvider: IdpProvider;
  oidcEnforce: boolean;
  oidcIssuerUrl: string;
  oidcClientId: string;
  oidcJwksUri: string;
  /** Public hostnames for MDM config & Developer Portal snippets */
  gatewayPublicHost: string;
  controlPlaneHost: string;
  /** Default pre-call micro-USD reservation ($0.25 = 250,000 micro-USD) */
  estReservationMicroUsd: number;
  /** Path to built React SPA (`apps/web/dist`) for single-service Cloud Run hosting */
  webDistDir: string;
  /** Optional path to gateway/redis_budget.lua */
  luaScriptPath: string;
  /** Seed realistic enterprise demo data when database is empty */
  seedIfEmpty: boolean;
  /** Log level for Fastify */
  logLevel: string;
}

function findRepoRoot(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  let probe = currentDir;
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(probe, 'pnpm-workspace.yaml'))) {
      return probe;
    }
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return process.cwd();
}

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
}

function parseNumber(val: string | undefined, fallback: number): number {
  if (val === undefined || val === '') return fallback;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function buildDatabaseUrlFromEnv(env: NodeJS.ProcessEnv): string {
  if (env.DATABASE_URL && env.DATABASE_URL.trim().length > 0) {
    return env.DATABASE_URL.trim();
  }
  if (env.PGHOST && env.PGHOST.trim().length > 0) {
    const user = env.PGUSER?.trim() || 'agy';
    const pass = env.PGPASSWORD?.trim() ?? '';
    const host = env.PGHOST.trim();
    const port = parseNumber(env.PGPORT, 5432);
    const db = env.PGDATABASE?.trim() || 'agy_control_plane';
    const sslMode = env.PGSSLMODE?.trim() || 'require';
    const auth = pass
      ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}`
      : encodeURIComponent(user);
    return `postgresql://${auth}@${host}:${port}/${encodeURIComponent(db)}?sslmode=${encodeURIComponent(sslMode)}`;
  }
  return '';
}

function buildRedisUrlFromEnv(env: NodeJS.ProcessEnv): string {
  if (env.REDIS_URL && env.REDIS_URL.trim().length > 0) {
    return env.REDIS_URL.trim();
  }
  if (env.REDIS_HOST && env.REDIS_HOST.trim().length > 0) {
    const scheme = parseBool(env.REDIS_SSL, false) ? 'rediss' : 'redis';
    const host = env.REDIS_HOST.trim();
    const port = parseNumber(env.REDIS_PORT, 6379);
    const password = env.REDIS_PASSWORD?.trim();
    const auth = password ? `:${encodeURIComponent(password)}@` : '';
    return `${scheme}://${auth}${host}:${port}`;
  }
  return '';
}

function loadRedisCaCertFromEnv(env: NodeJS.ProcessEnv): string {
  const inline = env.REDIS_CA_CERT?.trim();
  if (inline) {
    return inline.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
  }
  const certPath = env.REDIS_CA_CERT_PATH?.trim();
  if (certPath && fs.existsSync(certPath)) {
    return fs.readFileSync(certPath, 'utf8').trim();
  }
  return '';
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = process.env;
  const repoRoot = findRepoRoot();
  const nodeEnv = env.NODE_ENV ?? 'development';
  const defaultHost = nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1';
  const idpRaw = (env.IDP_PROVIDER ?? 'entra_id').trim();
  const idpProvider: IdpProvider =
    idpRaw === 'gcp_cloud_identity' ? 'gcp_cloud_identity' : 'entra_id';
  const databaseUrl = buildDatabaseUrlFromEnv(env);
  const pgSslModeEnv = env.PGSSLMODE?.trim() ?? '';
  const pgSslMode =
    pgSslModeEnv ||
    (env.PGHOST?.trim() || databaseUrl.includes('sslmode=require') ? 'require' : '');

  const base: AppConfig = {
    nodeEnv,
    port: parseNumber(env.PORT, 8080),
    host: env.HOST?.trim() || defaultHost,
    databaseUrl,
    pgSslMode,
    sqlitePath: env.SQLITE_PATH?.trim() || path.join(repoRoot, '.data', 'control-plane.db'),
    redisUrl: buildRedisUrlFromEnv(env),
    redisHost: env.REDIS_HOST?.trim() ?? '',
    redisPort: parseNumber(env.REDIS_PORT, 6379),
    redisPassword: env.REDIS_PASSWORD?.trim() ?? '',
    redisSsl: parseBool(env.REDIS_SSL, false),
    redisCaCert: loadRedisCaCertFromEnv(env),
    litellmInternalUrl: env.LITELLM_INTERNAL_URL?.trim().replace(/\/+$/, '') ?? '',
    litellmMasterKey: env.LITELLM_MASTER_KEY?.trim() ?? '',
    litellmIamAudience: env.LITELLM_IAM_AUDIENCE?.trim() ?? '',
    idpProvider,
    oidcEnforce: parseBool(env.OIDC_ENFORCE, false),
    oidcIssuerUrl:
      env.OIDC_ISSUER_URL?.trim() ||
      'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
    oidcClientId: env.OIDC_CLIENT_ID?.trim() || 'agy-enterprise-control-plane',
    oidcJwksUri: env.OIDC_JWKS_URI?.trim() ?? '',
    gatewayPublicHost:
      env.GATEWAY_PUBLIC_HOST?.trim().replace(/\/+$/, '') || 'https://agy-gateway.corp.internal',
    controlPlaneHost:
      env.CONTROL_PLANE_HOST?.trim().replace(/\/+$/, '') || 'https://ai-portal.corp.internal',
    estReservationMicroUsd: parseNumber(env.BUDGET_EST_RESERVATION_MICRO_USD, 250_000),
    webDistDir: env.WEB_DIST_DIR?.trim() || path.join(repoRoot, 'apps', 'web', 'dist'),
    luaScriptPath: env.REDIS_LUA_PATH?.trim() || path.join(repoRoot, 'gateway', 'redis_budget.lua'),
    seedIfEmpty: parseBool(env.SEED_IF_EMPTY, true),
    logLevel: env.LOG_LEVEL?.trim() || (nodeEnv === 'test' ? 'silent' : 'info'),
  };

  return { ...base, ...overrides };
}

export function isPostgresUrl(url: string): boolean {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}
