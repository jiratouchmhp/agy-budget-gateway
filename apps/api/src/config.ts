import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AuthMode, IdpConfig, IdpProvider, IdpSourceConfig, SeedMode } from '@agy/shared';

export type ServiceAccountRole = 'directory_sync' | 'finops_digest' | 'org_admin';

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  /** PostgreSQL connection string (GCP Cloud SQL / Docker). When unset, uses local node:sqlite. */
  databaseUrl: string;
  /** PostgreSQL SSL mode (e.g. `require` for Cloud SQL ENCRYPTED_ONLY over Private IP). */
  pgSslMode: string;
  /** Optional PEM Server CA certificate for PostgreSQL TLS verification (`PG_CA_CERT` or `PGSSLROOTCERT`). */
  pgCaCert: string;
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
  /** Active authentication mode ('gcp_identity' | 'oidc_sso' | 'local_pilot' | 'self_serve' | 'dev_open') */
  authMode: AuthMode;
  /** Explicitly allows `AUTH_MODE=dev_open` in production only when paired with `TRUST_IAP_HEADERS=true` (isolated IAP-fronted demos; default false). */
  allowInsecureDevOpenInProd: boolean;
  /** OIDC / Identity Provider configuration */
  idpProvider: IdpProvider;
  oidcEnforce: boolean;
  oidcIssuerUrl: string;
  oidcClientId: string;
  /** Optional OIDC / Microsoft Entra ID client secret (from Secret Manager `OIDC_CLIENT_SECRET`) */
  oidcClientSecret: string;
  oidcJwksUri: string;
  /** Optional Google Cloud Identity hosted domain (`hd` claim) override */
  oidcGcpDomain: string;
  /** Optional Google Cloud Identity directory customer ID (e.g. `C0xxxxxxx`) */
  gcpDirectoryCustomerId: string;
  /** Allowlisted GCP service account emails permitted to invoke admin/sync routes when OIDC_ENFORCE=true */
  oidcAllowedServiceAccounts: string[];
  /** Per-SA role assignments parsed from `OIDC_SERVICE_ACCOUNT_ROLES` (legacy `OIDC_ALLOWED_SERVICE_ACCOUNTS` defaults to `org_admin`). */
  oidcServiceAccountRoles: Record<string, ServiceAccountRole>;
  /** Explicitly allows Day-0 bootstrap admin recovery when all org_admins are locked out (default false). */
  allowBootstrapRecovery: boolean;
  /** Deployed BigQuery Plane B SOC prompt audit retention in days (`PROMPT_AUDIT_RETENTION_DAYS`, default 90). */
  deployedPromptAuditRetentionDays: number;
  /** Trust Cloud Run / Load Balancer IAP identity headers (`X-Goog-Authenticated-User-Email`) */
  trustIapHeaders: boolean;
  /** Optional comma-separated allowed `aud` values for `X-Goog-IAP-JWT-Assertion` (`IAP_JWT_AUDIENCE`). */
  iapJwtAudience: string[];
  /** Require cryptographic verification of `X-Goog-IAP-JWT-Assertion` (default true when `nodeEnv === 'production' && trustIapHeaders`, else false unless `IAP_REQUIRE_JWT_ASSERTION=true`). */
  requireIapJwtAssertion: boolean;
  /** Sync `gatewayPublicHost` and `controlPlaneHost` from env vars into `ops_settings` on startup */
  syncPublicHostsFromEnv: boolean;
  /** Public hostnames for MDM config & Developer Portal snippets */
  gatewayPublicHost: string;
  controlPlaneHost: string;
  /** Default Model Armor template ID seeded into clean ops_settings */
  modelArmorTemplateId: string;
  /** Corporate Root CA PEM path emitted in MDM admin_settings.json (omitted when set to empty string) */
  corpCaCertPath: string;
  /** Explicit CORS origin allowlist (comma-separated via CORS_ALLOWED_ORIGINS) */
  corsAllowedOrigins: string[];
  /** Allows unauthenticated X-AGY-Simulate-User-Id header on /gateway/v1beta/* (default false in production) */
  enableGatewaySimulator: boolean;
  /** Initial default for Phase 1 static virtual keys (Testing / POC Only). Defaults false when mtlsEnabled=true. */
  allowPhase1StaticKeysDefault: boolean;
  /** True when the companion LiteLLM Gateway is fronted by an mTLS-verifying Load Balancer. */
  mtlsEnabled: boolean;
  /** Default pre-call micro-USD reservation ($0.25 = 250,000 micro-USD) */
  estReservationMicroUsd: number;
  /** Path to built React SPA (`apps/web/dist`) for single-service Cloud Run hosting */
  webDistDir: string;
  /** Optional path to gateway/redis_budget.lua */
  luaScriptPath: string;
  /** Legacy boolean flag preserved for compatibility with local tests */
  seedIfEmpty: boolean;
  /** Seed mode: 'bootstrap' (clean starter config, zero mock data), 'demo' (local sample data), or 'none' */
  seedMode: SeedMode;
  /** Explicitly allows `SEED_MODE=demo` in production PostgreSQL deployments (only for isolated evaluation stacks; default false). */
  allowDemoSeedInProd: boolean;
  /** Path to declarative starter bootstrap JSON file */
  bootstrapConfigPath: string;
  /** Optional inline JSON override for starter bootstrap config (e.g. from Terraform env var) */
  bootstrapConfigJson: string;
  /** Optional initial platform admin email ensured during bootstrap */
  bootstrapAdminEmail: string;
  /** Optional initial platform admin password hashed with scrypt when missing */
  bootstrapAdminPassword: string;
  /** When true, newly seeded Day-0 bootstrap admin must rotate password on first login (default true in production, false in test/dev unless explicitly set) */
  bootstrapForcePasswordChange: boolean;
  /** When true (`BOOTSTRAP_SKIP_WIZARD=true`), mark onboarding completed on Day-0 bootstrap */
  bootstrapSkipWizard: boolean;
  /** HMAC-SHA256 signing secret for HTTP-only `agy_session` cookies */
  sessionSecret: string;
  /** Optional dedicated AES-256-GCM master key for TOTP MFA secrets (`MFA_ENCRYPTION_KEY`); falls back to `sessionSecret` */
  mfaEncryptionKey: string;
  /** Optional allowlist of email domains permitted to self-register in self_serve mode */
  selfServeAllowedDomains: string[];
  /** Optional invite code required to self-register in self_serve mode */
  selfServeInviteCode: string;
  /** Live BigQuery Plane A FinOps usage table FQN (`project.dataset.table`) */
  bqFinopsTable: string;
  /** Live BigQuery Plane A Antigravity Tool & Agent usage table FQN (`project.dataset.table`) */
  bqToolUsageTable: string;
  /** Live BigQuery Plane B CMEK SOC prompt audit table FQN (`project.dataset.table`) */
  bqSocAuditTable: string;
  /** Cloud Run job that runs evaluations, `projects/../locations/../jobs/..` (`EVAL_RUNNER_JOB`). */
  evalRunnerJob: string;
  /** Optional GCP Cloud Billing export table FQN (`project.dataset.table`) for real reconciliation */
  bqBillingExportTable: string;
  /** Optional Source 3A: Vertex AI PAYG Request-Response BigQuery logging table (`project.dataset.table`) */
  bqAgyVertexDirectTable: string;
  /** Optional Source 3B: Vertex AI PAYG Data Access Cloud Audit Log BigQuery sink (`project.dataset.table`) */
  bqAgyVertexAuditTable: string;
  /** ES256 P-256 private key PEM for signing Zero-Key-Exposure broker tokens (`BROKER_SIGNING_PRIVATE_KEY_PEM`) */
  brokerSigningPrivateKeyPem: string;
  /** Secret pepper for HMAC-SHA256 citizen national ID hashing (`CITIZEN_ID_PEPPER`; dev/test fallback derived from sessionSecret) */
  citizenIdPepper: string;
  /** Directory containing cross-OS `agy-connect` binaries and checksums (`CLIENT_DOWNLOADS_DIR`) */
  clientDownloadsDir: string;
  /** Optional HTTPS base URL for externally hosted installer releases (`CLIENT_RELEASE_BASE_URL`) */
  clientReleaseBaseUrl: string;
  /** Latest `agy-connect` client version advertised in setup manifest & portal snippets (`AGY_CONNECT_VERSION`) */
  clientLatestVersion: string;
  /** Default IDE extension publisher ID (`CLIENT_EXTENSION_PUBLISHER_ID`), defaulting to `antigravity-gateway.agy-connect` */
  clientExtensionPublisherId: string;
  /** Optional JSON map of partner HMAC secrets (`PARTNER_HMAC_SECRETS_JSON`) so HS256 secrets stay out of DB */
  partnerHmacSecretsJson: string;
  /** Optional GCP project ID for reCAPTCHA Enterprise assessment (`RECAPTCHA_PROJECT_ID`) */
  recaptchaProjectId: string;
  /** Optional reCAPTCHA Enterprise site key (`RECAPTCHA_ENTERPRISE_SITE_KEY`) */
  recaptchaSiteKey: string;
  /** Streamline `/models` UI to Vertex AI Model Garden MaaS only by default (`MODEL_GARDEN_MAAS_ONLY`, default true). */
  modelGardenMaasOnly: boolean;
  /** Allow 1-click in-app Vertex AI Model Garden enablement via Control Plane SA (`ENABLE_MODEL_GARDEN_MANAGEMENT`, default true). */
  enableModelGardenManagement: boolean;
  /** Number of trusted reverse-proxy hops appending to X-Forwarded-For (`TRUSTED_PROXY_HOPS`, default 1). */
  trustedProxyHops: number;
  /** Shared HMAC secret authenticating `X-AGY-Broker-Relay: true` (`AGY_BROKER_RELAY_SECRET`, fallback HMAC from `litellmMasterKey`). */
  brokerRelaySecret: string;
  /** Log level for Fastify */
  logLevel: string;
}

export const DEFAULT_CLIENT_LATEST_VERSION = '1.9.0';
export const CLIENT_LATEST_VERSION =
  (process.env.AGY_CONNECT_VERSION?.trim() || DEFAULT_CLIENT_LATEST_VERSION).replace(/^v/i, '');
export const DEFAULT_EXTENSION_PUBLISHER_ID = 'antigravity-gateway.agy-connect';
export const LEGACY_EXTENSION_PUBLISHER_ID = 'gov-agy.agy-connect';
const EXTENSION_PUBLISHER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}\.[a-z0-9][a-z0-9-]{0,63}$/i;

export function parseClientLatestVersion(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim().replace(/^v/i, '');
  return cleaned || DEFAULT_CLIENT_LATEST_VERSION;
}

export function parseClientExtensionPublisherId(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim();
  if (cleaned && EXTENSION_PUBLISHER_ID_RE.test(cleaned)) {
    return cleaned;
  }
  return DEFAULT_EXTENSION_PUBLISHER_ID;
}

/**
 * Resolves the effective IDE extension publisher ID:
 * - Explicit custom (non-default, non-legacy) value saved in `opsSettings` wins.
 * - Otherwise falls back to env-configured `config.clientExtensionPublisherId` (which defaults
 *   to `antigravity-gateway.agy-connect`).
 */
export function resolveEffectiveExtensionPublisherId(
  opsPublisherId: string | null | undefined,
  config: Pick<AppConfig, 'clientExtensionPublisherId'>,
): string {
  const saved = (opsPublisherId ?? '').trim();
  const envConfigured = parseClientExtensionPublisherId(config.clientExtensionPublisherId);
  if (
    saved &&
    EXTENSION_PUBLISHER_ID_RE.test(saved) &&
    saved !== DEFAULT_EXTENSION_PUBLISHER_ID &&
    saved !== LEGACY_EXTENSION_PUBLISHER_ID
  ) {
    return saved;
  }
  return envConfigured;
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

function parseCsvList(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseHttpsBaseUrl(val: string | undefined): string {
  const trimmed = val?.trim().replace(/\/+$/, '') ?? '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function parseServiceAccountRoles(
  val: string | undefined,
): Record<string, ServiceAccountRole> {
  const result: Record<string, ServiceAccountRole> = {};
  if (!val) return result;
  for (const entry of parseCsvList(val)) {
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) continue;
    const email = entry.slice(0, eqIdx).trim().toLowerCase();
    const role = entry.slice(eqIdx + 1).trim().toLowerCase();
    if (!email) continue;
    if (role === 'directory_sync' || role === 'finops_digest' || role === 'org_admin') {
      result[email] = role;
    }
  }
  return result;
}

function parseAuthMode(raw: string | undefined): AuthMode | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === 'gcp_identity' ||
    normalized === 'oidc_sso' ||
    normalized === 'local_pilot' ||
    normalized === 'self_serve' ||
    normalized === 'dev_open'
  ) {
    return normalized;
  }
  return undefined;
}

function parseSeedMode(raw: string | undefined): SeedMode | undefined {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'bootstrap' || normalized === 'demo' || normalized === 'none') {
    return normalized;
  }
  return undefined;
}

const PLACEHOLDER_SECRET_EXACT = 'placeholder-oidc-client-secret-replace-me';
const PLACEHOLDER_SECRET_PREFIX_RE = /^placeholder[-_]/i;

export const PLACEHOLDER_CONTROL_PLANE_HOSTS: ReadonlySet<string> = new Set([
  'ai-portal.corp.internal',
  'ai-portal.example.com',
  'portal.example.com',
  'agy-gateway.corp.internal',
]);

export const PLACEHOLDER_GATEWAY_HOSTS: ReadonlySet<string> = new Set([
  'agy-gateway.corp.internal',
  'gateway.example.com',
  'agy-gateway.example.com',
]);

/**
 * Returns true when `CONTROL_PLANE_HOST` is blank, malformed, or still set to a default
 * placeholder hostname (e.g. `ai-portal.corp.internal`, `ai-portal.example.com`,
 * `portal.example.com`, `agy-gateway.corp.internal`).
 */
export function isPlaceholderControlPlaneHost(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return true;
    return PLACEHOLDER_CONTROL_PLANE_HOSTS.has(host);
  } catch {
    return true;
  }
}

/**
 * Returns true when `GATEWAY_PUBLIC_HOST` is blank, malformed, or still set to a default
 * placeholder hostname (e.g. `agy-gateway.corp.internal`, `gateway.example.com`).
 */
export function isPlaceholderGatewayHost(raw: string | null | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return true;
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
    if (!host) return true;
    return PLACEHOLDER_GATEWAY_HOSTS.has(host);
  } catch {
    return true;
  }
}

/**
 * Blocks `AUTH_MODE=dev_open` in production unless BOTH `ALLOW_INSECURE_DEV_OPEN_IN_PROD=true`
 * AND `TRUST_IAP_HEADERS=true` are explicitly enabled (preserving isolated IAP-fronted demos).
 */
export function assertSafeProductionAuthConfig(
  config: Pick<
    AppConfig,
    'nodeEnv' | 'authMode' | 'allowInsecureDevOpenInProd' | 'trustIapHeaders'
  >,
): void {
  if (
    config.nodeEnv === 'production' &&
    config.authMode === 'dev_open' &&
    !(config.allowInsecureDevOpenInProd === true && config.trustIapHeaders === true)
  ) {
    throw new Error(
      'AUTH_MODE=dev_open is blocked in production because it disables authentication and OIDC signature verification. Use AUTH_MODE=gcp_identity, oidc_sso, or local_pilot, or set both ALLOW_INSECURE_DEV_OPEN_IN_PROD=true and TRUST_IAP_HEADERS=true only for isolated IAP-fronted demo deployments.',
    );
  }
}

/**
 * Returns true when a secret value is an unreplaced bootstrap/Terraform placeholder
 * (e.g. `placeholder-oidc-client-secret-replace-me` or any `placeholder-*` / `placeholder_*` token).
 */
export function isPlaceholderSecret(val: string | null | undefined): boolean {
  const trimmed = (val ?? '').trim();
  if (!trimmed) return false;
  return (
    trimmed.toLowerCase() === PLACEHOLDER_SECRET_EXACT ||
    PLACEHOLDER_SECRET_PREFIX_RE.test(trimmed)
  );
}

/**
 * Trims a secret string and converts placeholder values to an empty string (`''`)
 * so unreplaced Terraform/bootstrap placeholders never pass secret checks or break PKCE flows.
 */
export function sanitizeSecretValue(val: string | null | undefined): string {
  const trimmed = (val ?? '').trim();
  if (!trimmed || isPlaceholderSecret(trimmed)) {
    return '';
  }
  return trimmed;
}

export function parseIdpProvider(raw: string | undefined): IdpProvider {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'gcp_cloud_identity') return 'gcp_cloud_identity';
  if (normalized === 'generic_oidc') return 'generic_oidc';
  if (normalized === 'saml_sso') return 'saml_sso';
  if (normalized === 'standalone_local') return 'standalone_local';
  if (normalized === 'self_serve') return 'self_serve';
  return 'entra_id';
}

export function isLocalAuthMode(mode: AuthMode): boolean {
  return mode === 'local_pilot' || mode === 'self_serve';
}

export function isStandaloneIdpProvider(provider: IdpProvider): boolean {
  return provider === 'standalone_local' || provider === 'self_serve';
}

export function isExternalIdpProvider(provider: IdpProvider): boolean {
  return (
    provider === 'gcp_cloud_identity' ||
    provider === 'entra_id' ||
    provider === 'generic_oidc' ||
    provider === 'saml_sso'
  );
}

/**
 * Returns true when a single IdP source represents a configured external identity provider
 * (Google Cloud Identity, Microsoft Entra ID, Generic OIDC, or SAML 2.0).
 */
export function isExternalIdpSourceConfigured(
  source: Pick<
    IdpSourceConfig,
    | 'provider'
    | 'gcpClientId'
    | 'gcpDomain'
    | 'gcpCustomerId'
    | 'entraTenantId'
    | 'entraClientId'
    | 'entraIssuerUrl'
    | 'oidcIssuerUrl'
    | 'oidcClientId'
    | 'samlEntityId'
    | 'samlSsoUrl'
    | 'samlCertificatePem'
    | 'samlCertPem'
  >,
): boolean {
  if (source.provider === 'gcp_cloud_identity') {
    return Boolean(
      source.gcpClientId.trim() ||
        source.gcpDomain.trim() ||
        source.gcpCustomerId.trim(),
    );
  }
  if (source.provider === 'entra_id') {
    return Boolean(
      source.entraTenantId.trim() ||
        source.entraClientId.trim() ||
        source.entraIssuerUrl.trim(),
    );
  }
  if (source.provider === 'generic_oidc') {
    return Boolean(source.oidcIssuerUrl.trim() || source.oidcClientId.trim());
  }
  if (source.provider === 'saml_sso') {
    const cert = (source.samlCertificatePem ?? source.samlCertPem ?? '').trim();
    return Boolean(source.samlEntityId?.trim() && source.samlSsoUrl?.trim() && cert);
  }
  return false;
}

/**
 * Returns true when at least one external IdP is configured in `sources` (if provided and
 * non-empty) or in the legacy singleton `idpConfig` (including SAML 2.0).
 */
export function hasConfiguredExternalIdp(
  idpConfig: IdpConfig,
  sources?: readonly IdpSourceConfig[],
): boolean {
  if (sources && sources.length > 0) {
    return sources.some(
      (s) => s.enabled && isExternalIdpProvider(s.provider) && isExternalIdpSourceConfigured(s),
    );
  }
  return isExternalIdpSourceConfigured({
    provider: idpConfig.activeProvider,
    gcpClientId: idpConfig.gcpClientId,
    gcpDomain: idpConfig.gcpDomain,
    gcpCustomerId: idpConfig.gcpCustomerId,
    entraTenantId: idpConfig.entraTenantId,
    entraClientId: idpConfig.entraClientId,
    entraIssuerUrl: idpConfig.entraIssuerUrl,
    oidcIssuerUrl: idpConfig.oidcIssuerUrl,
    oidcClientId: idpConfig.oidcClientId,
    samlEntityId: idpConfig.samlEntityId,
    samlSsoUrl: idpConfig.samlSsoUrl,
    samlCertificatePem: idpConfig.samlCertificatePem,
    samlCertPem: idpConfig.samlCertPem,
  });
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

function normalizeMultilinePem(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n');
}

function loadRedisCaCertFromEnv(env: NodeJS.ProcessEnv): string {
  const inline = normalizeMultilinePem(env.REDIS_CA_CERT);
  if (inline) {
    return inline;
  }
  const certPath = env.REDIS_CA_CERT_PATH?.trim();
  if (certPath && fs.existsSync(certPath)) {
    return fs.readFileSync(certPath, 'utf8').trim();
  }
  return '';
}

function loadPgCaCertFromEnv(env: NodeJS.ProcessEnv): string {
  const inline = normalizeMultilinePem(env.PG_CA_CERT);
  if (inline) {
    return inline;
  }
  const rootCertEnv = env.PGSSLROOTCERT?.trim();
  if (rootCertEnv) {
    if (rootCertEnv.includes('BEGIN CERTIFICATE')) {
      return normalizeMultilinePem(rootCertEnv);
    }
    if (fs.existsSync(rootCertEnv)) {
      return fs.readFileSync(rootCertEnv, 'utf8').trim();
    }
  }
  return '';
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const env = process.env;
  const repoRoot = findRepoRoot();
  const nodeEnv = overrides.nodeEnv ?? env.NODE_ENV ?? 'development';
  const defaultHost = nodeEnv === 'production' ? '0.0.0.0' : '127.0.0.1';
  const idpProvider = overrides.idpProvider ?? parseIdpProvider(env.IDP_PROVIDER);
  const databaseUrl = buildDatabaseUrlFromEnv(env);
  const effectiveDatabaseUrl =
    overrides.databaseUrl !== undefined ? overrides.databaseUrl : databaseUrl;
  const pgSslModeEnv = env.PGSSLMODE?.trim() ?? '';
  let urlSslMode = '';
  if (effectiveDatabaseUrl) {
    try {
      urlSslMode = new URL(effectiveDatabaseUrl).searchParams.get('sslmode')?.trim() ?? '';
    } catch {
      const m = /[?&]sslmode=([^&]+)/i.exec(effectiveDatabaseUrl);
      urlSslMode = m ? decodeURIComponent(m[1]).trim() : '';
    }
  }
  const pgSslMode =
    overrides.pgSslMode !== undefined
      ? overrides.pgSslMode.trim()
      : pgSslModeEnv || urlSslMode || (env.PGHOST?.trim() ? 'require' : '');
  const pgCaCert =
    overrides.pgCaCert !== undefined
      ? normalizeMultilinePem(overrides.pgCaCert)
      : loadPgCaCertFromEnv(env);
  const hasExplicitPublicHostEnv = Boolean(
    env.GATEWAY_PUBLIC_HOST?.trim() || env.CONTROL_PLANE_HOST?.trim(),
  );

  const trustIapHeaders = overrides.trustIapHeaders ?? parseBool(env.TRUST_IAP_HEADERS, false);
  const iapJwtAudience = (overrides.iapJwtAudience ?? parseCsvList(env.IAP_JWT_AUDIENCE))
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const requireIapJwtAssertion =
    overrides.requireIapJwtAssertion ??
    parseBool(env.IAP_REQUIRE_JWT_ASSERTION, nodeEnv === 'production' && trustIapHeaders);
  const oidcEnforce = overrides.oidcEnforce ?? parseBool(env.OIDC_ENFORCE, false);
  const seedIfEmpty = overrides.seedIfEmpty ?? parseBool(env.SEED_IF_EMPTY, true);

  const explicitAuthMode = overrides.authMode ?? parseAuthMode(env.AUTH_MODE);
  const authMode: AuthMode =
    explicitAuthMode ??
    (trustIapHeaders || oidcEnforce
      ? 'gcp_identity'
      : nodeEnv === 'production'
        ? 'local_pilot'
        : 'dev_open');
  const allowInsecureDevOpenInProd =
    overrides.allowInsecureDevOpenInProd ??
    env.ALLOW_INSECURE_DEV_OPEN_IN_PROD?.trim().toLowerCase() === 'true';

  assertSafeProductionAuthConfig({
    nodeEnv,
    authMode,
    allowInsecureDevOpenInProd,
    trustIapHeaders,
  });

  const explicitSeedMode = overrides.seedMode ?? parseSeedMode(env.SEED_MODE);
  const seedMode: SeedMode =
    explicitSeedMode ??
    (!seedIfEmpty ? 'none' : nodeEnv === 'production' ? 'bootstrap' : 'demo');
  const allowDemoSeedInProd =
    overrides.allowDemoSeedInProd ??
    (env.ALLOW_DEMO_SEED_IN_PROD?.trim().toLowerCase() === 'true');

  if (
    nodeEnv === 'production' &&
    isPostgresUrl(effectiveDatabaseUrl) &&
    seedMode === 'demo' &&
    !allowDemoSeedInProd
  ) {
    throw new Error(
      'SEED_MODE=demo is blocked in production PostgreSQL deployments so customer Day-0 environments never boot with synthetic demo data. Use SEED_MODE=bootstrap (default), or set ALLOW_DEMO_SEED_IN_PROD=true only for isolated evaluation stacks.',
    );
  }

  const sessionSecret = sanitizeSecretValue(overrides.sessionSecret ?? env.SESSION_SECRET);
  const mfaEncryptionKey = sanitizeSecretValue(
    overrides.mfaEncryptionKey ?? env.MFA_ENCRYPTION_KEY,
  );
  const oidcClientSecret = sanitizeSecretValue(
    overrides.oidcClientSecret ?? env.OIDC_CLIENT_SECRET,
  );
  const bootstrapForcePasswordChange =
    overrides.bootstrapForcePasswordChange ??
    parseBool(env.BOOTSTRAP_FORCE_PASSWORD_CHANGE, nodeEnv === 'production');
  const rawCitizenIdPepper = sanitizeSecretValue(
    overrides.citizenIdPepper ?? env.CITIZEN_ID_PEPPER,
  );
  const citizenIdPepper =
    rawCitizenIdPepper ||
    (nodeEnv !== 'production'
      ? crypto
          .createHash('sha256')
          .update(`agy-citizen-id-pepper:${sessionSecret || 'dev-local-session-secret'}`)
          .digest('hex')
      : '');
  const defaultContainerDownloadsDir = '/app/client-downloads';
  const clientDownloadsDir =
    env.CLIENT_DOWNLOADS_DIR?.trim() ||
    (fs.existsSync(defaultContainerDownloadsDir)
      ? defaultContainerDownloadsDir
      : path.join(repoRoot, 'client-downloads'));
  const clientReleaseBaseUrl =
    overrides.clientReleaseBaseUrl !== undefined
      ? parseHttpsBaseUrl(overrides.clientReleaseBaseUrl)
      : parseHttpsBaseUrl(env.CLIENT_RELEASE_BASE_URL);
  const clientLatestVersion = parseClientLatestVersion(
    overrides.clientLatestVersion ?? env.AGY_CONNECT_VERSION,
  );
  const clientExtensionPublisherId = parseClientExtensionPublisherId(
    overrides.clientExtensionPublisherId ?? env.CLIENT_EXTENSION_PUBLISHER_ID,
  );

  const legacyAllowedSas =
    overrides.oidcAllowedServiceAccounts ??
    parseCsvList(env.OIDC_ALLOWED_SERVICE_ACCOUNTS).map((e) => e.toLowerCase());
  const explicitSaRoles =
    overrides.oidcServiceAccountRoles ??
    parseServiceAccountRoles(env.OIDC_SERVICE_ACCOUNT_ROLES);
  const oidcServiceAccountRoles: Record<string, ServiceAccountRole> = {};
  for (const sa of legacyAllowedSas) {
    const norm = sa.trim().toLowerCase();
    if (norm) oidcServiceAccountRoles[norm] = 'org_admin';
  }
  for (const [sa, role] of Object.entries(explicitSaRoles)) {
    const norm = sa.trim().toLowerCase();
    if (norm && (role === 'directory_sync' || role === 'finops_digest' || role === 'org_admin')) {
      oidcServiceAccountRoles[norm] = role;
    }
  }
  const oidcAllowedServiceAccounts = Array.from(new Set(Object.keys(oidcServiceAccountRoles)));

  const deployedPromptAuditRetentionDays = Math.min(
    3650,
    Math.max(1, Math.round(parseNumber(env.PROMPT_AUDIT_RETENTION_DAYS, 90))),
  );
  const trustedProxyHops = Math.min(
    10,
    Math.max(1, Math.floor(parseNumber(env.TRUSTED_PROXY_HOPS, 1))),
  );
  const effectiveLitellmMasterKey =
    overrides.litellmMasterKey !== undefined
      ? overrides.litellmMasterKey.trim()
      : (env.LITELLM_MASTER_KEY?.trim() ?? '');
  const sanitizedLitellmMasterKey = sanitizeSecretValue(effectiveLitellmMasterKey);
  const explicitRelaySecret = sanitizeSecretValue(
    overrides.brokerRelaySecret ?? env.AGY_BROKER_RELAY_SECRET,
  );
  const brokerRelaySecret =
    explicitRelaySecret ||
    (sanitizedLitellmMasterKey
      ? crypto
          .createHmac('sha256', sanitizedLitellmMasterKey)
          .update('agy-broker-relay-v1')
          .digest('hex')
      : '');

  const base: AppConfig = {
    nodeEnv,
    port: parseNumber(env.PORT, 8080),
    host: env.HOST?.trim() || defaultHost,
    databaseUrl,
    pgSslMode,
    pgCaCert,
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
    authMode,
    allowInsecureDevOpenInProd,
    idpProvider,
    oidcEnforce,
    oidcIssuerUrl: env.OIDC_ISSUER_URL?.trim() || '',
    oidcClientId: env.OIDC_CLIENT_ID?.trim() || 'agy-enterprise-control-plane',
    oidcClientSecret,
    oidcJwksUri: env.OIDC_JWKS_URI?.trim() ?? '',
    oidcGcpDomain: env.OIDC_GCP_DOMAIN?.trim() ?? '',
    gcpDirectoryCustomerId: env.GCP_DIRECTORY_CUSTOMER_ID?.trim() ?? '',
    oidcAllowedServiceAccounts,
    oidcServiceAccountRoles,
    allowBootstrapRecovery: parseBool(env.ALLOW_BOOTSTRAP_RECOVERY, false),
    deployedPromptAuditRetentionDays,
    trustIapHeaders,
    iapJwtAudience,
    requireIapJwtAssertion,
    syncPublicHostsFromEnv: parseBool(env.SYNC_PUBLIC_HOSTS_FROM_ENV, hasExplicitPublicHostEnv),
    gatewayPublicHost:
      env.GATEWAY_PUBLIC_HOST?.trim().replace(/\/+$/, '') || 'https://agy-gateway.corp.internal',
    controlPlaneHost:
      env.CONTROL_PLANE_HOST?.trim().replace(/\/+$/, '') || 'https://ai-portal.corp.internal',
    modelArmorTemplateId: env.MODEL_ARMOR_TEMPLATE_ID?.trim() || 'agy-enterprise-sdp-template',
    corpCaCertPath:
      env.CORP_CA_CERT_PATH === undefined
        ? '/etc/antigravity/corp-ca.pem'
        : env.CORP_CA_CERT_PATH.trim(),
    corsAllowedOrigins: parseCsvList(env.CORS_ALLOWED_ORIGINS),
    enableGatewaySimulator: parseBool(
      env.ENABLE_GATEWAY_SIMULATOR,
      nodeEnv !== 'production' && authMode === 'dev_open',
    ),
    mtlsEnabled: parseBool(env.MTLS_ENABLED ?? env.MTLS_TRUST_PROXY_HEADERS, false),
    allowPhase1StaticKeysDefault: parseBool(env.ALLOW_PHASE1_STATIC_KEYS, false),
    estReservationMicroUsd: parseNumber(env.BUDGET_EST_RESERVATION_MICRO_USD, 250_000),
    webDistDir: env.WEB_DIST_DIR?.trim() || path.join(repoRoot, 'apps', 'web', 'dist'),
    luaScriptPath: env.REDIS_LUA_PATH?.trim() || path.join(repoRoot, 'gateway', 'redis_budget.lua'),
    seedIfEmpty,
    seedMode,
    allowDemoSeedInProd,
    bootstrapConfigPath:
      env.BOOTSTRAP_CONFIG_PATH?.trim() ||
      path.join(repoRoot, 'config', 'starter-bootstrap.json'),
    bootstrapConfigJson: env.BOOTSTRAP_CONFIG_JSON?.trim() ?? '',
    bootstrapAdminEmail: env.BOOTSTRAP_ADMIN_EMAIL?.trim().toLowerCase() ?? '',
    bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD?.trim() ?? '',
    bootstrapForcePasswordChange,
    bootstrapSkipWizard: env.BOOTSTRAP_SKIP_WIZARD?.trim().toLowerCase() === 'true',
    sessionSecret,
    mfaEncryptionKey,
    selfServeAllowedDomains: parseCsvList(env.SELF_SERVE_ALLOWED_DOMAINS).map((d) =>
      d.toLowerCase().replace(/^@/, ''),
    ),
    selfServeInviteCode: env.SELF_SERVE_INVITE_CODE?.trim() ?? '',
    bqFinopsTable: env.BQ_FINOPS_TABLE?.trim() ?? '',
    bqToolUsageTable:
      env.BQ_TOOL_USAGE_TABLE?.trim() ||
      (() => {
        const finops = env.BQ_FINOPS_TABLE?.trim() ?? '';
        const parts = finops.split('.');
        return parts.length === 3 ? `${parts[0]}.${parts[1]}.tool_usage_events` : '';
      })(),
    bqSocAuditTable: env.BQ_SOC_AUDIT_TABLE?.trim() ?? '',
    evalRunnerJob: env.EVAL_RUNNER_JOB?.trim() ?? '',
    bqBillingExportTable: env.BQ_BILLING_EXPORT_TABLE?.trim() ?? '',
    bqAgyVertexDirectTable: env.BQ_AGY_VERTEX_DIRECT_TABLE?.trim() ?? '',
    bqAgyVertexAuditTable: env.BQ_AGY_VERTEX_AUDIT_TABLE?.trim() ?? '',
    brokerSigningPrivateKeyPem: normalizeMultilinePem(env.BROKER_SIGNING_PRIVATE_KEY_PEM),
    citizenIdPepper,
    clientDownloadsDir,
    clientReleaseBaseUrl,
    clientLatestVersion,
    clientExtensionPublisherId,
    partnerHmacSecretsJson: env.PARTNER_HMAC_SECRETS_JSON?.trim() ?? '',
    recaptchaProjectId:
      env.RECAPTCHA_PROJECT_ID?.trim() || env.RECAPTCHA_ENTERPRISE_PROJECT_ID?.trim() || '',
    recaptchaSiteKey:
      env.RECAPTCHA_ENTERPRISE_SITE_KEY?.trim() || env.RECAPTCHA_SITE_KEY?.trim() || '',
    modelGardenMaasOnly: parseBool(env.MODEL_GARDEN_MAAS_ONLY, true),
    enableModelGardenManagement: parseBool(env.ENABLE_MODEL_GARDEN_MANAGEMENT, true),
    trustedProxyHops,
    brokerRelaySecret,
    logLevel: env.LOG_LEVEL?.trim() || (nodeEnv === 'test' ? 'silent' : 'info'),
  };

  return {
    ...base,
    ...overrides,
    authMode,
    allowInsecureDevOpenInProd,
    trustIapHeaders,
    iapJwtAudience,
    requireIapJwtAssertion,
    pgSslMode,
    pgCaCert,
    allowDemoSeedInProd,
    oidcClientSecret,
    sessionSecret,
    mfaEncryptionKey,
    citizenIdPepper,
    bootstrapForcePasswordChange,
    clientReleaseBaseUrl,
    clientLatestVersion,
    clientExtensionPublisherId,
    oidcAllowedServiceAccounts,
    oidcServiceAccountRoles,
    trustedProxyHops:
      overrides.trustedProxyHops !== undefined
        ? Math.min(10, Math.max(1, Math.floor(overrides.trustedProxyHops)))
        : trustedProxyHops,
    brokerRelaySecret,
  };
}

export function isPostgresUrl(url: string): boolean {
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}
