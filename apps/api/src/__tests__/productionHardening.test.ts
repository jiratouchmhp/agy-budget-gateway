import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import {
  BootstrapConfigSchema,
  DEFAULT_DOWNGRADE_MAP,
  DEPRECATED_LEGACY_MODEL_IDS,
  GatewaySimulateResultSchema,
  IdpSyncResultSchema,
  ModelLiveTestResponseSchema,
  OpsCapabilitiesSchema,
  computeActivityHeatmapAndStreaks,
  computeCostBreakdown,
  computeDowngradeSavingsMicroUsd,
  computeOhlcCandles,
  computeThroughputRates,
  isSafeHttpsIssuerUrl,
  parseWifOrCloudIdentityPrincipal,
  resolveModelAlias,
  type TraceDetailResponse,
  type User,
} from '@agy/shared';
import { buildDatabaseUrlFromEnv, loadConfig } from '../config.js';
import { runBootstrapResetJob } from '../bootstrapResetJob.js';
import { buildPgPoolConfig, PgControlPlaneRepository } from '../db/pgRepository.js';
import { SEED_USER_IDS } from '../db/seed.js';
import { buildApp } from '../server.js';
import { runIdpSyncJob } from '../idpSyncJob.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { buildRedisOptions } from '../services/budgetEngine.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import {
  LiteLlmClient,
  LiteLlmUpstreamError,
  type FetchImpl,
} from '../services/litellmClient.js';
import { hashPassword, verifyPassword } from '../services/sessionAuth.js';

const TEST_BROKER_SIGNING_KEY_PEM = crypto
  .generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  .privateKey.export({ type: 'pkcs8', format: 'pem' })
  .toString();

const MANAGED_ENV_KEYS = [
  'DATABASE_URL',
  'PGHOST',
  'PGPORT',
  'PGUSER',
  'PGPASSWORD',
  'PGDATABASE',
  'PGSSLMODE',
  'REDIS_URL',
  'REDIS_HOST',
  'REDIS_PORT',
  'REDIS_PASSWORD',
  'REDIS_SSL',
  'REDIS_CA_CERT',
  'REDIS_CA_CERT_PATH',
  'LITELLM_INTERNAL_URL',
  'LITELLM_MASTER_KEY',
  'LITELLM_IAM_AUDIENCE',
  'TRUST_IAP_HEADERS',
  'SYNC_PUBLIC_HOSTS_FROM_ENV',
  'GATEWAY_PUBLIC_HOST',
  'CONTROL_PLANE_HOST',
  'CORP_CA_CERT_PATH',
  'AUTH_MODE',
  'IDP_PROVIDER',
  'OIDC_ISSUER_URL',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_GCP_DOMAIN',
  'GCP_DIRECTORY_CUSTOMER_ID',
  'SEED_MODE',
  'ALLOW_DEMO_SEED_IN_PROD',
  'BOOTSTRAP_CONFIG_PATH',
  'BOOTSTRAP_CONFIG_JSON',
  'BOOTSTRAP_ADMIN_EMAIL',
  'BOOTSTRAP_ADMIN_PASSWORD',
  'SESSION_SECRET',
  'SELF_SERVE_ALLOWED_DOMAINS',
  'SELF_SERVE_INVITE_CODE',
  'BQ_FINOPS_TABLE',
  'BQ_SOC_AUDIT_TABLE',
  'BQ_BILLING_EXPORT_TABLE',
] as const;

const TEST_USER: User = {
  userId: 'user-prod-1',
  idpProvider: 'gcp_cloud_identity',
  idpSubject: 'sub-prod-1',
  email: 'dev@company.example',
  displayName: 'Production Developer',
  orgId: 'org-1',
  buId: 'bu-1',
  teamId: 'team-1',
  role: 'developer',
  status: 'active',
  lastIdpSyncAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Production Hardening', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      envBackup.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of MANAGED_ENV_KEYS) {
      const prev = envBackup.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
    envBackup.clear();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  describe('loadConfig & buildDatabaseUrlFromEnv', () => {
    it('builds properly URL-encoded databaseUrl from PG* env vars including special characters', () => {
      process.env.PGHOST = '10.42.0.10';
      process.env.PGPORT = '5433';
      process.env.PGUSER = 'agy/admin+ops@prod';
      process.env.PGPASSWORD = 'p@ss/w+rd=123==';
      process.env.PGDATABASE = 'agy/control+db';
      process.env.PGSSLMODE = 'require';

      const cfg = loadConfig();

      expect(cfg.databaseUrl).toBe(
        'postgresql://agy%2Fadmin%2Bops%40prod:p%40ss%2Fw%2Brd%3D123%3D%3D@10.42.0.10:5433/agy%2Fcontrol%2Bdb?sslmode=require',
      );
      expect(cfg.pgSslMode).toBe('require');

      const parsed = new URL(cfg.databaseUrl);
      expect(decodeURIComponent(parsed.username)).toBe('agy/admin+ops@prod');
      expect(decodeURIComponent(parsed.password)).toBe('p@ss/w+rd=123==');
      expect(parsed.hostname).toBe('10.42.0.10');
      expect(parsed.port).toBe('5433');
      expect(decodeURIComponent(parsed.pathname.slice(1))).toBe('agy/control+db');
      expect(parsed.searchParams.get('sslmode')).toBe('require');
    });

    it('uses defaults (agy, 5432, agy_control_plane, require) and omits :pass when PGPASSWORD is empty', () => {
      process.env.PGHOST = '10.42.0.11';

      const cfg = loadConfig();

      expect(cfg.databaseUrl).toBe(
        'postgresql://agy@10.42.0.11:5432/agy_control_plane?sslmode=require',
      );
      expect(cfg.pgSslMode).toBe('require');
    });

    it('prefers explicit DATABASE_URL over PGHOST/PGPASSWORD', () => {
      process.env.DATABASE_URL = '  postgresql://explicit:secret@10.99.0.1:5432/custom_db?sslmode=require  ';
      process.env.PGHOST = '10.42.0.10';
      process.env.PGUSER = 'ignored_user';
      process.env.PGPASSWORD = 'ignored_password';

      const cfg = loadConfig();

      expect(cfg.databaseUrl).toBe('postgresql://explicit:secret@10.99.0.1:5432/custom_db?sslmode=require');
      expect(cfg.pgSslMode).toBe('require');
      expect(buildDatabaseUrlFromEnv(process.env)).toBe(cfg.databaseUrl);
    });

    it('sets pgSslMode to empty string when neither PGHOST, PGSSLMODE, nor sslmode=require is present', () => {
      process.env.DATABASE_URL = 'postgresql://local:dev@127.0.0.1:5432/agy_local';
      const cfg = loadConfig();
      expect(cfg.pgSslMode).toBe('');
    });

    it('reads REDIS_CA_CERT with escaped newlines and LITELLM_IAM_AUDIENCE', () => {
      process.env.REDIS_CA_CERT =
        '-----BEGIN CERTIFICATE-----\\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\\n-----END CERTIFICATE-----';
      process.env.LITELLM_IAM_AUDIENCE = '  https://agy-litellm-prod-abc-uc.a.run.app  ';

      const cfg = loadConfig();

      expect(cfg.redisCaCert).toBe(
        '-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END CERTIFICATE-----',
      );
      expect(cfg.litellmIamAudience).toBe('https://agy-litellm-prod-abc-uc.a.run.app');
    });

    it('falls back to reading REDIS_CA_CERT_PATH when REDIS_CA_CERT is unset', () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-redis-ca-'));
      tempDirs.push(dir);
      const caPath = path.join(dir, 'server-ca.pem');
      const pem = '-----BEGIN CERTIFICATE-----\nFILECERTDATA\n-----END CERTIFICATE-----';
      fs.writeFileSync(caPath, `${pem}\n`, 'utf8');
      process.env.REDIS_CA_CERT_PATH = caPath;

      const cfg = loadConfig();
      expect(cfg.redisCaCert).toBe(pem);
    });

    it('preserves empty CORP_CA_CERT_PATH, parses TRUST_IAP_HEADERS, and derives SYNC_PUBLIC_HOSTS_FROM_ENV defaults', () => {
      const defaults = loadConfig();
      expect(defaults.corpCaCertPath).toBe('/etc/antigravity/corp-ca.pem');
      expect(defaults.trustIapHeaders).toBe(false);
      expect(defaults.syncPublicHostsFromEnv).toBe(false);

      process.env.CORP_CA_CERT_PATH = '';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.GATEWAY_PUBLIC_HOST = 'https://agy-litellm-gateway-prod-123456789012.asia-southeast1.run.app';

      const cloudRunCfg = loadConfig();
      expect(cloudRunCfg.corpCaCertPath).toBe('');
      expect(cloudRunCfg.trustIapHeaders).toBe(true);
      expect(cloudRunCfg.syncPublicHostsFromEnv).toBe(true);

      process.env.SYNC_PUBLIC_HOSTS_FROM_ENV = 'false';
      expect(loadConfig().syncPublicHostsFromEnv).toBe(false);
    });

    it('blocks SEED_MODE=demo in production PostgreSQL deployments unless ALLOW_DEMO_SEED_IN_PROD=true', () => {
      const expectedError =
        'SEED_MODE=demo is blocked in production PostgreSQL deployments so customer Day-0 environments never boot with synthetic demo data. Use SEED_MODE=bootstrap (default), or set ALLOW_DEMO_SEED_IN_PROD=true only for isolated evaluation stacks.';

      // (a) Throws on production + PG (postgresql:// and postgres:// and PGHOST) + SEED_MODE=demo
      process.env.DATABASE_URL = 'postgresql://agy:secret@10.42.0.10:5432/agy_control_plane?sslmode=require';
      process.env.SEED_MODE = 'demo';
      expect(() => loadConfig({ nodeEnv: 'production' })).toThrow(expectedError);

      process.env.DATABASE_URL = 'postgres://agy:secret@10.42.0.10:5432/agy_control_plane';
      expect(() => loadConfig({ nodeEnv: 'production' })).toThrow(expectedError);

      delete process.env.DATABASE_URL;
      process.env.PGHOST = '10.42.0.10';
      expect(() => loadConfig({ nodeEnv: 'production', seedMode: 'demo' })).toThrow(expectedError);

      // (b) Succeeds on production + PG + SEED_MODE=bootstrap (and when SEED_MODE is unset -> defaults to bootstrap)
      process.env.SEED_MODE = 'bootstrap';
      const bootstrapCfg = loadConfig({ nodeEnv: 'production' });
      expect(bootstrapCfg.seedMode).toBe('bootstrap');
      expect(bootstrapCfg.allowDemoSeedInProd).toBe(false);

      delete process.env.SEED_MODE;
      const defaultProdCfg = loadConfig({ nodeEnv: 'production' });
      expect(defaultProdCfg.seedMode).toBe('bootstrap');

      // (c) Succeeds with ALLOW_DEMO_SEED_IN_PROD=true (env var) or overrides.allowDemoSeedInProd=true
      process.env.SEED_MODE = 'demo';
      process.env.ALLOW_DEMO_SEED_IN_PROD = 'true';
      const envOptInCfg = loadConfig({ nodeEnv: 'production' });
      expect(envOptInCfg.seedMode).toBe('demo');
      expect(envOptInCfg.allowDemoSeedInProd).toBe(true);

      delete process.env.ALLOW_DEMO_SEED_IN_PROD;
      const overrideOptInCfg = loadConfig({
        nodeEnv: 'production',
        databaseUrl: 'postgresql://agy:secret@10.42.0.10:5432/agy_eval',
        seedMode: 'demo',
        allowDemoSeedInProd: true,
      });
      expect(overrideOptInCfg.seedMode).toBe('demo');
      expect(overrideOptInCfg.allowDemoSeedInProd).toBe(true);

      // Non-production (test/dev) and SQLite remain allowed with SEED_MODE=demo
      expect(
        loadConfig({
          nodeEnv: 'test',
          databaseUrl: 'postgresql://agy:secret@10.42.0.10:5432/agy_test',
          seedMode: 'demo',
        }).seedMode,
      ).toBe('demo');
      expect(
        loadConfig({
          nodeEnv: 'production',
          databaseUrl: '',
          seedMode: 'demo',
        }).seedMode,
      ).toBe('demo');
    });
  });

  describe('Cloud SQL SSL & Memorystore Redis TLS helpers', () => {
    it('configures pg Pool with ssl.rejectUnauthorized=false and strips conflicting sslmode=require', async () => {
      const poolConfig = buildPgPoolConfig(
        'postgresql://agy:p%40ss%2Fw%2Brd%3D1@10.42.0.10:5432/agy_control_plane?sslmode=require',
      );

      expect(poolConfig.ssl).toEqual({ rejectUnauthorized: false });
      expect(poolConfig.statement_timeout).toBe(15_000);
      expect(poolConfig.query_timeout).toBe(20_000);
      expect(poolConfig.connectionString).toBe(
        'postgresql://agy:p%40ss%2Fw%2Brd%3D1@10.42.0.10:5432/agy_control_plane',
      );

      // Instantiate repository without connecting to verify constructor succeeds cleanly
      const repo = new PgControlPlaneRepository(
        'postgresql://agy:secret@10.42.0.10:5432/agy_control_plane?sslmode=require',
      );
      await repo.close();
    });

    it('honors PGSSLMODE=require when databaseUrl omits sslmode query param', () => {
      process.env.PGSSLMODE = 'require';
      const poolConfig = buildPgPoolConfig('postgresql://agy:secret@10.42.0.10:5432/agy_control_plane');
      expect(poolConfig.ssl).toEqual({ rejectUnauthorized: false });
    });

    it('configures Memorystore Redis TLS with CA cert and commandTimeout when redisCaCert is set', () => {
      const ca = '-----BEGIN CERTIFICATE-----\nMEMSTORE\n-----END CERTIFICATE-----';
      const withCa = buildRedisOptions({ redisCaCert: ca, redisSsl: true });
      expect(withCa.tls).toEqual({ ca: [ca], rejectUnauthorized: true });
      expect(withCa.commandTimeout).toBe(3_000);

      const sslOnly = buildRedisOptions({ redisCaCert: '', redisSsl: true });
      expect(sslOnly.tls).toEqual({});

      const plain = buildRedisOptions({ redisCaCert: '', redisSsl: false });
      expect(plain.tls).toBeUndefined();
      expect(plain.commandTimeout).toBe(3_000);
    });
  });

  describe('LiteLlmClient Cloud Run IAM OIDC dual-header auth & token caching', () => {
    it('sends BOTH Authorization and X-Serverless-Authorization on generateKey & deleteKey and caches token across calls', async () => {
      const audience = 'https://agy-litellm-prod-xyz-uc.a.run.app';
      const masterKey = 'sk-master-secret-key';
      let currentTimeMs = 1_700_000_000_000;
      let metadataCalls = 0;

      const recordedCalls: Array<{ url: string; headers: Record<string, string> }> = [];

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        recordedCalls.push({ url, headers: { ...headers } });

        if (url.startsWith('http://metadata.google.internal/')) {
          metadataCalls += 1;
          expect(url).toBe(
            `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}&format=full`,
          );
          expect(headers['Metadata-Flavor']).toBe('Google');
          return new Response(`oidc-id-token-${metadataCalls}`, { status: 200 });
        }

        if (url.endsWith('/key/generate')) {
          return new Response(
            JSON.stringify({
              key: 'sk-litellm-generated-1234567890abcdef',
              token: 'hash-litellm-1',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.endsWith('/key/delete')) {
          return new Response(JSON.stringify({ deleted_keys: ['hash-litellm-1'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as FetchImpl;

      const config = loadConfig({
        litellmInternalUrl: 'https://agy-litellm-prod-xyz-uc.a.run.app',
        litellmMasterKey: masterKey,
        litellmIamAudience: audience,
      });

      const client = new LiteLlmClient(config, {
        fetchImpl: mockFetch,
        now: () => currentTimeMs,
      });

      // 1st call: generateKey -> fetches metadata token #1
      const generated = await client.generateKey({
        user: TEST_USER,
        alias: 'dev-key-1',
        authPhase: 'phase2_broker',
        durationSeconds: 86_400,
      });
      expect(generated.source).toBe('litellm');
      expect(generated.keyHash).toBe('hash-litellm-1');
      expect(metadataCalls).toBe(1);

      // 2nd call: deleteKey within 45m -> reuses cached token #1
      currentTimeMs += 20 * 60 * 1000; // +20 minutes
      await client.deleteKey('hash-litellm-1');
      expect(metadataCalls).toBe(1);

      // 3rd call: generateKey after 45m TTL expires -> refreshes token #2
      currentTimeMs += 26 * 60 * 1000; // total +46 minutes (> 45m)
      await client.generateKey({
        user: TEST_USER,
        alias: 'dev-key-2',
        authPhase: 'phase2_broker',
        durationSeconds: 3600,
      });
      expect(metadataCalls).toBe(2);

      const litellmCalls = recordedCalls.filter((c) => !c.url.startsWith('http://metadata.google.internal/'));
      expect(litellmCalls).toHaveLength(3);

      // Call 1: /key/generate with token #1
      expect(litellmCalls[0].url).toBe('https://agy-litellm-prod-xyz-uc.a.run.app/key/generate');
      expect(litellmCalls[0].headers.Authorization).toBe(`Bearer ${masterKey}`);
      expect(litellmCalls[0].headers['X-Serverless-Authorization']).toBe('Bearer oidc-id-token-1');

      // Call 2: /key/delete with cached token #1
      expect(litellmCalls[1].url).toBe('https://agy-litellm-prod-xyz-uc.a.run.app/key/delete');
      expect(litellmCalls[1].headers.Authorization).toBe(`Bearer ${masterKey}`);
      expect(litellmCalls[1].headers['X-Serverless-Authorization']).toBe('Bearer oidc-id-token-1');

      // Call 3: /key/generate after TTL with refreshed token #2
      expect(litellmCalls[2].url).toBe('https://agy-litellm-prod-xyz-uc.a.run.app/key/generate');
      expect(litellmCalls[2].headers.Authorization).toBe(`Bearer ${masterKey}`);
      expect(litellmCalls[2].headers['X-Serverless-Authorization']).toBe('Bearer oidc-id-token-2');
    });

    it('omits X-Serverless-Authorization and skips metadata fetch when litellmIamAudience is empty', async () => {
      const masterKey = 'sk-master-local-key';
      const recordedCalls: Array<{ url: string; headers: Record<string, string> }> = [];

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        recordedCalls.push({ url, headers: { ...headers } });

        if (url.endsWith('/key/generate')) {
          return new Response(
            JSON.stringify({
              key: 'sk-litellm-no-iam-1234567890abcdef',
              token: 'hash-no-iam',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/key/delete')) {
          return new Response(JSON.stringify({ deleted_keys: ['hash-no-iam'] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as FetchImpl;

      const config = loadConfig({
        litellmInternalUrl: 'http://litellm:4000',
        litellmMasterKey: masterKey,
        litellmIamAudience: '',
      });

      const client = new LiteLlmClient(config, { fetchImpl: mockFetch });

      expect(await client.getServerlessAuthHeader()).toBeUndefined();

      await client.generateKey({
        user: TEST_USER,
        alias: 'local-key',
        authPhase: 'phase1_portal',
        durationSeconds: 3600,
      });
      await client.deleteKey('hash-no-iam');

      expect(recordedCalls).toHaveLength(2);
      expect(recordedCalls.every((c) => !c.url.includes('metadata.google.internal'))).toBe(true);
      for (const call of recordedCalls) {
        expect(call.headers.Authorization).toBe(`Bearer ${masterKey}`);
        expect(call.headers['X-Serverless-Authorization']).toBeUndefined();
      }
    });

    it('omits top-level team_id, retries once on 401/403 with refreshed OIDC token, maps 502/504, and enforces deleteKey status', async () => {
      const audience = 'https://agy-litellm-prod-xyz-uc.a.run.app';
      let metadataCalls = 0;
      let generateAttempts = 0;
      const capturedGenerateBodies: Array<Record<string, unknown>> = [];

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (url.startsWith('http://metadata.google.internal/')) {
          metadataCalls += 1;
          return new Response(`fresh-token-${metadataCalls}`, { status: 200 });
        }

        if (url.endsWith('/key/generate')) {
          generateAttempts += 1;
          capturedGenerateBodies.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          );
          if (generateAttempts === 1) {
            return new Response('Unauthorized', { status: 401 });
          }
          return new Response(
            JSON.stringify({ key: 'sk-litellm-retried-key-123456', token: 'hash-retried' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.endsWith('/key/delete')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] };
          if (parsed.keys?.[0] === 'hash-404') {
            return new Response('Not Found', { status: 404 });
          }
          return new Response('Upstream DB Error', { status: 500 });
        }

        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as FetchImpl;

      const config = loadConfig({
        litellmInternalUrl: 'https://agy-litellm-prod-xyz-uc.a.run.app',
        litellmMasterKey: 'sk-master',
        litellmIamAudience: audience,
      });
      const client = new LiteLlmClient(config, { fetchImpl: mockFetch });

      const gen = await client.generateKey({
        user: TEST_USER,
        alias: 'retry-alias',
        authPhase: 'phase1_portal',
        durationSeconds: 86_400,
      });
      expect(gen.keyHash).toBe('hash-retried');
      expect(metadataCalls).toBe(2);
      expect(generateAttempts).toBe(2);
      const lastBody = capturedGenerateBodies.at(-1);
      expect(lastBody).toBeDefined();
      expect(lastBody?.team_id).toBeUndefined();
      expect((lastBody?.metadata as Record<string, unknown> | undefined)?.team_id).toBe(
        TEST_USER.teamId,
      );

      // 404 on /key/delete is idempotent success
      await expect(client.deleteKey('hash-404')).resolves.toBeUndefined();

      // 500 on /key/delete throws LiteLlmUpstreamError(502) instead of silently succeeding
      await expect(client.deleteKey('hash-500')).rejects.toMatchObject({
        name: 'LiteLlmUpstreamError',
        statusCode: 502,
      });

      // Timeout maps to LiteLlmUpstreamError(504)
      const timeoutFetch = vi.fn(async () => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as unknown as FetchImpl;
      const timeoutClient = new LiteLlmClient(
        loadConfig({ litellmInternalUrl: 'http://litellm:4000', litellmMasterKey: 'sk-master' }),
        { fetchImpl: timeoutFetch },
      );
      await expect(
        timeoutClient.generateKey({
          user: TEST_USER,
          alias: 'timeout-alias',
          authPhase: 'phase1_portal',
          durationSeconds: 3600,
        }),
      ).rejects.toBeInstanceOf(LiteLlmUpstreamError);
      await expect(
        timeoutClient.generateKey({
          user: TEST_USER,
          alias: 'timeout-alias',
          authPhase: 'phase1_portal',
          durationSeconds: 3600,
        }),
      ).rejects.toMatchObject({
        statusCode: 504,
        code: 'LITELLM_TIMEOUT',
      });
    });
  });

  describe('Production security, SSRF, pricing parity & GCP Cloud Identity seeding', () => {
    it('validates HTTPS non-private/non-metadata issuer URLs cleanly', () => {
      expect(
        isSafeHttpsIssuerUrl(
          'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
        ),
      ).toBe(true);
      expect(isSafeHttpsIssuerUrl('https://accounts.google.com')).toBe(true);
      expect(isSafeHttpsIssuerUrl('http://login.microsoftonline.com/tenant/v2.0')).toBe(false);
      expect(isSafeHttpsIssuerUrl('http://metadata.google.internal/computeMetadata/v1')).toBe(false);
      expect(isSafeHttpsIssuerUrl('https://metadata.google.internal/computeMetadata/v1')).toBe(false);
      expect(isSafeHttpsIssuerUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
      expect(isSafeHttpsIssuerUrl('https://127.0.0.1:8080')).toBe(false);
      expect(isSafeHttpsIssuerUrl('https://10.42.0.5')).toBe(false);
      expect(isSafeHttpsIssuerUrl('https://localhost/oidc')).toBe(false);
    });

    it('prices Gemini 4 and latest 3P models accurately and resolves -xhigh and legacy aliases', () => {
      expect(DEFAULT_DOWNGRADE_MAP['gemini-4-neon']).toBe('gemini-4-hydrogen');
      expect(DEFAULT_DOWNGRADE_MAP['gemini-4-carbon']).toBe('gemini-4-hydrogen');
      expect(DEFAULT_DOWNGRADE_MAP['claude-fable-5-2']).toBe('gemini-4-hydrogen');
      expect(resolveModelAlias('vertex_ai/gemini-4-hydrogen-xhigh')).toBe('gemini-4-hydrogen');
      expect(resolveModelAlias('vertex_ai/gemini-helium-xhigh')).toBe('gemini-helium');
      expect(resolveModelAlias('gemini-4-helium')).toBe('gemini-helium');
      expect(resolveModelAlias('gemini-4-helium-high')).toBe('gemini-helium');
      expect(resolveModelAlias('models/gemini-4-carbon-xhigh')).toBe('gemini-4-carbon');
      expect(resolveModelAlias('vertex_ai/gemini-2.5-flash-high')).toBe('gemini-4-hydrogen');
      expect(resolveModelAlias('models/gemini-2.5-pro-low')).toBe('gemini-4-neon');
      expect(resolveModelAlias('gemini-3.1-flash-lite-preview')).toBe('gemini-4-hydrogen');
      expect(resolveModelAlias('gpt-6-2-astra')).toBe('gpt-6.3-astra');
      expect(resolveModelAlias('grok-4-7')).toBe('grok-4.7');
      expect(resolveModelAlias('fable-5-2')).toBe('claude-fable-5-2');

      const hydrogenCost = computeCostBreakdown({
        modelId: 'gemini-4-hydrogen',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cachedTokens: 0,
      });
      expect(hydrogenCost.costUsd).toBeCloseTo(9.0, 4);

      const heliumCost = computeCostBreakdown({
        modelId: 'gemini-helium',
        inputTokens: 1_000_000,
        outputTokens: 1_000_000,
        cachedTokens: 0,
      });
      expect(heliumCost.costUsd).toBeCloseTo(9.0, 4);

      const haikuLongCost = computeCostBreakdown({
        modelId: 'claude-haiku-5-5',
        inputTokens: 150_000,
        outputTokens: 10_000,
        cachedTokens: 0,
      });
      expect(haikuLongCost.longContextApplied).toBe(true);
      expect(haikuLongCost.multiplier).toBe(5.0);
      expect(haikuLongCost.costMicroUsd).toBe(100_000);

      const astraLongCost = computeCostBreakdown({
        modelId: 'gpt-6.3-astra',
        inputTokens: 300_000,
        outputTokens: 10_000,
        cachedTokens: 50_000,
      });
      expect(astraLongCost.longContextApplied).toBe(true);
      expect(astraLongCost.multiplier).toBe(2.0);
      expect(astraLongCost.costMicroUsd).toBe(4_840_000);
    });

    it('enforces CORS allowlist, disables simulator header in production, and seeds gcpClientId from oidcClientId', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prod-hardening-'));
      tempDirs.push(dir);

      const { app } = await buildApp({
        nodeEnv: 'production',
        authMode: 'dev_open',
        allowInsecureDevOpenInProd: true,
        trustIapHeaders: true,
        requireIapJwtAssertion: false,
        sessionSecret: 'prod-hardening-cors-test-session-secret-012345',
        brokerSigningPrivateKeyPem: TEST_BROKER_SIGNING_KEY_PEM,
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'prod.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        idpProvider: 'gcp_cloud_identity',
        oidcClientId: '1234567890-real-prod.apps.googleusercontent.com',
        controlPlaneHost: 'https://ai-portal.corp.internal',
        gatewayPublicHost: 'https://agy-gateway.corp.internal',
        enableGatewaySimulator: false,
        webDistDir: path.join(dir, 'no-web'),
      });

      try {
        // 1. Seeded gcpClientId matches configured oidcClientId when IDP_PROVIDER=gcp_cloud_identity
        const idpRes = await app.inject({ method: 'GET', url: '/api/v1/identity/config' });
        expect(idpRes.statusCode).toBe(200);
        expect(idpRes.json().activeProvider).toBe('gcp_cloud_identity');
        expect(idpRes.json().gcpClientId).toBe(
          '1234567890-real-prod.apps.googleusercontent.com',
        );

        // 2. CORS rejects arbitrary external origins while allowing configured controlPlaneHost
        const evilCors = await app.inject({
          method: 'GET',
          url: '/healthz',
          headers: { origin: 'https://evil.example.com' },
        });
        expect(evilCors.headers['access-control-allow-origin']).toBeUndefined();

        const corpCors = await app.inject({
          method: 'GET',
          url: '/healthz',
          headers: { origin: 'https://ai-portal.corp.internal' },
        });
        expect(corpCors.headers['access-control-allow-origin']).toBe(
          'https://ai-portal.corp.internal',
        );

        // Same-origin requests (e.g. legacy *.a.run.app URL) are also allowed when origin matches request proto+host
        const sameOriginCors = await app.inject({
          method: 'GET',
          url: '/healthz',
          headers: {
            origin: 'https://agy-control-plane-prod-abc123.a.run.app',
            host: 'agy-control-plane-prod-abc123.a.run.app',
            'x-forwarded-proto': 'https',
          },
        });
        expect(sameOriginCors.headers['access-control-allow-origin']).toBe(
          'https://agy-control-plane-prod-abc123.a.run.app',
        );

        // 3. Unauthenticated X-AGY-Simulate-User-Id impersonation is blocked in production
        const simBlocked = await app.inject({
          method: 'POST',
          url: '/gateway/v1beta/models/gemini-4-hydrogen:generateContent',
          headers: { 'x-agy-simulate-user-id': SEED_USER_IDS.elena },
          payload: { prompt: 'Should fail when simulator disabled' },
        });
        expect(simBlocked.statusCode).toBe(404);
        expect(simBlocked.json().code).toBe('NOT_FOUND');
      } finally {
        await app.close();
      }
    });
  });

  describe('Multi-device Cloud Run IAP, MDM CA omission & dynamic host sync', () => {
    it('omits caCertPath from /api/v1/ops/mdm-config/phase1 when CORP_CA_CERT_PATH="" and includes gemini-4-hydrogen', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mdm-noca-'));
      tempDirs.push(dir);
      process.env.CORP_CA_CERT_PATH = '';

      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'mdm.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        gatewayPublicHost: 'https://agy-litellm-gateway-prod-123456789012.asia-southeast1.run.app',
        controlPlaneHost: 'https://agy-control-plane-prod-123456789012.asia-southeast1.run.app',
        webDistDir: path.join(dir, 'no-web'),
      });

      try {
        const res = await app.inject({ method: 'GET', url: '/api/v1/ops/mdm-config/phase1' });
        expect(res.statusCode).toBe(200);
        const body = res.json() as Record<string, unknown>;
        expect('caCertPath' in body).toBe(false);
        expect((body.gateway as { url: string }).url).toBe(
          'https://agy-litellm-gateway-prod-123456789012.asia-southeast1.run.app',
        );
        const models = body.models as {
          defaultModelId: string;
          list: Array<{ modelId: string }>;
          tiers: { flashLite: string[]; flash: string[]; pro: string[] };
        };
        expect(models.defaultModelId).toBe('gemini-4-hydrogen');
        expect(models.list.map((m) => m.modelId)).toEqual(
          expect.arrayContaining([
            'gemini-4-hydrogen',
            'gemini-helium',
            'gemini-4-neon',
            'gemini-4-carbon',
            'gemini-4-argon',
          ]),
        );
        expect(models.tiers.flashLite).toContain('gemini-4-hydrogen');
        expect(models.tiers.flash).toEqual(
          expect.arrayContaining(['gemini-4-hydrogen', 'gemini-helium']),
        );
        expect(models.tiers.pro).toEqual(
          expect.arrayContaining(['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon']),
        );
      } finally {
        await app.close();
      }
    });

    it('syncs existing ops_settings host URLs on startup when SYNC_PUBLIC_HOSTS_FROM_ENV=true', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-host-sync-'));
      tempDirs.push(dir);
      const dbFile = path.join(dir, 'existing.db');

      // Initial boot seeds legacy internal *.corp.internal hosts into DB
      const first = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        gatewayPublicHost: 'https://agy-gateway.corp.internal',
        controlPlaneHost: 'https://ai-portal.corp.internal',
        syncPublicHostsFromEnv: false,
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const opsBefore = (await first.app.inject({ method: 'GET', url: '/api/v1/ops/settings' })).json();
        expect(opsBefore.gatewayPublicHost).toBe('https://agy-gateway.corp.internal');
        expect(opsBefore.controlPlaneHost).toBe('https://ai-portal.corp.internal');
      } finally {
        await first.app.close();
      }

      // Second boot on existing DB with SYNC_PUBLIC_HOSTS_FROM_ENV=true syncs new Cloud Run URLs
      const newGwUrl = 'https://agy-litellm-gateway-prod-123456789012.asia-southeast1.run.app';
      const newCpUrl = 'https://agy-control-plane-prod-123456789012.asia-southeast1.run.app';
      const second = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        gatewayPublicHost: newGwUrl,
        controlPlaneHost: newCpUrl,
        syncPublicHostsFromEnv: true,
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const opsAfter = (await second.app.inject({ method: 'GET', url: '/api/v1/ops/settings' })).json();
        expect(opsAfter.gatewayPublicHost).toBe(newGwUrl);
        expect(opsAfter.controlPlaneHost).toBe(newCpUrl);

        const mdmRes = await second.app.inject({ method: 'GET', url: '/api/v1/ops/mdm-config/phase1' });
        expect(mdmRes.json().gateway.url).toBe(newGwUrl);
      } finally {
        await second.app.close();
      }
    });

    it('binds /api/v1/portal/whoami and /api/v1/portal/self-enroll to Google IAP email, prevents spoofing, and stays idempotent', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iap-portal-'));
      tempDirs.push(dir);

      const { app, services } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'iap.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        trustIapHeaders: true,
        webDistDir: path.join(dir, 'no-web'),
      });
      const defaultTeam = (await services.repo.listTeams()).find((t) => t.active)!;
      await services.repo.upsertIdpConfig({ defaultTeamId: defaultTeam.teamId });

      try {
        const iapHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:New.Tester@acme-fin.internal',
          'x-goog-authenticated-user-id': 'accounts.google.com:109876543210',
        };

        // 1. Before enrollment: whoami detects IAP identity with user=null
        const whoBeforeRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: iapHeaders,
        });
        expect(whoBeforeRes.statusCode).toBe(200);
        const whoBefore = whoBeforeRes.json();
        expect(whoBefore.authenticated).toBe(true);
        expect(whoBefore.authSource).toBe('iap');
        expect(whoBefore.email).toBe('new.tester@acme-fin.internal');
        expect(whoBefore.user).toBeNull();
        expect(whoBefore.defaultTeamId).toBe(defaultTeam.teamId);

        // 2. Self-enroll ignores spoofed email in body and binds strictly to IAP email
        const enrollRes = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/self-enroll',
          headers: iapHeaders,
          payload: {
            email: 'spoofed.victim@acme-fin.internal',
            displayName: 'New IAP Tester',
          },
        });
        expect(enrollRes.statusCode).toBe(201);
        const enrolled = enrollRes.json();
        expect(enrolled.created).toBe(true);
        expect(enrolled.user.email).toBe('new.tester@acme-fin.internal');
        expect(enrolled.user.displayName).toBe('New IAP Tester');
        expect(enrolled.user.role).toBe('developer');
        expect(enrolled.user.status).toBe('active');
        expect(enrolled.user.teamId).toBe(whoBefore.defaultTeamId);
        expect(enrolled.policy.monthlyUsdLimit).toBe(100);
        expect(enrolled.policy.dailyUsdLimit).toBe(25);

        // 3. Second self-enroll is idempotent (200 OK, created=false, same user)
        const repeatRes = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/self-enroll',
          headers: iapHeaders,
          payload: {
            email: 'another.spoof@evil.example',
          },
        });
        expect(repeatRes.statusCode).toBe(200);
        const repeated = repeatRes.json();
        expect(repeated.created).toBe(false);
        expect(repeated.user.userId).toBe(enrolled.user.userId);
        expect(repeated.user.email).toBe('new.tester@acme-fin.internal');

        // 4. After enrollment: whoami returns registered user record
        const whoAfterRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: iapHeaders,
        });
        expect(whoAfterRes.statusCode).toBe(200);
        const whoAfter = whoAfterRes.json();
        expect(whoAfter.authenticated).toBe(true);
        expect(whoAfter.authSource).toBe('iap');
        expect(whoAfter.user.userId).toBe(enrolled.user.userId);
      } finally {
        await app.close();
      }
    });

    it('does not trust IAP headers when TRUST_IAP_HEADERS=false and never bypasses OIDC_ENFORCE=true', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iap-guard-'));
      tempDirs.push(dir);

      const noTrust = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'notrust.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        trustIapHeaders: false,
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const res = await noTrust.app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:spoof@google.com' },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().authenticated).toBe(false);
        expect(res.json().authSource).toBe('none');
      } finally {
        await noTrust.app.close();
      }

      const oidcStrict = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'oidc.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        trustIapHeaders: false,
        oidcEnforce: true,
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        // SEC-02: /api/v1/portal/whoami stays reachable for SPA boot; protected routes require OIDC/session/trusted IAP
        const whoRes = await oidcStrict.app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@google.com' },
        });
        expect(whoRes.statusCode).toBe(200);
        expect(whoRes.json().authenticated).toBe(false);

        const blocked = await oidcStrict.app.inject({
          method: 'GET',
          url: '/api/v1/overview',
          headers: { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@google.com' },
        });
        expect(blocked.statusCode).toBe(401);
        expect(blocked.json().code).toBe('MISSING_OIDC_TOKEN');
      } finally {
        await oidcStrict.app.close();
      }
    });

    it('exposes /api/v1/health and /health alongside /healthz (GFE-safe on *.run.app) and runs standalone IdP sync job', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-health-job-'));
      tempDirs.push(dir);
      const dbFile = path.join(dir, 'health.db');

      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        webDistDir: path.join(dir, 'no-web'),
      });

      try {
        for (const healthPath of ['/healthz', '/health', '/api/v1/health']) {
          const res = await app.inject({ method: 'GET', url: healthPath });
          expect(res.statusCode).toBe(200);
          const body = res.json();
          expect(body.status).toBe('ok');
          expect(body.dbDriver).toBe('sqlite');
          expect(body.dbConnected).toBe(true);
          expect(body.redisMode).toBe('local');
          expect(body.litellmMode).toBe('local');
        }
      } finally {
        await app.close();
      }

      const syncResult = await runIdpSyncJob({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
      });
      expect(syncResult.usersChecked).toBeGreaterThan(0);
      // ACC-05: no-op sync refreshes timestamps without inflating usersUpdated counter
      expect(syncResult.usersUpdated).toBe(0);
      expect(typeof syncResult.syncedAt).toBe('string');
    });
  });

  describe('Zero-Mock Bootstrap, Live BigQuery Telemetry, Self-Serve Auth & 4-Step Onboarding', () => {
    function extractSessionCookie(setCookieHeader: string | string[] | undefined): string {
      const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
      if (!first) return '';
      return first.split(';')[0] ?? '';
    }

    it('bootstraps clean starter hierarchy with zero fake Acme data and resets legacy demo data cleanly', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bootstrap-'));
      tempDirs.push(dir);
      const dbFile = path.join(dir, 'bootstrap.db');

      // 1. Seed a legacy demo DB first to verify bootstrapResetJob purges it cleanly
      const demo = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'demo',
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const demoTree = (await demo.app.inject({ method: 'GET', url: '/api/v1/hierarchy' })).json();
        expect(demoTree.organizations[0].orgId).toBe('org-acme');
        expect(demoTree.totals.totalUsers).toBe(12);
      } finally {
        await demo.app.close();
      }

      // 2. Run standalone bootstrapResetJob against the demo DB
      const resetRes = await runBootstrapResetJob({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'self_serve',
        bootstrapAdminEmail: 'platform.admin@enterprise.io',
        bootstrapAdminPassword: 'SuperSecureAdminPassword2026!',
        sessionSecret: 'unit-test-session-secret-32-chars-ok',
      });
      expect(resetRes.seededHierarchy).toBe(true);
      expect(resetRes.adminEmailsEnsured).toEqual(['platform.admin@enterprise.io']);
      expect(resetRes.onboardingCompleted).toBe(false);

      // 3. Boot app in bootstrap mode on the reset DB — verify zero fake data & idempotency
      const prod = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
        bootstrapAdminEmail: 'platform.admin@enterprise.io',
        gatewayPublicHost: 'https://gw.enterprise.io',
        controlPlaneHost: 'https://cp.enterprise.io',
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const tree = (await prod.app.inject({ method: 'GET', url: '/api/v1/hierarchy' })).json();
        expect(tree.organizations).toHaveLength(1);
        expect(tree.organizations[0].orgId).toBe('org-enterprise');
        expect(tree.organizations[0].name).toBe('Enterprise AI Platform');
        expect(tree.organizations[0].buCount).toBe(2);
        expect(tree.organizations[0].teamCount).toBe(3);
        expect(tree.organizations[0].userCount).toBe(1);
        expect(tree.organizations[0].monthlySpendUsd).toBe(0);
        expect(JSON.stringify(tree)).not.toContain('acme-fin.internal');
        expect(JSON.stringify(tree)).not.toContain('passwordHash');
        expect(JSON.stringify(tree)).not.toContain('password_hash');

        const models = (await prod.app.inject({ method: 'GET', url: '/api/v1/models' })).json().models;
        const enabledModels = models.filter((m: { enabled: boolean }) => m.enabled);
        const disabledModels = models.filter((m: { enabled: boolean }) => !m.enabled);
        expect(models).toHaveLength(5);
        expect(enabledModels).toHaveLength(5);
        expect(enabledModels.every((m: { provider: string }) => m.provider === 'google')).toBe(true);
        expect(disabledModels).toHaveLength(0);

        const overview = (await prod.app.inject({ method: 'GET', url: '/api/v1/overview' })).json();
        expect(overview.kpis.monthlySpendUsd).toBe(0);
        expect(overview.kpis.totalRequestsMonth).toBe(0);
        expect(overview.kpis.pendingTopupsCount).toBe(0);
        expect(overview.kpis.reconciliationStatus).toBe('NOT_CONFIGURED');
        expect(overview.recentAlerts).toHaveLength(0);
        expect(overview.reconciliationRows.every((r: { gcpBilledNetUsd: number | null }) => r.gcpBilledNetUsd === null)).toBe(true);

        const idpCfg = (await prod.app.inject({ method: 'GET', url: '/api/v1/identity/config' })).json();
        expect(idpCfg.gcpDomain).not.toContain('acme-fin.internal');
        expect(idpCfg.entraTenantId).toBe('');

        const ops = (await prod.app.inject({ method: 'GET', url: '/api/v1/ops/settings' })).json();
        expect(JSON.stringify(ops)).not.toContain('acme-enterprise.internal');
      } finally {
        await prod.app.close();
      }
    });

    it('reads live FinOps, SOC, Hierarchy & Cloud Billing reconciliation from BigQuery Telemetry Service without hardcoded drift', async () => {
      // Pin Date to mid-month so yesterdayStr and todayStr stay in the same billing month on the 1st of a month.
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-15T12:00:00Z') });
      try {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bq-telemetry-'));
      tempDirs.push(dir);
      const todayStr = new Date().toISOString().slice(0, 10);
      const yesterdayStr = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
      let metadataCalls = 0;
      const executedSqls: string[] = [];

      const mockBqFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('http://metadata.google.internal/')) {
          metadataCalls += 1;
          return new Response(JSON.stringify({ access_token: `bq-tok-${metadataCalls}` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if ((!init?.method || init.method.toUpperCase() === 'GET') && url.includes('/tables/')) {
          return new Response(
            JSON.stringify({ tableReference: {}, numRows: '1', type: 'TABLE' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { query: string; queryParameters?: unknown[] };
        executedSqls.push(body.query);

        if (body.query.includes('SELECT 1 AS ok FROM')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: { fields: [{ name: 'ok', type: 'INT64' }] },
              rows: [{ f: [{ v: '1' }] }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('gcp_billed_net_usd')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'gcp_billed_net_usd', type: 'NUMERIC' },
                ],
              },
              rows: [{ f: [{ v: yesterdayStr }, { v: '12.55' }] }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('EXTRACT(HOUR FROM event_ts')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'hour_utc', type: 'INT64' },
                  { name: 'req_count', type: 'INT64' },
                  { name: 'total_usd', type: 'NUMERIC' },
                  { name: 'total_tokens', type: 'INT64' },
                ],
              },
              rows: [
                { f: [{ v: '10' }, { v: '42' }, { v: '12.50' }, { v: '1500000' }] },
                { f: [{ v: '21' }, { v: '5' }, { v: '3.25' }, { v: '310000' }] },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'org_id', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'user_id', type: 'STRING' },
                  { name: 'user_email', type: 'STRING' },
                  { name: 'client_surface', type: 'STRING' },
                  { name: 'requested_model', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'budget_action', type: 'STRING' },
                  { name: 'req_count', type: 'INT64' },
                  { name: 'input_tokens', type: 'INT64' },
                  { name: 'cached_input_tokens', type: 'INT64' },
                  { name: 'output_tokens', type: 'INT64' },
                  { name: 'thinking_tokens', type: 'INT64' },
                  { name: 'estimated_usd', type: 'NUMERIC' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: yesterdayStr },
                    { v: 'org-enterprise' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'u-live-1' },
                    { v: 'admin@enterprise.io' },
                    { v: 'antigravity' },
                    { v: 'gemini-4-hydrogen' },
                    { v: 'gemini-4-hydrogen' },
                    { v: 'ALLOW' },
                    { v: '42' },
                    { v: '1000000' },
                    { v: '400000' },
                    { v: '500000' },
                    { v: '0' },
                    { v: '12.50' },
                  ],
                },
                {
                  f: [
                    { v: todayStr },
                    { v: 'org-enterprise' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'u-live-1' },
                    { v: 'admin@enterprise.io' },
                    { v: 'agy-cli' },
                    { v: 'gemini-4-neon' },
                    { v: 'gemini-4-neon' },
                    { v: 'ALLOW' },
                    { v: '5' },
                    { v: '200000' },
                    { v: '50000' },
                    { v: '100000' },
                    { v: '10000' },
                    { v: '3.25' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('GROUP BY 1, 2')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'total_usd', type: 'NUMERIC' },
                  { name: 'input_tokens', type: 'INT64' },
                  { name: 'cached_tokens', type: 'INT64' },
                  { name: 'output_tokens', type: 'INT64' },
                  { name: 'thinking_tokens', type: 'INT64' },
                  { name: 'req_count', type: 'INT64' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: yesterdayStr },
                    { v: 'gemini-4-hydrogen' },
                    { v: '12.50' },
                    { v: '1000000' },
                    { v: '400000' },
                    { v: '500000' },
                    { v: '0' },
                    { v: '42' },
                  ],
                },
                {
                  f: [
                    { v: todayStr },
                    { v: 'gemini-4-neon' },
                    { v: '3.25' },
                    { v: '200000' },
                    { v: '50000' },
                    { v: '100000' },
                    { v: '10000' },
                    { v: '5' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('served_model AS model_id')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'model_id', type: 'STRING' },
                  { name: 'req_count', type: 'INT64' },
                  { name: 'input_tokens', type: 'INT64' },
                  { name: 'cached_tokens', type: 'INT64' },
                  { name: 'output_tokens', type: 'INT64' },
                  { name: 'thinking_tokens', type: 'INT64' },
                  { name: 'total_usd', type: 'NUMERIC' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: 'gemini-4-hydrogen' },
                    { v: '42' },
                    { v: '1000000' },
                    { v: '400000' },
                    { v: '500000' },
                    { v: '0' },
                    { v: '12.50' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('GROUP BY org_id, bu_id, team_id, user_id')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'org_id', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'user_id', type: 'STRING' },
                  { name: 'spend_usd', type: 'NUMERIC' },
                  { name: 'req_count', type: 'INT64' },
                  { name: 'downgraded_count', type: 'INT64' },
                  { name: 'blocked_count', type: 'INT64' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: 'org-enterprise' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'u-live-1' },
                    { v: '15.75' },
                    { v: '47' },
                    { v: '2' },
                    { v: '1' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('GROUP BY user_id')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'user_id', type: 'STRING' },
                  { name: 'spend_usd', type: 'NUMERIC' },
                ],
              },
              rows: [{ f: [{ v: 'u-live-1' }, { v: '3.25' }] }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('ag_audit_prompts.prompt_audit_events')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'event_ts', type: 'STRING' },
                  { name: 'request_id', type: 'STRING' },
                  { name: 'trace_id', type: 'STRING' },
                  { name: 'user_email', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'model_armor_verdict', type: 'STRING' },
                  { name: 'redacted_prompt_json', type: 'STRING' },
                  { name: 'redacted_response_text', type: 'STRING' },
                  { name: 'client_ip_hash', type: 'STRING' },
                  { name: '_total_count', type: 'INT64' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: new Date().toISOString() },
                    { v: 'req-bq-soc-1' },
                    { v: 'tr-bq-soc-1' },
                    { v: 'admin@enterprise.io' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'gemini-4-hydrogen' },
                    { v: 'MASKED' },
                    { v: '[{"role":"user","text":"SSN [US_SOCIAL_SECURITY_NUMBER]"}]' },
                    { v: 'Redacted cleanly.' },
                    { v: null },
                    { v: '1' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // FinOps events list query
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: {
              fields: [
                { name: 'event_ts', type: 'STRING' },
                { name: 'request_id', type: 'STRING' },
                { name: 'trace_id', type: 'STRING' },
                { name: 'org_id', type: 'STRING' },
                { name: 'bu_id', type: 'STRING' },
                { name: 'team_id', type: 'STRING' },
                { name: 'user_id', type: 'STRING' },
                { name: 'user_email', type: 'STRING' },
                { name: 'client_surface', type: 'STRING' },
                { name: 'requested_model', type: 'STRING' },
                { name: 'served_model', type: 'STRING' },
                { name: 'budget_action', type: 'STRING' },
                { name: 'triggered_scope', type: 'STRING' },
                { name: 'input_tokens', type: 'INT64' },
                { name: 'cached_input_tokens', type: 'INT64' },
                { name: 'output_tokens', type: 'INT64' },
                { name: 'thinking_tokens', type: 'INT64' },
                { name: 'estimated_usd', type: 'NUMERIC' },
                { name: 'latency_ms', type: 'INT64' },
                { name: 'http_status', type: 'INT64' },
                { name: '_total_count', type: 'INT64' },
              ],
            },
            rows: [
              {
                f: [
                  { v: new Date().toISOString() },
                  { v: 'req-bq-1' },
                  { v: 'tr-bq-1' },
                  { v: 'org-enterprise' },
                  { v: 'bu-engineering' },
                  { v: 'team-platform' },
                  { v: 'u-live-1' },
                  { v: 'admin@enterprise.io' },
                  { v: 'antigravity' },
                  { v: 'gemini-4-neon' },
                  { v: 'gemini-4-hydrogen' },
                  { v: 'DOWNGRADE' },
                  { v: 'user_monthly' },
                  { v: '1200' },
                  { v: '300' },
                  { v: '450' },
                  { v: '0' },
                  { v: '0.0014' },
                  { v: '620' },
                  { v: '200' },
                  { v: '1' },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as FetchImpl;

      const bqService = new BigQueryTelemetryService(
        {
          bqFinopsTable: 'demo-ai-project.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-ai-project.ag_audit_prompts.prompt_audit_events',
          bqBillingExportTable: 'demo-ai-project.billing_export.gcp_billing_export_v1',
        },
        { fetchImpl: mockBqFetch },
      );

      // Verify strict table FQN validation blocks SQL injection
      const badAccess = await bqService.testTableAccess('proj.ds.tbl; DROP TABLE users;--');
      expect(badAccess.ok).toBe(false);
      const goodAccess = await bqService.testTableAccess('demo-ai-project.billing_export.gcp_billing_export_v1');
      expect(goodAccess.ok).toBe(true);

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'bq.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
          bqFinopsTable: 'demo-ai-project.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-ai-project.ag_audit_prompts.prompt_audit_events',
          bqBillingExportTable: 'demo-ai-project.billing_export.gcp_billing_export_v1',
          webDistDir: path.join(dir, 'no-web'),
        },
        { bqTelemetry: bqService },
      );

      try {
        const cap = (await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })).json();
        expect(cap.telemetrySource).toBe('bigquery');
        expect(cap.socViewerEnabled).toBe(true);
        expect(cap.billingExportConfigured).toBe(true);

        const overview = (await app.inject({ method: 'GET', url: '/api/v1/overview' })).json();
        expect(overview.kpis.monthlySpendUsd).toBeCloseTo(15.75, 2);
        expect(overview.kpis.totalRequestsMonth).toBe(47);
        expect(overview.kpis.reconciliationStatus).toBe('RECONCILED');
        const yesterdayRow = overview.reconciliationRows.find(
          (r: { usageDate: string }) => r.usageDate === yesterdayStr,
        );
        expect(yesterdayRow.gcpBilledNetUsd).toBe(12.55);
        expect(yesterdayRow.status).toBe('RECONCILED');

        const tree = (await app.inject({ method: 'GET', url: '/api/v1/hierarchy' })).json();
        expect(tree.organizations[0].requestCount).toBe(47);
        expect(tree.organizations[0].downgradedCount).toBe(2);
        expect(tree.organizations[0].blockedCount).toBe(1);

        const finops = (await app.inject({ method: 'GET', url: '/api/v1/logs/finops' })).json();
        expect(finops.total).toBe(1);
        expect(finops.events[0].requestId).toBe('req-bq-1');
        expect(finops.events[0].wasDowngraded).toBe(true);

        const soc = (await app.inject({ method: 'GET', url: '/api/v1/logs/soc' })).json();
        expect(soc.total).toBe(1);
        expect(soc.events[0].requestId).toBe('req-bq-soc-1');
        expect(soc.events[0].modelArmorVerdict).toBe('MASKED');
        expect(soc.events[0].detectedFindings).toContain('US_SSN');

        // Metadata OAuth2 token cached across all queries!
        expect(metadataCalls).toBe(1);
        expect(executedSqls.length).toBeGreaterThanOrEqual(5);
      } finally {
        await app.close();
      }
      } finally {
        vi.useRealTimers();
      }
    });

    it('enforces self_serve registration, signed session auth, RBAC, and full 4-step Onboarding Wizard API', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-self-serve-'));
      tempDirs.push(dir);

      // Verify scrypt password hashing helper
      const hash = hashPassword('CorrectHorseBatteryStaple!');
      expect(verifyPassword('CorrectHorseBatteryStaple!', hash)).toBe(true);
      expect(verifyPassword('WrongPassword123!', hash)).toBe(false);

      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'selfserve.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'self_serve',
        bootstrapAdminEmail: 'admin@corp.example',
        bootstrapAdminPassword: 'AdminInitialPassword2026!',
        sessionSecret: 'test-hmac-secret-at-least-32-chars-long',
        selfServeAllowedDomains: ['corp.example'],
        selfServeInviteCode: 'PILOT-2026',
        enableGatewaySimulator: false,
        webDistDir: path.join(dir, 'no-web'),
      });

      try {
        // 1. Public capabilities strips sensitive infra fields when unauthenticated;
        //    /api/v1/auth/teams stays gated (403) before onboarding completes
        const capsRes = await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
        expect(capsRes.statusCode).toBe(200);
        const caps = OpsCapabilitiesSchema.parse(capsRes.json());
        expect(caps.authMode).toBe('self_serve');
        expect(caps.seedMode).toBe('bootstrap');
        expect(caps.enableGatewaySimulator).toBe(false);
        expect(caps.selfServeInviteRequired).toBe(true);
        expect(caps.selfServeAllowedDomains).toBeUndefined();
        expect(caps.onboardingCompleted).toBe(false);
        expect(caps.activeIdpProvider).toBe('standalone_local');
        expect(caps.bootstrapAdminRetired).toBe(false);

        const teamsPreOnboarding = await app.inject({ method: 'GET', url: '/api/v1/auth/teams' });
        expect(teamsPreOnboarding.statusCode).toBe(403);
        expect(teamsPreOnboarding.json().code).toBe('SELF_REGISTRATION_DISABLED');

        // Protected route rejected when unauthenticated
        const unauthOverview = await app.inject({ method: 'GET', url: '/api/v1/overview' });
        expect(unauthOverview.statusCode).toBe(401);

        // 2. Self-registration is strictly blocked BEFORE admin finishes onboarding
        const regPreOnboarding = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'dev1@corp.example',
            displayName: 'Dev One',
            password: 'StrongPassword2026!',
            teamId: 'team-platform',
            inviteCode: 'PILOT-2026',
          },
        });
        expect(regPreOnboarding.statusCode).toBe(403);
        expect(regPreOnboarding.json().code).toBe('ONBOARDING_REQUIRED');

        // 3. Day-0 Org Admin login -> full access to SOC + reordered 4-step Onboarding Wizard API
        const adminLogin = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: {
            email: 'admin@corp.example',
            password: 'AdminInitialPassword2026!',
          },
        });
        expect(adminLogin.statusCode).toBe(200);
        expect(adminLogin.json().user.role).toBe('org_admin');
        let adminCookie = extractSessionCookie(adminLogin.headers['set-cookie']);

        const adminSoc = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/soc',
          headers: { cookie: adminCookie },
        });
        expect(adminSoc.statusCode).toBe(200);

        const statusAdmin = await app.inject({
          method: 'GET',
          url: '/api/v1/onboarding/status',
          headers: { cookie: adminCookie },
        });
        expect(statusAdmin.statusCode).toBe(200);
        const statusBody = statusAdmin.json();
        expect(statusBody.completed).toBe(false);
        expect(statusBody.rolePermissionsMatrix).toHaveLength(6);
        expect(statusBody.hierarchySummary.organization.orgId).toBe('org-enterprise');

        // Step 1: Test & save IdP (Standalone Local with allowLocalSelfRegistration enabled)
        const testIdpSelf = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/test-idp',
          headers: { cookie: adminCookie },
          payload: { provider: 'standalone_local' },
        });
        expect(testIdpSelf.statusCode).toBe(200);
        expect(testIdpSelf.json().ok).toBe(true);
        expect(testIdpSelf.json().directorySyncMode).toBe('standalone_local');

        const testIdpSsrf = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/test-idp',
          headers: { cookie: adminCookie },
          payload: {
            provider: 'entra_id',
            entraIssuerUrl: 'https://metadata.google.internal/v2.0',
          },
        });
        expect(testIdpSsrf.statusCode).toBe(400);

        const step1Save = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/idp',
          headers: { cookie: adminCookie },
          payload: {
            activeProvider: 'standalone_local',
            gcpDomain: 'corp.example',
            allowLocalSelfRegistration: true,
            autoOffboardEnabled: true,
          },
        });
        expect(step1Save.statusCode).toBe(200);
        expect(step1Save.json().onboardingState.stepsCompleted['1']).toBe(true);
        expect(step1Save.json().onboardingState.currentStep).toBe(2);

        // Step 2: Organization, Teams (+ newTeams) & Billing Guardrails
        const step2Save = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/billing',
          headers: { cookie: adminCookie },
          payload: {
            orgName: 'Corp AI Platform',
            orgCostCenter: 'CC-CORP-AI',
            orgMonthlyUsdLimit: 8000,
            businessUnits: [{ buId: 'bu-engineering', monthlyUsdLimit: 5000 }],
            teams: [{ teamId: 'team-platform', monthlyUsdLimit: 2500 }],
            newTeams: [
              {
                buId: 'bu-engineering',
                teamId: 'team-ml-ops',
                name: 'MLOps Engineering',
                monthlyUsdLimit: 1200,
              },
            ],
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            bqBillingExportTable: '',
          },
        });
        expect(step2Save.statusCode).toBe(200);
        expect(step2Save.json().organization.name).toBe('Corp AI Platform');
        expect(step2Save.json().createdTeams).toHaveLength(1);
        expect(step2Save.json().createdTeams[0].teamId).toBe('team-ml-ops');
        expect(step2Save.json().syncedPoliciesCount).toBe(4);
        expect(step2Save.json().onboardingState.stepsCompleted['2']).toBe(true);
        expect(step2Save.json().onboardingState.currentStep).toBe(3);

        // Step 3: Role & Group Mappings (targeting newly created Step 2 team) + Unmapped User Policy
        const step3Save = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/role-mappings',
          headers: { cookie: adminCookie },
          payload: {
            replaceExisting: true,
            unmappedUserPolicy: 'jit_default_team',
            defaultTeamId: 'team-ml-ops',
            mappings: [
              {
                idpProvider: 'gcp_cloud_identity',
                idpGroupId: 'eng-platform@corp.example',
                idpGroupName: 'Platform Engineers',
                teamId: 'team-ml-ops',
                assignedRole: 'developer',
                priority: 10,
              },
              {
                idpProvider: 'gcp_cloud_identity',
                idpGroupId: 'ai-admins@corp.example',
                idpGroupName: 'AI Platform Admins',
                teamId: 'team-platform',
                assignedRole: 'org_admin',
                priority: 1,
              },
            ],
          },
        });
        expect(step3Save.statusCode).toBe(200);
        expect(step3Save.json().mappings).toHaveLength(2);
        expect(step3Save.json().idpConfig.unmappedUserPolicy).toBe('jit_default_team');
        expect(step3Save.json().idpConfig.defaultTeamId).toBe('team-ml-ops');
        expect(step3Save.json().onboardingState.stepsCompleted['3']).toBe(true);
        expect(step3Save.json().onboardingState.currentStep).toBe(4);

        // Step 4: Bulk Users with temp password + Rotate Permanent Local Admin Password on Complete
        const step4Save = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/users',
          headers: { cookie: adminCookie },
          payload: {
            users: [
              {
                email: 'lead@corp.example',
                displayName: 'Team Lead',
                teamId: 'team-platform',
                role: 'team_manager',
                monthlyUsdLimit: 250,
                dailyUsdLimit: 40,
                tempPassword: 'TempLeadPassword2026!',
              },
            ],
          },
        });
        expect(step4Save.statusCode).toBe(200);
        expect(step4Save.json().createdCount).toBe(1);
        expect(step4Save.json().onboardingState.stepsCompleted['4']).toBe(true);

        // Verify onboarded user can log in immediately with tempPassword
        const leadLogin = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'lead@corp.example', password: 'TempLeadPassword2026!' },
        });
        expect(leadLogin.statusCode).toBe(200);
        expect(leadLogin.json().user.role).toBe('team_manager');

        // Complete Onboarding & rotate standalone admin password (bumps sessionVersion & rotates cookie)
        const completeRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/complete',
          headers: { cookie: adminCookie },
          payload: { newAdminPassword: 'RotatedPermanentAdminPass2026!' },
        });
        expect(completeRes.statusCode).toBe(200);
        expect(completeRes.json().onboardingState.completed).toBe(true);
        expect(completeRes.json().onboardingState.completedBy).toBe('admin@corp.example');
        const refreshedAdminCookie = extractSessionCookie(completeRes.headers['set-cookie']);
        expect(refreshedAdminCookie).toContain('agy_session=');
        adminCookie = refreshedAdminCookie;

        // Old admin password rejected, rotated password succeeds
        const oldAdminPass = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'admin@corp.example', password: 'AdminInitialPassword2026!' },
        });
        expect(oldAdminPass.statusCode).toBe(401);
        const newAdminPass = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { email: 'admin@corp.example', password: 'RotatedPermanentAdminPass2026!' },
        });
        expect(newAdminPass.statusCode).toBe(200);

        const capsAfter = (await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })).json();
        expect(capsAfter.onboardingCompleted).toBe(true);
        expect(capsAfter.allowLocalSelfRegistration).toBe(true);

        // 4. Now that onboarding is complete + allowLocalSelfRegistration=true, registration enforces domain + invite code
        const badDomain = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'outsider@evil.example',
            displayName: 'Outsider',
            password: 'StrongPassword2026!',
            teamId: 'team-platform',
            inviteCode: 'PILOT-2026',
          },
        });
        expect(badDomain.statusCode).toBe(403);
        expect(badDomain.json().code).toBe('DOMAIN_NOT_ALLOWED');

        const badInvite = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'dev1@corp.example',
            displayName: 'Dev One',
            password: 'StrongPassword2026!',
            teamId: 'team-platform',
            inviteCode: 'WRONG-CODE',
          },
        });
        expect(badInvite.statusCode).toBe(403);
        expect(badInvite.json().code).toBe('INVALID_INVITE_CODE');

        const regOk = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'dev1@corp.example',
            displayName: 'Dev One',
            password: 'StrongPassword2026!',
            teamId: 'team-platform',
            inviteCode: 'PILOT-2026',
          },
        });
        expect(regOk.statusCode).toBe(201);
        expect(regOk.json().user.role).toBe('developer');
        expect(regOk.json().onboardingCompleted).toBe(true);
        const devCookie = extractSessionCookie(regOk.headers['set-cookie']);
        expect(devCookie).toMatch(/^agy_session=/);

        // 5. Developer session cookie recognized by /portal/whoami & RBAC blocks admin/SOC/onboarding
        const whoDev = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: { cookie: devCookie },
        });
        expect(whoDev.statusCode).toBe(200);
        expect(whoDev.json().authenticated).toBe(true);
        expect(whoDev.json().authSource).toBe('session');
        expect(whoDev.json().user.email).toBe('dev1@corp.example');

        const devSocDenied = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/soc',
          headers: { cookie: devCookie },
        });
        expect(devSocDenied.statusCode).toBe(403);
        expect(devSocDenied.json().code).toBe('FORBIDDEN_ROLE');

        const devOnboardingStatus = await app.inject({
          method: 'GET',
          url: '/api/v1/onboarding/status',
          headers: { cookie: devCookie },
        });
        expect(devOnboardingStatus.statusCode).toBe(200);
        expect(devOnboardingStatus.json()).toEqual({ completed: true });

        const devOnboardingMutate = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/idp',
          headers: { cookie: devCookie },
          payload: { activeProvider: 'standalone_local' },
        });
        expect(devOnboardingMutate.statusCode).toBe(403);

        // Developer can access own portal profile
        const devPortal = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: { cookie: devCookie },
        });
        expect(devPortal.statusCode).toBe(200);
        expect(devPortal.json().user.email).toBe('dev1@corp.example');

        // Logout clears session cookie
        const logoutRes = await app.inject({ method: 'POST', url: '/api/v1/auth/logout' });
        expect(logoutRes.statusCode).toBe(200);
        expect(String(logoutRes.headers['set-cookie'])).toContain('Max-Age=0');

        // Reset Onboarding
        const resetWiz = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/reset',
          headers: { cookie: adminCookie },
          payload: {},
        });
        expect(resetWiz.statusCode).toBe(200);
        expect(resetWiz.json().onboardingState.completed).toBe(false);
        expect(resetWiz.json().onboardingState.currentStep).toBe(1);
      } finally {
        await app.close();
      }
    });

    it('enforces gcp_identity IAP RBAC (developer vs org_admin) and /api/v1/onboarding/test-billing', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gcp-id-rbac-'));
      tempDirs.push(dir);

      const mockBqFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('http://metadata.google.internal/')) {
          return new Response(JSON.stringify({ access_token: 'tok-test' }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            jobComplete: true,
            schema: { fields: [{ name: 'ok', type: 'INT64' }] },
            rows: [{ f: [{ v: '1' }] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as FetchImpl;

      const bqService = new BigQueryTelemetryService(
        { bqFinopsTable: '', bqSocAuditTable: '', bqBillingExportTable: '' },
        { fetchImpl: mockBqFetch },
      );

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'gcp-rbac.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          idpProvider: 'gcp_cloud_identity',
          bootstrapAdminEmail: 'admin@corp.example',
          webDistDir: path.join(dir, 'no-web'),
        },
        { bqTelemetry: bqService },
      );

      try {
        // Unauthenticated request denied in gcp_identity mode
        const unauth = await app.inject({ method: 'GET', url: '/api/v1/overview' });
        expect(unauth.statusCode).toBe(401);

        // Under default unmappedUserPolicy='deny', unmapped IAP user is denied with UNMAPPED_IDP_GROUP
        const devHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:dev@corp.example' };
        const adminHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@corp.example' };

        const whoStrict = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: devHeaders,
        });
        expect(whoStrict.statusCode).toBe(200);
        expect(whoStrict.json().canSelfEnroll).toBe(false);

        const strictDenied = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: devHeaders });
        expect(strictDenied.statusCode).toBe(403);
        expect(strictDenied.json().code).toBe('UNMAPPED_IDP_GROUP');

        const selfEnrollDenied = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/self-enroll',
          headers: devHeaders,
          payload: { displayName: 'GCP Dev' },
        });
        expect(selfEnrollDenied.statusCode).toBe(403);
        expect(selfEnrollDenied.json().code).toBe('UNMAPPED_IDP_GROUP');

        // Admin switches unmappedUserPolicy to 'jit_default_team' -> IAP user can now self-enroll
        const switchPolicy = await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/config',
          headers: adminHeaders,
          payload: { unmappedUserPolicy: 'jit_default_team' },
        });
        expect(switchPolicy.statusCode).toBe(200);

        const whoJit = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: devHeaders,
        });
        expect(whoJit.statusCode).toBe(200);
        expect(whoJit.json().canSelfEnroll).toBe(true);

        const notEnrolled = await app.inject({ method: 'GET', url: '/api/v1/overview', headers: devHeaders });
        expect(notEnrolled.statusCode).toBe(403);
        expect(notEnrolled.json().code).toBe('USER_NOT_ENROLLED');

        const enrolled = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/self-enroll',
          headers: devHeaders,
          payload: { displayName: 'GCP Dev' },
        });
        expect(enrolled.statusCode).toBe(201);

        // Enrolled developer denied SOC & onboarding mutations
        const devSoc = await app.inject({ method: 'GET', url: '/api/v1/logs/soc', headers: devHeaders });
        expect(devSoc.statusCode).toBe(403);
        const devOnb = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/test-billing',
          headers: devHeaders,
          payload: { bqBillingExportTable: 'demo-ai-project.billing.export_v1' },
        });
        expect(devOnb.statusCode).toBe(403);

        // Bootstrap org_admin via IAP can test billing export table & access SOC
        const adminSoc = await app.inject({ method: 'GET', url: '/api/v1/logs/soc', headers: adminHeaders });
        expect(adminSoc.statusCode).toBe(200);
        const adminTestBilling = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/test-billing',
          headers: adminHeaders,
          payload: { bqBillingExportTable: 'demo-ai-project.billing.export_v1' },
        });
        expect(adminTestBilling.statusCode).toBe(200);
        expect(adminTestBilling.json().ok).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  describe('Customer IdP Starters, Real Directory Sync, OIDC PKCE SSO & Bootstrap Admin Retirement', () => {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../..',
    );

    it('validates config/starter-bootstrap.json and all 4 config/templates/*.json files against BootstrapConfigSchema with zero personal IDs and seeds idp_config & roleMappings', async () => {
      const configDir = path.join(repoRoot, 'config');
      const templateFiles = [
        'starter-bootstrap.json',
        'templates/gcp-identity.json',
        'templates/entra-id.json',
        'templates/oidc.json',
        'templates/standalone.json',
      ];
      const forbiddenTokens = ['acme-fin.internal', 'acme-enterprise.internal', '@google.com'];

      for (const file of templateFiles) {
        const fullPath = path.join(configDir, file);
        expect(fs.existsSync(fullPath)).toBe(true);
        const raw = fs.readFileSync(fullPath, 'utf8');
        for (const forbidden of forbiddenTokens) {
          expect(raw.toLowerCase()).not.toContain(forbidden);
        }
        const parsed = BootstrapConfigSchema.parse(JSON.parse(raw));
        if (parsed.idp?.gcpCustomerId) {
          expect(['C0xxxxxxx', 'C01234567']).toContain(parsed.idp.gcpCustomerId);
        }
        expect(parsed.organization.orgId).toBe('org-enterprise');
        expect(parsed.businessUnits.length).toBeGreaterThanOrEqual(2);
      }

      // Bootstrap using the GCP Cloud Identity starter template + env override
      const gcpTemplatePath = path.join(configDir, 'templates/gcp-identity.json');
      const gcpTemplate = BootstrapConfigSchema.parse(
        JSON.parse(fs.readFileSync(gcpTemplatePath, 'utf8')),
      );
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-starter-gcp-'));
      tempDirs.push(dir);
      const { app } = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'gcp-starter.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
        bootstrapConfigPath: gcpTemplatePath,
        gcpDirectoryCustomerId: 'C09999999',
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const idpCfg = (await app.inject({ method: 'GET', url: '/api/v1/identity/config' })).json();
        expect(idpCfg.activeProvider).toBe('gcp_cloud_identity');
        expect(idpCfg.gcpDomain).toBe(gcpTemplate.idp?.gcpDomain);
        expect(idpCfg.gcpDomain.length).toBeGreaterThan(0);
        expect(idpCfg.gcpCustomerId).toBe('C09999999');
        expect(idpCfg.unmappedUserPolicy).toBe('deny');
        expect(idpCfg.bootstrapAdminRetired).toBe(false);

        const mappingsRes = (await app.inject({ method: 'GET', url: '/api/v1/identity/mappings' })).json();
        expect(mappingsRes.mappings.length).toBe(gcpTemplate.roleMappings?.length ?? 0);
        // ONB-03: Starter templates intentionally ship with empty roleMappings so no guessed
        // company.example admin groups go live before an admin maps real IdP groups in Step 3.
        expect(mappingsRes.mappings.length).toBe(0);
      } finally {
        await app.close();
      }
    });

    it('syncs Google Cloud Identity groups & members live (create, role/team update, reactivate, offboard + key revocation) and degrades honestly on 403', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-gcp-dir-sync-'));
      tempDirs.push(dir);
      const saEmail = 'agy-control-plane-sa@customer-proj.iam.gserviceaccount.com';
      let forceForbidden = false;
      let includeDepartedUser = true;

      const mockCloudIdentityFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (forceForbidden) {
          return new Response(JSON.stringify({ error: { code: 403, message: 'PERMISSION_DENIED' } }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/v1/groups?parent=customers%2FC0CUSTOMER1')) {
          return new Response(
            JSON.stringify({
              groups: [
                {
                  name: 'groups/01admin',
                  groupKey: { id: 'ai-admins@company.example' },
                  displayName: 'AI Platform Admins',
                },
                {
                  name: 'groups/02eng',
                  groupKey: { id: 'eng-platform@company.example' },
                  displayName: 'Platform Engineers',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes('/v1/groups:lookup?groupKey.id=ai-admins%40company.example')) {
          return new Response(JSON.stringify({ name: 'groups/01admin' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/v1/groups:lookup?groupKey.id=eng-platform%40company.example')) {
          return new Response(JSON.stringify({ name: 'groups/02eng' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/v1/groups/01admin/memberships')) {
          return new Response(
            JSON.stringify({
              memberships: [
                {
                  name: 'groups/01admin/memberships/m1',
                  preferredMemberKey: { id: 'alice.admin@company.example' },
                  type: 'USER',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes('/v1/groups/02eng/memberships')) {
          const members = [
            {
              name: 'groups/02eng/memberships/m2',
              preferredMemberKey: { id: 'alice.admin@company.example' },
              type: 'USER',
            },
            {
              name: 'groups/02eng/memberships/m3',
              preferredMemberKey: { id: 'bob.dev@company.example' },
              type: 'USER',
            },
          ];
          if (includeDepartedUser) {
            members.push({
              name: 'groups/02eng/memberships/m4',
              preferredMemberKey: { id: 'carol.leaving@company.example' },
              type: 'USER',
            });
          }
          return new Response(JSON.stringify({ memberships: members }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/v1/groups/-/memberships:searchDirectGroups')) {
          if (url.includes('iap.jit.user%40company.example')) {
            return new Response(
              JSON.stringify({
                memberships: [
                  {
                    group: 'groups/02eng',
                    groupKey: { id: 'eng-platform@company.example' },
                    displayName: 'Platform Engineers',
                  },
                ],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return new Response(JSON.stringify({ memberships: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        throw new Error(`Unexpected Cloud Identity URL: ${url}`);
      }) as unknown as FetchImpl;

      const mockDiscoveryFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === 'https://accounts.google.com/.well-known/openid-configuration') {
          return new Response(
            JSON.stringify({
              issuer: 'https://accounts.google.com',
              jwks_uri: 'https://www.googleapis.com/oauth2/v3/certs',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected OIDC URL: ${url}`);
      }) as unknown as FetchImpl;

      const dirSync = new IdpDirectorySyncService(
        {
          nodeEnv: 'test',
          oidcClientId: '',
          oidcClientSecret: '',
          gcpDirectoryCustomerId: 'C0CUSTOMER1',
        },
        {
          fetchImpl: mockCloudIdentityFetch,
          metadataTokenFetcher: async () => 'fake-gcp-ci-token',
          saEmailFetcher: async () => saEmail,
        },
      );

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'gcp-sync.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          idpProvider: 'gcp_cloud_identity',
          gcpDirectoryCustomerId: 'C0CUSTOMER1',
          oidcGcpDomain: 'company.example',
          bootstrapAdminEmail: 'bootstrap.admin@company.example',
          webDistDir: path.join(dir, 'no-web'),
        },
        { idpDirectorySync: dirSync, oidcFetchImpl: mockDiscoveryFetch },
      );

      const adminHeaders = {
        'x-goog-authenticated-user-email': 'accounts.google.com:bootstrap.admin@company.example',
      };

      try {
        // Step 1: Test IdP returns BOTH OIDC discovery AND live discovered Google Groups
        const testRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/test-idp',
          headers: adminHeaders,
          payload: {
            provider: 'gcp_cloud_identity',
            gcpDomain: 'company.example',
            gcpCustomerId: 'C0CUSTOMER1',
          },
        });
        expect(testRes.statusCode).toBe(200);
        expect(testRes.json().ok).toBe(true);
        expect(testRes.json().directorySyncMode).toBe('directory_api_live');
        expect(testRes.json().discoveredGroups).toHaveLength(2);
        expect(testRes.json().controlPlaneServiceAccountEmail).toBe(saEmail);

        // Admin discover-groups endpoint also works
        const discoverRes = await app.inject({
          method: 'GET',
          url: '/api/v1/identity/discover-groups',
          headers: adminHeaders,
        });
        expect(discoverRes.statusCode).toBe(200);
        expect(discoverRes.json().groups).toHaveLength(2);

        // Map both discovered groups (admin priority 10 beats developer priority 50 for Alice)
        const mapRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/role-mappings',
          headers: adminHeaders,
          payload: {
            replaceExisting: true,
            unmappedUserPolicy: 'deny',
            mappings: [
              {
                idpProvider: 'gcp_cloud_identity',
                idpGroupId: 'ai-admins@company.example',
                idpGroupName: 'AI Platform Admins',
                teamId: 'team-platform',
                assignedRole: 'org_admin',
                priority: 10,
              },
              {
                idpProvider: 'gcp_cloud_identity',
                idpGroupId: 'eng-platform@company.example',
                idpGroupName: 'Platform Engineers',
                teamId: 'team-product',
                assignedRole: 'developer',
                priority: 50,
              },
            ],
          },
        });
        expect(mapRes.statusCode).toBe(200);

        // Step 4: Live IdP sync creates Alice (org_admin in team-platform), Bob & Carol (developer in team-product)
        const sync1Res = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/sync-idp-users',
          headers: adminHeaders,
          payload: {},
        });
        expect(sync1Res.statusCode).toBe(200);
        const sync1 = IdpSyncResultSchema.parse(sync1Res.json().syncResult);
        expect(sync1.syncMode).toBe('directory_api_live');
        expect(sync1.groupsDiscovered).toBe(2);
        expect(sync1.usersCreated).toBe(3);

        const alice = await services.repo.getUserByEmail('alice.admin@company.example');
        const bob = await services.repo.getUserByEmail('bob.dev@company.example');
        const carol = await services.repo.getUserByEmail('carol.leaving@company.example');
        const bootAdmin = await services.repo.getUserByEmail('bootstrap.admin@company.example');
        expect(alice?.role).toBe('org_admin');
        expect(alice?.teamId).toBe('team-platform');
        expect(bob?.role).toBe('developer');
        expect(bob?.teamId).toBe('team-product');
        expect(carol?.status).toBe('active');
        // Bootstrap admin preserved even though not in the 2 synced groups
        expect(bootAdmin?.status).toBe('active');

        // Explicitly enable legacy static keys to verify IdP offboarding revokes active virtual keys
        await services.repo.upsertOpsSettings({ allowPhase1StaticKeys: true });

        // Issue a Phase 1 virtual key for Carol, suspend Bob to verify reactivation on next sync
        const carolKeyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/keys/issue',
          headers: adminHeaders,
          payload: { userId: carol!.userId, alias: 'carol-laptop', durationDays: 30 },
        });
        expect(carolKeyRes.statusCode).toBe(201);
        await services.repo.updateUser(bob!.userId, { status: 'suspended' });

        // Remove Carol from the Google Group -> next sync auto-offboards Carol, revokes her key, and reactivates Bob!
        includeDepartedUser = false;
        const sync2Res = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
        });
        expect(sync2Res.statusCode).toBe(200);
        const sync2 = IdpSyncResultSchema.parse(sync2Res.json());
        expect(sync2.syncMode).toBe('directory_api_live');
        expect(sync2.usersOffboarded).toBe(1);
        expect(sync2.keysRevoked).toBe(1);

        expect((await services.repo.getUser(carol!.userId))?.status).toBe('offboarded');
        expect((await services.repo.getUser(bob!.userId))?.status).toBe('active');
        expect((await services.repo.listIssuedKeys({ userId: carol!.userId, activeOnly: true }))).toHaveLength(0);

        // Live IAP first-visit auto-provisioning via Cloud Identity searchDirectGroups
        const jitIapHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:iap.jit.user@company.example',
        };
        const jitWho = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: jitIapHeaders,
        });
        expect(jitWho.statusCode).toBe(200);
        expect(jitWho.json().user?.email).toBe('iap.jit.user@company.example');
        expect(jitWho.json().user?.teamId).toBe('team-product');
        expect(jitWho.json().user?.role).toBe('developer');

        // Honest 403 fallback: never fakes success, reports jit_claims_only + exact SA email guidance
        forceForbidden = true;
        const sync403Res = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
        });
        expect(sync403Res.statusCode).toBe(200);
        const sync403 = IdpSyncResultSchema.parse(sync403Res.json());
        expect(sync403.syncMode).toBe('jit_claims_only');
        expect(sync403.warning).toContain('403');
        expect(sync403.actionRequired).toContain(saEmail);
        expect(sync403.actionRequired).toContain('Groups Reader');
      } finally {
        await app.close();
      }
    });

    it('syncs Microsoft Entra ID Graph API with @odata.nextLink pagination and auto-offboards accountEnabled=false users', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-entra-sync-'));
      tempDirs.push(dir);
      const tenantId = '11111111-2222-3333-4444-555555555555';
      const groupId = 'aaaaaaaa-bbbb-4000-8000-000000000001';
      let tokenCalls = 0;

      const mockGraphFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (url === `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`) {
          tokenCalls += 1;
          return new Response(JSON.stringify({ access_token: 'entra-graph-token', expires_in: 3600 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.startsWith('https://graph.microsoft.com/v1.0/groups?$select=')) {
          return new Response(
            JSON.stringify({
              value: [{ id: groupId, displayName: 'SG-Platform-Developers' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes(`/groups/${groupId}/transitiveMembers/microsoft.graph.user`) && !url.includes('page=2')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'entra-oid-1',
                  displayName: 'Active Engineer',
                  mail: 'active.eng@contoso.example',
                  accountEnabled: true,
                },
              ],
              '@odata.nextLink': `https://graph.microsoft.com/v1.0/groups/${groupId}/transitiveMembers/microsoft.graph.user?page=2`,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.includes('page=2')) {
          return new Response(
            JSON.stringify({
              value: [
                {
                  id: 'entra-oid-2',
                  displayName: 'Disabled Former Contractor',
                  userPrincipalName: 'disabled.user@contoso.example',
                  accountEnabled: false,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        throw new Error(`Unexpected Graph URL: ${url}`);
      }) as unknown as FetchImpl;

      const dirSync = new IdpDirectorySyncService(
        {
          nodeEnv: 'test',
          oidcClientId: 'entra-client-id-123',
          oidcClientSecret: 'super-secret-entra-client-secret',
          gcpDirectoryCustomerId: '',
        },
        { fetchImpl: mockGraphFetch },
      );

      const { app, services } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'entra.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
          idpProvider: 'entra_id',
          oidcClientId: 'entra-client-id-123',
          oidcClientSecret: 'super-secret-entra-client-secret',
          webDistDir: path.join(dir, 'no-web'),
        },
        { idpDirectorySync: dirSync },
      );

      try {
        await services.repo.upsertIdpConfig({
          activeProvider: 'entra_id',
          entraTenantId: tenantId,
          entraClientId: 'entra-client-id-123',
          entraIssuerUrl: `https://login.microsoftonline.com/${tenantId}/v2.0`,
        });

        await services.repo.createIdpGroupMapping({
          idpProvider: 'entra_id',
          idpGroupId: groupId,
          idpGroupName: 'SG-Platform-Developers',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-platform',
          assignedRole: 'developer',
          priority: 10,
        });

        // Pre-seed the disabled user as active with an issued virtual key so sync must offboard & revoke
        const disabledUser = await services.repo.createUser({
          email: 'disabled.user@contoso.example',
          displayName: 'Disabled Former Contractor',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-platform',
          role: 'developer',
          status: 'active',
          idpProvider: 'entra_id',
          idpSubject: 'entra-oid-2',
        });
        // Explicitly enable legacy static keys to verify Entra sync offboarding revokes active keys
        await services.repo.upsertOpsSettings({ allowPhase1StaticKeys: true });

        const keyRes = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/keys/issue',
          payload: { userId: disabledUser.userId, alias: 'disabled-key', durationDays: 30 },
        });
        expect(keyRes.statusCode).toBe(201);

        // Discover groups + run live Entra Graph sync
        const discoverRes = await app.inject({ method: 'GET', url: '/api/v1/identity/discover-groups' });
        expect(discoverRes.statusCode).toBe(200);
        expect(discoverRes.json().syncMode).toBe('directory_api_live');
        expect(discoverRes.json().groups[0].groupId).toBe(groupId);

        const syncRes = await app.inject({ method: 'POST', url: '/api/v1/identity/sync' });
        expect(syncRes.statusCode).toBe(200);
        const result = IdpSyncResultSchema.parse(syncRes.json());
        expect(result.syncMode).toBe('directory_api_live');
        expect(result.groupsDiscovered).toBe(1);
        expect(result.usersCreated).toBe(1);
        expect(result.usersOffboarded).toBe(1);
        expect(result.keysRevoked).toBe(1);
        expect(tokenCalls).toBe(1); // Token cached across discover + sync

        const activeCreated = await services.repo.getUserByEmail('active.eng@contoso.example');
        expect(activeCreated?.status).toBe('active');
        expect(activeCreated?.teamId).toBe('team-platform');

        const disabledAfter = await services.repo.getUser(disabledUser.userId);
        expect(disabledAfter?.status).toBe('offboarded');
        expect(await services.repo.listIssuedKeys({ userId: disabledUser.userId, activeOnly: true })).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('completes real OIDC Authorization Code + PKCE SSO flow with RSA/JWKS verification and enforces deny vs jit_default_team plus bootstrap admin retirement', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-oidc-pkce-'));
      tempDirs.push(dir);

      const { privateKey, publicKey } = await generateKeyPair('RS256');
      const publicJwk = { ...(await exportJWK(publicKey)), kid: 'test-oidc-kid-1', alg: 'RS256', use: 'sig' };
      const issuer = 'https://sso.enterprise.example/oauth2/default';
      const clientId = 'agy-oidc-client-id';

      let nextIdTokenSpec = {
        sub: 'oidc-sub-mapped-1',
        email: 'mapped.lead@enterprise.example',
        name: 'Mapped Lead',
        groups: ['agy-platform-leads'],
        nonce: '',
      };

      const mockOidcFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (url === `${issuer}/.well-known/openid-configuration`) {
          return new Response(
            JSON.stringify({
              issuer,
              authorization_endpoint: `${issuer}/v1/authorize`,
              token_endpoint: `${issuer}/v1/token`,
              jwks_uri: `${issuer}/v1/keys`,
              userinfo_endpoint: `${issuer}/v1/userinfo`,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === `${issuer}/v1/keys`) {
          return new Response(JSON.stringify({ keys: [publicJwk] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url === `${issuer}/v1/token`) {
          const bodyStr = String(init?.body ?? '');
          expect(bodyStr).toContain('grant_type=authorization_code');
          expect(bodyStr).toContain('code_verifier=');
          const idToken = await new SignJWT({
            email: nextIdTokenSpec.email,
            email_verified: true,
            name: nextIdTokenSpec.name,
            nonce: nextIdTokenSpec.nonce,
            groups: nextIdTokenSpec.groups,
          })
            .setProtectedHeader({ alg: 'RS256', kid: 'test-oidc-kid-1' })
            .setSubject(nextIdTokenSpec.sub)
            .setIssuer(issuer)
            .setAudience(clientId)
            .setIssuedAt()
            .setExpirationTime('10m')
            .sign(privateKey);

          return new Response(
            JSON.stringify({ id_token: idToken, access_token: 'mock-access-token' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url === `${issuer}/v1/userinfo`) {
          return new Response(JSON.stringify({ groups: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        throw new Error(`Unexpected OIDC URL: ${url}`);
      }) as unknown as FetchImpl;

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'oidc-sso.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'oidc_sso',
          bootstrapAdminEmail: 'setup.admin@enterprise.example',
          bootstrapAdminPassword: 'OneTimeBootstrapPassword2026!',
          sessionSecret: 'oidc-test-session-secret-at-least-32-chars',
          controlPlaneHost: 'https://cp.enterprise.example',
          webDistDir: path.join(dir, 'no-web'),
        },
        { oidcFetchImpl: mockOidcFetch },
      );

      function getSetCookieList(header: string | string[] | undefined): string[] {
        if (!header) return [];
        return Array.isArray(header) ? header : [header];
      }

      try {
        // 1. Day-0 Bootstrap Admin logs in, configures Generic OIDC + group mapping, and retires bootstrap password
        const bootLogin = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: {
            email: 'setup.admin@enterprise.example',
            password: 'OneTimeBootstrapPassword2026!',
          },
        });
        expect(bootLogin.statusCode).toBe(200);
        const adminCookie = getSetCookieList(bootLogin.headers['set-cookie'])[0].split(';')[0];

        const saveIdp = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/idp',
          headers: { cookie: adminCookie },
          payload: {
            activeProvider: 'generic_oidc',
            oidcIssuerUrl: issuer,
            oidcClientId: clientId,
            oidcGroupsClaim: 'groups',
          },
        });
        expect(saveIdp.statusCode).toBe(200);

        const saveMappings = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/role-mappings',
          headers: { cookie: adminCookie },
          payload: {
            replaceExisting: true,
            unmappedUserPolicy: 'deny',
            defaultTeamId: 'team-early-adopters',
            mappings: [
              {
                idpProvider: 'generic_oidc',
                idpGroupId: 'agy-platform-leads',
                idpGroupName: 'Platform Leads',
                teamId: 'team-platform',
                assignedRole: 'team_manager',
                priority: 10,
              },
            ],
          },
        });
        expect(saveMappings.statusCode).toBe(200);

        // ONB-01: Refuses to retire bootstrap admin before an org_admin mapping + verified SSO admin login exist!
        const unverifiedRetireRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/complete',
          headers: { cookie: adminCookie },
          payload: { retireBootstrapAdmin: true },
        });
        expect(unverifiedRetireRes.statusCode).toBe(409);
        expect(unverifiedRetireRes.json().code).toBe('SSO_ADMIN_UNVERIFIED');

        // Add org_admin SSO mapping and verify a real OIDC PKCE admin login unlocks retirement cleanly
        const saveWithAdminMapping = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/role-mappings',
          headers: { cookie: adminCookie },
          payload: {
            replaceExisting: true,
            unmappedUserPolicy: 'deny',
            defaultTeamId: 'team-early-adopters',
            mappings: [
              {
                idpProvider: 'generic_oidc',
                idpGroupId: 'agy-org-admins',
                idpGroupName: 'Org Admins',
                teamId: 'team-platform',
                assignedRole: 'org_admin',
                priority: 1,
              },
              {
                idpProvider: 'generic_oidc',
                idpGroupId: 'agy-platform-leads',
                idpGroupName: 'Platform Leads',
                teamId: 'team-platform',
                assignedRole: 'team_manager',
                priority: 10,
              },
            ],
          },
        });
        expect(saveWithAdminMapping.statusCode).toBe(200);

        // Still 409 until an org_admin actually completes verified SSO sign-in
        const stillUnverifiedRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/complete',
          headers: { cookie: adminCookie },
          payload: { retireBootstrapAdmin: true },
        });
        expect(stillUnverifiedRes.statusCode).toBe(409);
        expect(stillUnverifiedRes.json().code).toBe('SSO_ADMIN_UNVERIFIED');

        const startAdminSso = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
        expect(startAdminSso.statusCode).toBe(302);
        const authUrlAdmin = new URL(String(startAdminSso.headers.location));
        const stateCookieAdmin = getSetCookieList(startAdminSso.headers['set-cookie'])[0].split(';')[0];
        nextIdTokenSpec = {
          sub: 'oidc-sub-org-admin-1',
          email: 'sso.admin@enterprise.example',
          name: 'Verified SSO Admin',
          groups: ['agy-org-admins'],
          nonce: authUrlAdmin.searchParams.get('nonce')!,
        };
        const cbAdmin = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/oidc/callback?code=auth-code-admin&state=${encodeURIComponent(authUrlAdmin.searchParams.get('state')!)}`,
          headers: { cookie: stateCookieAdmin },
        });
        expect(cbAdmin.statusCode).toBe(302);
        expect(cbAdmin.headers.location).toBe('/');

        // Retire temporary bootstrap admin password on completion now that verified SSO org_admin exists!
        const completeRes = await app.inject({
          method: 'POST',
          url: '/api/v1/onboarding/complete',
          headers: { cookie: adminCookie },
          payload: { retireBootstrapAdmin: true },
        });
        expect(completeRes.statusCode).toBe(200);
        expect(completeRes.json().idpConfig.bootstrapAdminRetired).toBe(true);

        const caps = OpsCapabilitiesSchema.parse(
          (await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })).json(),
        );
        expect(caps.oidcSsoReady).toBe(true);
        expect(caps.bootstrapAdminRetired).toBe(true);
        expect(caps.activeIdpProvider).toBe('generic_oidc');

        // Bootstrap admin password login is now permanently retired!
        const retiredLogin = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: {
            email: 'setup.admin@enterprise.example',
            password: 'OneTimeBootstrapPassword2026!',
          },
        });
        expect(retiredLogin.statusCode).toBe(403);
        expect(retiredLogin.json().code).toBe('LOCAL_AUTH_DISABLED');

        // 2. OIDC PKCE Flow A: Mapped user logs in -> receives agy_session cookie with mapped role/team
        const startA = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
        expect(startA.statusCode).toBe(302);
        const authUrlA = new URL(String(startA.headers.location));
        expect(authUrlA.origin + authUrlA.pathname).toBe(`${issuer}/v1/authorize`);
        expect(authUrlA.searchParams.get('code_challenge_method')).toBe('S256');
        expect(authUrlA.searchParams.get('scope')).toContain('groups');
        const stateCookieA = getSetCookieList(startA.headers['set-cookie'])[0].split(';')[0];

        nextIdTokenSpec = {
          sub: 'oidc-sub-mapped-1',
          email: 'mapped.lead@enterprise.example',
          name: 'Mapped Lead',
          groups: ['agy-platform-leads'],
          nonce: authUrlA.searchParams.get('nonce')!,
        };

        const cbA = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/oidc/callback?code=auth-code-a&state=${encodeURIComponent(authUrlA.searchParams.get('state')!)}`,
          headers: { cookie: stateCookieA },
        });
        expect(cbA.statusCode).toBe(302);
        expect(cbA.headers.location).toBe('/');
        const cbACookies = getSetCookieList(cbA.headers['set-cookie']);
        const sessionCookieA = cbACookies.find((c) => c.startsWith('agy_session='))?.split(';')[0] ?? '';
        expect(sessionCookieA).toMatch(/^agy_session=/);

        const whoA = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: { cookie: sessionCookieA },
        });
        expect(whoA.statusCode).toBe(200);
        expect(whoA.json().authenticated).toBe(true);
        expect(whoA.json().user.email).toBe('mapped.lead@enterprise.example');
        expect(whoA.json().user.role).toBe('team_manager');
        expect(whoA.json().user.teamId).toBe('team-platform');

        // 3. OIDC PKCE Flow B: Unmapped user under unmappedUserPolicy='deny' -> redirected to /?auth_error=unmapped_group
        const startB = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
        const authUrlB = new URL(String(startB.headers.location));
        const stateCookieB = getSetCookieList(startB.headers['set-cookie'])[0].split(';')[0];
        nextIdTokenSpec = {
          sub: 'oidc-sub-unmapped-1',
          email: 'unmapped.user@enterprise.example',
          name: 'Unmapped User',
          groups: ['random-non-ai-group'],
          nonce: authUrlB.searchParams.get('nonce')!,
        };

        const cbB = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/oidc/callback?code=auth-code-b&state=${encodeURIComponent(authUrlB.searchParams.get('state')!)}`,
          headers: { cookie: stateCookieB },
        });
        expect(cbB.statusCode).toBe(302);
        expect(String(cbB.headers.location)).toContain('auth_error=unmapped_group');
        expect(String(cbB.headers.location)).toContain(encodeURIComponent('unmapped.user@enterprise.example'));

        // 4. Switch unmappedUserPolicy='jit_default_team' -> unmapped user JIT-provisioned as developer in defaultTeamId!
        const switchToJit = await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/config',
          headers: { cookie: adminCookie },
          payload: { unmappedUserPolicy: 'jit_default_team', defaultTeamId: 'team-early-adopters' },
        });
        expect(switchToJit.statusCode).toBe(200);

        const startC = await app.inject({ method: 'GET', url: '/api/v1/auth/oidc/start' });
        const authUrlC = new URL(String(startC.headers.location));
        const stateCookieC = getSetCookieList(startC.headers['set-cookie'])[0].split(';')[0];
        nextIdTokenSpec = {
          sub: 'oidc-sub-unmapped-1',
          email: 'unmapped.user@enterprise.example',
          name: 'Unmapped User',
          groups: ['random-non-ai-group'],
          nonce: authUrlC.searchParams.get('nonce')!,
        };

        const cbC = await app.inject({
          method: 'GET',
          url: `/api/v1/auth/oidc/callback?code=auth-code-c&state=${encodeURIComponent(authUrlC.searchParams.get('state')!)}`,
          headers: { cookie: stateCookieC },
        });
        expect(cbC.statusCode).toBe(302);
        expect(cbC.headers.location).toBe('/');
        const sessionCookieC =
          getSetCookieList(cbC.headers['set-cookie'])
            .find((c) => c.startsWith('agy_session='))
            ?.split(';')[0] ?? '';
        const whoC = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: { cookie: sessionCookieC },
        });
        expect(whoC.statusCode).toBe(200);
        expect(whoC.json().user.role).toBe('developer');
        expect(whoC.json().user.teamId).toBe('team-early-adopters');

        // 5. IdP ?error= callback redirects cleanly
        const errCb = await app.inject({
          method: 'GET',
          url: '/api/v1/auth/oidc/callback?error=access_denied',
        });
        expect(errCb.statusCode).toBe(302);
        expect(errCb.headers.location).toBe('/?auth_error=idp_error');
      } finally {
        await app.close();
      }
    });

    it('authorizes allowlisted IAP service accounts as org_admin while strictly denying unmapped IAP users', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-iap-sa-allowlist-'));
      tempDirs.push(dir);
      const syncSa = 'agy-idp-sync-sa-prod@demo-ai-project.iam.gserviceaccount.com';
      const adminEmail = 'admin@company.example.com';

      const { app } = await buildApp({
        nodeEnv: 'production',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'iap-sa.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'gcp_identity',
        idpProvider: 'gcp_cloud_identity',
        seedMode: 'bootstrap',
        trustIapHeaders: true,
        requireIapJwtAssertion: false,
        bootstrapAdminEmail: adminEmail,
        oidcAllowedServiceAccounts: [syncSa],
        sessionSecret: 'test-session-secret-0123456789abcdef',
        brokerSigningPrivateKeyPem: TEST_BROKER_SIGNING_KEY_PEM,
        webDistDir: path.join(dir, 'no-web'),
      });

      try {
        // 1. Allowlisted SA via IAP headers (Authorization stripped by Cloud Run IAP)
        const saHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${syncSa}`,
          'x-goog-authenticated-user-id': 'accounts.google.com:111222333444',
        };
        const saWhoami = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: saHeaders,
        });
        expect(saWhoami.statusCode).toBe(200);
        expect(saWhoami.json()).toMatchObject({
          authenticated: true,
          authSource: 'iap',
          email: syncSa,
          onboardingCompleted: false,
          user: { role: 'org_admin', status: 'active', email: syncSa },
        });

        const saHierarchy = await app.inject({
          method: 'GET',
          url: '/api/v1/hierarchy',
          headers: saHeaders,
        });
        expect(saHierarchy.statusCode).toBe(200);

        // 2. Bootstrapped org_admin via IAP headers
        const adminHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${adminEmail}`,
          'x-goog-authenticated-user-id': 'accounts.google.com:999888777666',
        };
        const adminWhoami = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/whoami',
          headers: adminHeaders,
        });
        expect(adminWhoami.statusCode).toBe(200);
        expect(adminWhoami.json()).toMatchObject({
          authenticated: true,
          authSource: 'iap',
          email: adminEmail,
          onboardingCompleted: false,
          user: { role: 'org_admin', status: 'active', email: adminEmail },
        });

        // 3. Unmapped non-allowlisted IAP caller is strictly rejected (UNMAPPED_IDP_GROUP)
        const unmappedHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:stranger@company.example.com',
          'x-goog-authenticated-user-id': 'accounts.google.com:555666777888',
        };
        const unmappedHierarchy = await app.inject({
          method: 'GET',
          url: '/api/v1/hierarchy',
          headers: unmappedHeaders,
        });
        expect(unmappedHierarchy.statusCode).toBe(403);
        expect(unmappedHierarchy.json().code).toBe('UNMAPPED_IDP_GROUP');
      } finally {
        await app.close();
      }
    });

    it('reports honest jit_claims_only with Groups Reader SA instructions when Cloud Identity returns 0 visible groups', async () => {
      const saEmail = 'agy-control-plane-sa-prod@demo-ai-project.iam.gserviceaccount.com';
      const emptyGroupsFetch = vi.fn(async () => {
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as FetchImpl;

      const syncService = new IdpDirectorySyncService(
        {
          nodeEnv: 'production',
          oidcClientId: '',
          oidcClientSecret: '',
          gcpDirectoryCustomerId: 'C01234567',
        },
        {
          fetchImpl: emptyGroupsFetch,
          metadataTokenFetcher: async () => 'fake-cloud-identity-token',
          saEmailFetcher: async () => saEmail,
        },
      );

      const res = await syncService.discoverGroups({
        activeProvider: 'gcp_cloud_identity',
        entraTenantId: '',
        entraClientId: '',
        entraIssuerUrl: '',
        gcpClientId: '',
        gcpDomain: 'company.example.com',
        gcpCustomerId: 'C01234567',
        oidcIssuerUrl: '',
        oidcClientId: '',
        oidcGroupsClaim: 'groups',
        unmappedUserPolicy: 'deny',
        defaultTeamId: 'team-early-adopters',
        allowLocalSelfRegistration: false,
        bootstrapAdminRetired: false,
        syncIntervalMinutes: 15,
        lastSyncAt: null,
        autoOffboardEnabled: true,
        updatedAt: '2026-12-13T00:00:00.000Z',
      });

      expect(res.syncMode).toBe('jit_claims_only');
      expect(res.groups).toEqual([]);
      expect(res.serviceAccountEmail).toBe(saEmail);
      expect(res.warning).toContain('0 visible groups');
      expect(res.actionRequired).toContain('Groups Reader');
      expect(res.actionRequired).toContain(saEmail);
    });
  });

  describe('Gemini 4 Catalog Migration, Live Gateway Proxy, BigQuery Traces & Redis Alerts', () => {
    it('automatically prunes DEPRECATED_LEGACY_MODEL_IDS, preserves custom models, refreshes stale canonical pricing, and migrates legacy budget downgrade maps on bootstrap', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-legacy-prune-'));
      tempDirs.push(dir);
      const dbFile = path.join(dir, 'migrate.db');

      // Seed an existing production DB with legacy models, stale pricing, a custom admin model, and legacy downgradeMap
      const first = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        for (const legacyId of DEPRECATED_LEGACY_MODEL_IDS) {
          await first.services.repo.createModel({
            modelId: legacyId,
            displayName: `Legacy ${legacyId}`,
            provider: legacyId.startsWith('gpt') ? 'openai' : 'google',
            tier: 'flash',
            enabled: true,
            inputUsdPer1m: 0.3,
            outputUsdPer1m: 2.5,
            downgradeTargetModelId: null,
          });
        }
        await first.services.repo.createModel({
          modelId: 'custom-corp-finetune-v1',
          displayName: 'Custom Corp Fine-Tune v1',
          provider: 'google',
          tier: 'pro',
          enabled: true,
          inputUsdPer1m: 1.75,
          outputUsdPer1m: 8.5,
          downgradeTargetModelId: 'gemini-4-hydrogen',
        });
        await first.services.repo.createModel({
          modelId: 'claude-opus-5-5',
          displayName: 'Claude Opus 5.5',
          provider: 'anthropic',
          tier: 'frontier',
          enabled: true,
          inputUsdPer1m: 15.0,
          outputUsdPer1m: 75.0,
          cachedInputUsdPer1m: 1.5,
          downgradeTargetModelId: 'gemini-3.8-flash',
        });
        await first.services.repo.upsertBudgetPolicy('org', 'org-enterprise', {
          monthlyUsdLimit: 5000,
          downgradeMap: {
            'claude-opus-5-5': 'gemini-3.8-flash',
            'gemini-2.5-pro': 'gemini-2.5-flash',
          },
        });
      } finally {
        await first.app.close();
      }

      // Reboot in bootstrap mode -> legacy models pruned, custom model kept, stale pricing & policy migrated!
      const second = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: dbFile,
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
        webDistDir: path.join(dir, 'no-web'),
      });
      try {
        const models = (await second.app.inject({ method: 'GET', url: '/api/v1/models' })).json()
          .models as Array<{
          modelId: string;
          inputUsdPer1m: number;
          outputUsdPer1m: number;
          downgradeTargetModelId: string | null;
        }>;
        const ids = models.map((m) => m.modelId);
        expect(models).toHaveLength(7); // 5 canonical 1P Gemini + 1 pre-existing claude-opus-5-5 + 1 custom admin model
        for (const legacyId of DEPRECATED_LEGACY_MODEL_IDS) {
          expect(ids).not.toContain(legacyId);
        }
        expect(ids).toContain('custom-corp-finetune-v1');

        const opus = models.find((m) => m.modelId === 'claude-opus-5-5')!;
        expect(opus.inputUsdPer1m).toBe(4.0);
        expect(opus.outputUsdPer1m).toBe(20.0);
        expect(opus.downgradeTargetModelId).toBe('gemini-4-hydrogen');

        const orgPolicy = await second.services.repo.getBudgetPolicy('org', 'org-enterprise');
        expect(orgPolicy?.downgradeMap['claude-opus-5-5']).toBe('gemini-4-hydrogen');
        expect(orgPolicy?.downgradeMap['gemini-4-neon']).toBe('gemini-4-hydrogen');
        expect(orgPolicy?.downgradeMap['gemini-2.5-pro']).toBeUndefined();
      } finally {
        await second.app.close();
      }
    });

    it('proxies POST /api/v1/models/:modelId/test to remote LiteLLM Gateway and always cleans up temporary 5m virtual keys', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-model-live-test-'));
      tempDirs.push(dir);
      const deletedHashes: string[] = [];
      const capturedMaxTokens: number[] = [];
      let failNextGenAi = false;

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const headers = (init?.headers ?? {}) as Record<string, string>;

        if (url.endsWith('/key/generate')) {
          return new Response(
            JSON.stringify({
              key: 'sk-temp-model-probe-key-12345',
              token: 'hash-temp-probe-001',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }

        if (url.endsWith('/key/delete')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] };
          deletedHashes.push(...(parsed.keys ?? []));
          return new Response(JSON.stringify({ deleted_keys: parsed.keys ?? [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }

        if (url.includes('/v1beta/models/gemini-4-neon:generateContent')) {
          expect(headers.Authorization).toBe('Bearer sk-temp-model-probe-key-12345');
          const reqJson = JSON.parse(String(init?.body ?? '{}')) as {
            generationConfig?: { maxOutputTokens?: number };
          };
          if (typeof reqJson.generationConfig?.maxOutputTokens === 'number') {
            capturedMaxTokens.push(reqJson.generationConfig.maxOutputTokens);
          }
          if (failNextGenAi) {
            return new Response(
              JSON.stringify({ detail: 'Enterprise AI budget exhausted at scope user_monthly' }),
              {
                status: 429,
                headers: {
                  'Content-Type': 'application/json',
                  'X-AGY-Budget-Action': 'blocked',
                },
              },
            );
          }
          return new Response(
            JSON.stringify({
              candidates: [
                { content: { parts: [{ text: 'OK — live Gemini 4 Neon response.' }] } },
              ],
              usageMetadata: {
                promptTokenCount: 200,
                cachedContentTokenCount: 50,
                candidatesTokenCount: 40,
                thoughtsTokenCount: 10,
              },
              modelVersion: 'gemini-4-neon',
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-AGY-Budget-Action': 'allowed',
                'X-AGY-Served-Model': 'gemini-4-neon',
                'X-AGY-Model-Armor-Verdict': 'PASS',
              },
            },
          );
        }

        throw new Error(`Unexpected LiteLLM URL: ${url}`);
      }) as unknown as FetchImpl;

      const remoteConfig = loadConfig({
        litellmInternalUrl: 'https://agy-litellm-gateway.example.run.app',
        litellmMasterKey: 'sk-master-test',
        litellmIamAudience: '',
      });
      const litellmClient = new LiteLlmClient(remoteConfig, { fetchImpl: mockFetch });

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'live-test.db'),
          redisUrl: '',
          litellmInternalUrl: remoteConfig.litellmInternalUrl,
          litellmMasterKey: remoteConfig.litellmMasterKey,
          seedMode: 'bootstrap',
          authMode: 'dev_open',
          bootstrapAdminEmail: 'admin@company.example.com',
          webDistDir: path.join(dir, 'no-web'),
        },
        { litellmClient },
      );

      try {
        // Capabilities advertise liveGatewayConnected: true
        const caps = OpsCapabilitiesSchema.parse(
          (await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })).json(),
        );
        expect(caps.liveGatewayConnected).toBe(true);

        // 1. Successful live Vertex AI probe via LiteLLM Gateway
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/models/gemini-4-neon/test',
          payload: { prompt: 'Say OK' },
        });
        expect(res.statusCode).toBe(200);
        const body = ModelLiveTestResponseSchema.parse(res.json());
        expect(body.ok).toBe(true);
        expect(body.executionMode).toBe('live_gateway');
        expect(body.servedModel).toBe('gemini-4-neon');
        expect(body.responseText).toBe('OK — live Gemini 4 Neon response.');
        expect(body.budgetAction).toBe('ALLOW');
        expect(body.modelArmorVerdict).toBe('PASS');
        expect(body.usage.inputTokens).toBe(200);
        expect(body.usage.cachedInputTokens).toBe(50);
        expect(body.usage.outputTokens).toBe(40);
        expect(body.usage.thinkingTokens).toBe(10);
        expect(body.usage.costMicroUsd).toBeGreaterThan(0);
        expect(capturedMaxTokens[0]).toBe(1024);
        expect(deletedHashes).toEqual(['hash-temp-probe-001']);

        // 2. Non-2xx (429) probe STILL revokes temporary key in finally
        failNextGenAi = true;
        const res429 = await app.inject({
          method: 'POST',
          url: '/api/v1/models/gemini-4-neon/test',
          payload: { prompt: 'Say OK' },
        });
        expect(res429.statusCode).toBe(200);
        const body429 = ModelLiveTestResponseSchema.parse(res429.json());
        expect(body429.ok).toBe(false);
        expect(body429.httpStatus).toBe(429);
        expect(body429.budgetAction).toBe('BLOCK');
        expect(deletedHashes).toEqual(['hash-temp-probe-001', 'hash-temp-probe-001']);
      } finally {
        await app.close();
      }
    });

    it('proxies POST /api/v1/gateway/simulate to live LiteLLM Gateway for authenticated Ops users even when enableGatewaySimulator=false while blocking mock headers & developers', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-sim-proxy-'));
      tempDirs.push(dir);
      const deletedHashes: string[] = [];

      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (url.endsWith('/key/generate')) {
          return new Response(
            JSON.stringify({
              key: 'sk-temp-sim-proxy-key',
              token: 'hash-temp-sim-001',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/key/delete')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { keys?: string[] };
          deletedHashes.push(...(parsed.keys ?? []));
          return new Response(JSON.stringify({ deleted_keys: parsed.keys ?? [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/v1beta/models/gemini-4-carbon:generateContent')) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [{ text: 'Real Vertex AI output after 90% downgrade to Hydrogen.' }],
                  },
                },
              ],
              usageMetadata: {
                promptTokenCount: 500,
                cachedContentTokenCount: 100,
                candidatesTokenCount: 80,
                thoughtsTokenCount: 0,
              },
              modelVersion: 'gemini-4-hydrogen',
            }),
            {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'X-AGY-Budget-Action': 'downgraded',
                'X-AGY-Requested-Model': 'gemini-4-carbon',
                'X-AGY-Served-Model': 'gemini-4-hydrogen',
                'X-AGY-Triggered-Scope': 'user_monthly',
                'X-AGY-Model-Armor-Verdict': 'MASKED',
                'X-AGY-Model-Armor-Findings': 'US_SOCIAL_SECURITY_NUMBER',
                'X-AGY-Request-Id': 'req-live-gw-1',
                'X-AGY-Trace-Id': 'tr-live-gw-1',
              },
            },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as FetchImpl;

      const remoteConfig = loadConfig({
        litellmInternalUrl: 'https://agy-litellm-gateway.example.run.app',
        litellmMasterKey: 'sk-master-test',
        litellmIamAudience: '',
      });
      const litellmClient = new LiteLlmClient(remoteConfig, { fetchImpl: mockFetch });

      const { app, services } = await buildApp(
        {
          nodeEnv: 'production',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'live-sim.db'),
          redisUrl: '',
          litellmInternalUrl: remoteConfig.litellmInternalUrl,
          litellmMasterKey: remoteConfig.litellmMasterKey,
          seedMode: 'bootstrap',
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          requireIapJwtAssertion: false,
          controlPlaneHost: 'https://ai-portal.corp.internal',
          enableGatewaySimulator: false,
          bootstrapAdminEmail: 'admin@company.example.com',
          sessionSecret: 'test-session-secret-for-prod-sim-12345',
          brokerSigningPrivateKeyPem: TEST_BROKER_SIGNING_KEY_PEM,
          webDistDir: path.join(dir, 'no-web'),
        },
        { litellmClient },
      );

      try {
        const admin = (await services.repo.getUserByEmail('admin@company.example.com'))!;
        const dev = await services.repo.createUser({
          email: 'dev@company.example.com',
          displayName: 'Dev User',
          orgId: admin.orgId,
          buId: admin.buId,
          teamId: admin.teamId,
          role: 'developer',
          status: 'active',
        });

        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:admin@company.example.com',
          origin: 'https://ai-portal.corp.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:dev@company.example.com',
          origin: 'https://ai-portal.corp.internal',
        };

        // 1. Authenticated org_admin runs REAL live gateway test via POST /api/v1/gateway/simulate
        const simRes = await app.inject({
          method: 'POST',
          url: '/api/v1/gateway/simulate',
          headers: adminHeaders,
          payload: {
            userId: admin.userId,
            modelId: 'gemini-4-carbon',
            prompt: 'Test real gateway call with SSN 123-45-6780',
          },
        });
        expect(simRes.statusCode).toBe(200);
        const simBody = GatewaySimulateResultSchema.parse(simRes.json());
        expect(simBody.executionMode).toBe('live_gateway');
        expect(simBody.httpStatus).toBe(200);
        expect(simBody.budgetAction).toBe('DOWNGRADE');
        expect(simBody.wasDowngraded).toBe(true);
        expect(simBody.requestedModel).toBe('gemini-4-carbon');
        expect(simBody.servedModel).toBe('gemini-4-hydrogen');
        expect(simBody.triggeredScope).toBe('user_monthly');
        expect(simBody.modelArmorVerdict).toBe('MASKED');
        expect(simBody.detectedFindings).toEqual(['US_SOCIAL_SECURITY_NUMBER']);
        expect(simBody.responseText).toBe(
          'Real Vertex AI output after 90% downgrade to Hydrogen.',
        );
        expect(simBody.usage.inputTokens).toBe(500);
        expect(simBody.usage.outputTokens).toBe(80);
        expect(simBody.scopes).toHaveLength(5);
        expect(deletedHashes).toEqual(['hash-temp-sim-001']);

        // 2. Developer role is denied on POST /api/v1/gateway/simulate
        const devDenied = await app.inject({
          method: 'POST',
          url: '/api/v1/gateway/simulate',
          headers: devHeaders,
          payload: {
            userId: dev.userId,
            modelId: 'gemini-4-hydrogen',
            prompt: 'Should be forbidden',
          },
        });
        expect(devDenied.statusCode).toBe(403);
        expect(devDenied.json().code).toBe('FORBIDDEN_ROLE');

        // 3. Unauthenticated X-AGY-Simulate-User-Id on /gateway/v1beta/* stays strictly blocked!
        const unauthMock = await app.inject({
          method: 'POST',
          url: '/gateway/v1beta/models/gemini-4-hydrogen:generateContent',
          headers: { 'x-agy-simulate-user-id': admin.userId },
          payload: { prompt: 'Should stay blocked' },
        });
        expect(unauthMock.statusCode).toBe(404);
        expect(unauthMock.json().code).toBe('NOT_FOUND');
      } finally {
        await app.close();
      }
    });

    it('falls back to BigQuery on GET /api/v1/logs/traces/:traceId returning source=bigquery and cloudTraceUrl, and merges + acks live Redis alerts', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bq-trace-redis-alerts-'));
      tempDirs.push(dir);

      const mockBqFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith('http://metadata.google.internal/')) {
          return new Response(JSON.stringify({ access_token: 'bq-tok-trace' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as { query: string };
        if (body.query.includes('ag_audit_prompts.prompt_audit_events')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'event_ts', type: 'STRING' },
                  { name: 'request_id', type: 'STRING' },
                  { name: 'trace_id', type: 'STRING' },
                  { name: 'user_email', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'model_armor_verdict', type: 'STRING' },
                  { name: 'redacted_prompt_json', type: 'STRING' },
                  { name: 'redacted_response_text', type: 'STRING' },
                  { name: 'client_ip_hash', type: 'STRING' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: '2026-12-14T02:00:00.000Z' },
                    { v: 'req-bq-trace-42' },
                    { v: 'tr-bq-trace-42' },
                    { v: 'admin@company.example.com' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'gemini-4-hydrogen' },
                    { v: 'MASKED' },
                    { v: '[{"role":"user","text":"SSN [US_SOCIAL_SECURITY_NUMBER]"}]' },
                    { v: 'Handled safely.' },
                    { v: null },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (body.query.includes('WHERE trace_id = @traceId')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'event_ts', type: 'STRING' },
                  { name: 'request_id', type: 'STRING' },
                  { name: 'trace_id', type: 'STRING' },
                  { name: 'org_id', type: 'STRING' },
                  { name: 'bu_id', type: 'STRING' },
                  { name: 'team_id', type: 'STRING' },
                  { name: 'user_id', type: 'STRING' },
                  { name: 'user_email', type: 'STRING' },
                  { name: 'client_surface', type: 'STRING' },
                  { name: 'requested_model', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'budget_action', type: 'STRING' },
                  { name: 'triggered_scope', type: 'STRING' },
                  { name: 'input_tokens', type: 'INT64' },
                  { name: 'cached_input_tokens', type: 'INT64' },
                  { name: 'output_tokens', type: 'INT64' },
                  { name: 'thinking_tokens', type: 'INT64' },
                  { name: 'estimated_usd', type: 'NUMERIC' },
                  { name: 'latency_ms', type: 'INT64' },
                  { name: 'http_status', type: 'INT64' },
                ],
              },
              rows: [
                {
                  f: [
                    { v: '2026-12-14T02:00:00.000Z' },
                    { v: 'req-bq-trace-42' },
                    { v: 'tr-bq-trace-42' },
                    { v: 'org-enterprise' },
                    { v: 'bu-engineering' },
                    { v: 'team-platform' },
                    { v: 'u-1' },
                    { v: 'admin@company.example.com' },
                    { v: 'antigravity' },
                    { v: 'gemini-4-neon' },
                    { v: 'gemini-4-hydrogen' },
                    { v: 'DOWNGRADE' },
                    { v: 'user_monthly' },
                    { v: '10000' },
                    { v: '2000' },
                    { v: '1500' },
                    { v: '0' },
                    { v: '0.0234' },
                    { v: '740' },
                    { v: '200' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Overview empty fallback queries
        return new Response(
          JSON.stringify({ jobComplete: true, schema: { fields: [] }, rows: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as FetchImpl;

      // In-memory Redis double verifying model/ops sync + live gateway alert merge & ack persistence
      const hashes = new Map<string, Record<string, string>>();
      const lists = new Map<string, string[]>();
      const sets = new Map<string, Set<string>>();
      lists.set('agy:alerts:recent', [
        JSON.stringify({
          alertId: 'alt-gw-live-001',
          eventTs: '2026-12-14T02:05:00.000Z',
          scopeType: 'user_monthly',
          scopeId: 'u-live-1',
          scopeName: 'admin@company.example.com',
          thresholdPct: 90,
          actualPct: 92.5,
          spendUsd: 92.5,
          effectiveLimitUsd: 100,
          requestedModel: 'gemini-4-carbon',
          actionTaken: 'DOWNGRADE',
          userEmail: 'admin@company.example.com',
          acknowledged: false,
        }),
      ]);

      const mockRedis = {
        ping: async () => 'PONG',
        hset: async (key: string, data: Record<string, string>) => {
          hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
          return 1;
        },
        del: async (...keys: string[]) => {
          let count = 0;
          for (const k of keys) {
            if (hashes.delete(k)) count += 1;
          }
          return count;
        },
        mget: async (...keys: string[]) => keys.map(() => null),
        lrange: async (key: string, start: number, stop: number) =>
          (lists.get(key) ?? []).slice(start, stop + 1),
        smembers: async (key: string) => Array.from(sets.get(key) ?? []),
        sadd: async (key: string, member: string) => {
          const s = sets.get(key) ?? new Set<string>();
          s.add(member);
          sets.set(key, s);
          return 1;
        },
        expire: async () => 1,
        pipeline: () => {
          const ops: Array<() => void> = [];
          const pipe = {
            hset: (key: string, data: Record<string, string>) => {
              ops.push(() => {
                hashes.set(key, { ...(hashes.get(key) ?? {}), ...data });
              });
              return pipe;
            },
            del: (key: string) => {
              ops.push(() => {
                hashes.delete(key);
              });
              return pipe;
            },
            exec: async () => {
              for (const fn of ops) fn();
              return ops.map(() => [null, 'OK']);
            },
          };
          return pipe;
        },
        quit: async () => 'OK',
        disconnect: () => {},
      } as unknown as Redis;

      const bqService = new BigQueryTelemetryService(
        {
          bqFinopsTable: 'demo-ai-project.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-ai-project.ag_audit_prompts.prompt_audit_events',
          bqBillingExportTable: '',
        },
        { fetchImpl: mockBqFetch },
      );

      const { app } = await buildApp(
        {
          nodeEnv: 'test',
          logLevel: 'silent',
          databaseUrl: '',
          sqlitePath: path.join(dir, 'bq-trace.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
          bqFinopsTable: 'demo-ai-project.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-ai-project.ag_audit_prompts.prompt_audit_events',
          webDistDir: path.join(dir, 'no-web'),
        },
        { bqTelemetry: bqService, redisClient: mockRedis },
      );

      try {
        // 1. Verify startup synced clean 1P-only canonical Gemini 4 models & ops settings to Redis
        expect(hashes.get('agy:model:gemini-4-hydrogen')?.enabled).toBe('true');
        expect(hashes.get('agy:model:gemini-4-hydrogen')?.input_usd_per_1m).toBe('1.5');
        expect(hashes.get('agy:model:gemini-4-neon')?.enabled).toBe('true');
        expect(hashes.get('agy:model:claude-fable-5-2')).toBeUndefined();
        expect(hashes.get('agy:ops:settings')?.model_armor_mode).toBe('enforce_mask');

        // 2. Verify BigQuery fallback on GET /api/v1/logs/traces/:traceId
        const traceRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/traces/tr-bq-trace-42',
        });
        expect(traceRes.statusCode).toBe(200);
        const trace = traceRes.json() as TraceDetailResponse;
        expect(trace.source).toBe('bigquery_estimated');
        expect(trace.traceId).toBe('tr-bq-trace-42');
        expect(trace.requestId).toBe('req-bq-trace-42');
        expect(trace.totalDurationMs).toBe(740);
        expect(trace.cloudTraceUrl).toBe(
          'https://console.cloud.google.com/traces/explorer;query=trace_id%3Dtr-bq-trace-42?project=demo-ai-project',
        );
        expect(trace.cloudLoggingUrl).toContain('console.cloud.google.com/logs/query');
        expect(trace.spans.map((s) => s.name)).toEqual([
          'agy.gateway.request',
          'agy.model_armor.scan',
          'agy.budget.check',
          'vertex_ai_stream',
        ]);
        expect(trace.spans[1].attributes['model_armor.verdict']).toBe('MASKED');

        // 3. Verify live Redis Gateway alerts merge into /api/v1/logs/alerts & /api/v1/overview
        const alertsBefore = (await app.inject({ method: 'GET', url: '/api/v1/logs/alerts' })).json();
        expect(alertsBefore.alerts).toHaveLength(1);
        expect(alertsBefore.alerts[0].alertId).toBe('alt-gw-live-001');
        expect(alertsBefore.alerts[0].acknowledged).toBe(false);

        const overviewBefore = (await app.inject({ method: 'GET', url: '/api/v1/overview' })).json();
        expect(overviewBefore.recentAlerts.some((a: { alertId: string }) => a.alertId === 'alt-gw-live-001')).toBe(true);

        // 4. Acknowledge live Redis alert -> persists in `agy:alerts:acked`
        const ackRes = await app.inject({
          method: 'POST',
          url: '/api/v1/logs/alerts/alt-gw-live-001/ack',
        });
        expect(ackRes.statusCode).toBe(200);
        expect(ackRes.json().acknowledged).toBe(true);
        expect(sets.get('agy:alerts:acked')?.has('alt-gw-live-001')).toBe(true);

        const alertsAfter = (await app.inject({ method: 'GET', url: '/api/v1/logs/alerts' })).json();
        expect(alertsAfter.alerts[0].acknowledged).toBe(true);
      } finally {
        await app.close();
      }
    });

    it('enforces strict GET RBAC for developers (BUG-01), team_manager scope isolation (BUG-02), and user_daily top-up unlock in Redis (BUG-03)', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-rbac-daily-topup-'));
      tempDirs.push(dir);

      const hashes = new Map<string, Record<string, string>>();
      const mockRedis = {
        status: 'ready',
        on: vi.fn(),
        ping: vi.fn(async () => 'PONG'),
        script: vi.fn(async () => 'sha-mock'),
        quit: vi.fn(async () => 'OK'),
        disconnect: vi.fn(),
        hset: vi.fn(async (key: string, fields: Record<string, string>) => {
          hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
          return Object.keys(fields).length;
        }),
        del: vi.fn(async (key: string) => {
          hashes.delete(key);
          return 1;
        }),
        pipeline: vi.fn(() => {
          const ops: Array<() => void> = [];
          const pipe = {
            hset: (key: string, fields: Record<string, string>) => {
              ops.push(() => {
                hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
              });
              return pipe;
            },
            del: (key: string) => {
              ops.push(() => {
                hashes.delete(key);
              });
              return pipe;
            },
            set: () => pipe,
            exec: async () => {
              for (const fn of ops) fn();
              return ops.map(() => [null, 'OK']);
            },
          };
          return pipe;
        }),
        mget: vi.fn(async (...keys: string[]) => keys.map(() => null)),
        lrange: vi.fn(async () => []),
        smembers: vi.fn(async () => []),
      } as unknown as Redis;

      const { app, services } = await buildApp(
        {
          sqlitePath: path.join(dir, 'rbac-topup.db'),
          redisUrl: '',
          litellmInternalUrl: '',
          seedMode: 'bootstrap',
          authMode: 'gcp_identity',
          trustIapHeaders: true,
          bootstrapAdminEmail: 'admin@company.example.com',
          webDistDir: path.join(dir, 'no-web'),
        },
        { redisClient: mockRedis },
      );

      try {
        const adminHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:admin@company.example.com' };

        // Create a developer in team-platform, a team_manager in team-product, and a developer in team-product
        const devPlat = await services.repo.createUser({
          email: 'dev-plat@company.example.com',
          displayName: 'Dev Platform',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-platform',
          role: 'developer',
          status: 'active',
          idpProvider: 'gcp_cloud_identity',
        });
        await services.repo.upsertBudgetPolicy('user', devPlat.userId, {
          monthlyUsdLimit: 100,
          dailyUsdLimit: 10,
          updatedBy: 'test',
        });

        const mgrProd = await services.repo.createUser({
          email: 'mgr-prod@company.example.com',
          displayName: 'Mgr Product',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-product',
          role: 'team_manager',
          status: 'active',
          idpProvider: 'gcp_cloud_identity',
        });
        await services.repo.upsertBudgetPolicy('user', mgrProd.userId, {
          monthlyUsdLimit: 150,
          dailyUsdLimit: 10,
          updatedBy: 'test',
        });

        const devProd = await services.repo.createUser({
          email: 'dev-prod@company.example.com',
          displayName: 'Dev Product',
          orgId: 'org-enterprise',
          buId: 'bu-engineering',
          teamId: 'team-product',
          role: 'developer',
          status: 'active',
          idpProvider: 'gcp_cloud_identity',
        });
        await services.repo.upsertBudgetPolicy('user', devProd.userId, {
          monthlyUsdLimit: 100,
          dailyUsdLimit: 0.1,
          updatedBy: 'test',
        });

        const devPlatHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:dev-plat@company.example.com' };
        const mgrProdHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:mgr-prod@company.example.com' };

        // BUG-01: developer is blocked (HTTP 403) from org-wide GET endpoints & webhook settings
        for (const restrictedPath of [
          '/api/v1/overview',
          '/api/v1/hierarchy',
          '/api/v1/logs/finops',
          '/api/v1/logs/alerts',
          '/api/v1/logs/traces/tr-123',
          '/api/v1/logs/soc',
          '/api/v1/ops/settings',
        ]) {
          const res = await app.inject({ method: 'GET', url: restrictedPath, headers: devPlatHeaders });
          expect(res.statusCode).toBe(403);
          expect(res.json().code).toBe('FORBIDDEN_ROLE');
        }

        // BUG-01: developer CAN load user-scoped /api/v1/portal/me with gateway/control-plane host URLs
        const meRes = await app.inject({ method: 'GET', url: '/api/v1/portal/me', headers: devPlatHeaders });
        expect(meRes.statusCode).toBe(200);
        const meBody = meRes.json();
        expect(meBody.user.userId).toBe(devPlat.userId);
        expect(typeof meBody.gatewayPublicHost).toBe('string');
        expect(typeof meBody.controlPlaneHost).toBe('string');

        // BUG-02: team_manager in team-product CANNOT modify org, bu, other team, or other team's user budget
        const budgetBody = {
          monthlyUsdLimit: 9999,
          dailyUsdLimit: null,
          alertPct1: 70,
          alertPct2: 85,
          downgradePct: 90,
          hardStopPct: 100,
          updatedBy: 'mgr-prod',
        };
        for (const forbiddenBudgetUrl of [
          '/api/v1/budgets/org/org-enterprise',
          '/api/v1/budgets/bu/bu-engineering',
          '/api/v1/budgets/team/team-platform',
          `/api/v1/budgets/user/${devPlat.userId}`,
        ]) {
          const res = await app.inject({
            method: 'PUT',
            url: forbiddenBudgetUrl,
            headers: mgrProdHeaders,
            payload: budgetBody,
          });
          expect(res.statusCode).toBe(403);
          expect(res.json().code).toBe('FORBIDDEN_TEAM_SCOPE');
        }

        // BUG-02: team_manager CAN modify own team & own team member budgets
        const ownTeamBudget = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/user/${devProd.userId}`,
          headers: mgrProdHeaders,
          payload: { ...budgetBody, monthlyUsdLimit: 120, dailyUsdLimit: 0.1 },
        });
        expect(ownTeamBudget.statusCode).toBe(200);

        // BUG-02: team_manager CANNOT approve a top-up for a user in another team (team-platform)
        const otherTopupRes = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: devPlatHeaders,
          payload: {
            scopeType: 'user',
            scopeId: devPlat.userId,
            requestedUsd: 20,
            durationDays: 7,
            justification: 'Platform dev top-up request',
          },
        });
        expect(otherTopupRes.statusCode).toBe(201);
        const otherTopupId = otherTopupRes.json().requestId as string;

        const crossTeamDecide = await app.inject({
          method: 'POST',
          url: `/api/v1/topups/${otherTopupId}/decide`,
          headers: mgrProdHeaders,
          payload: { decision: 'approved' },
        });
        expect(crossTeamDecide.statusCode).toBe(403);
        expect(crossTeamDecide.json().code).toBe('FORBIDDEN_TEAM_SCOPE');

        // BUG-03: devProd requests own top-up & team_manager approves -> propagates topup_micro_usd to agy:policy:user_daily:<id>
        const devProdHeaders = { 'x-goog-authenticated-user-email': 'accounts.google.com:dev-prod@company.example.com' };
        const ownTopupRes = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: devProdHeaders,
          payload: {
            requesterUserId: devProd.userId,
            scopeType: 'user',
            scopeId: devProd.userId,
            requestedUsd: 25,
            durationDays: 7,
            justification: 'Unlock daily runaway cap',
          },
        });
        expect(ownTopupRes.statusCode).toBe(201);
        const ownTopupId = ownTopupRes.json().requestId as string;

        const ownDecide = await app.inject({
          method: 'POST',
          url: `/api/v1/topups/${ownTopupId}/decide`,
          headers: mgrProdHeaders,
          payload: { decision: 'approved', decisionNote: 'Approved by own team manager' },
        });
        expect(ownDecide.statusCode).toBe(200);

        // Verify BOTH monthly AND user_daily Redis hashes received the +$25 top-up!
        expect(hashes.get(`agy:policy:user:${devProd.userId}`)?.topup_micro_usd).toBe('25000000');
        expect(hashes.get(`agy:policy:user_daily:${devProd.userId}`)?.topup_micro_usd).toBe('25000000');
        expect(Number(hashes.get(`agy:policy:user_daily:${devProd.userId}`)?.topup_expires_epoch)).toBeGreaterThan(0);

        // Developer GET /api/v1/topups only returns their own requests (not devProd's!)
        const devTopupsList = await app.inject({ method: 'GET', url: '/api/v1/topups', headers: devPlatHeaders });
        expect(devTopupsList.statusCode).toBe(200);
        const devTopups = devTopupsList.json().topups as Array<{ requesterUserId: string }>;
        expect(devTopups.length).toBe(1);
        expect(devTopups.every((t) => t.requesterUserId === devPlat.userId)).toBe(true);
      } finally {
        await app.close();
      }
    });
  });

  describe('FinOps Token Analytics, 4-Way Cost Separation & LiteLLM Native Sync', () => {
    it('computes exact 4-way token costs (input, cached, output, thinking) and 90% auto-downgrade savings', () => {
      const bd = computeCostBreakdown({
        modelId: 'gemini-4-neon',
        inputTokens: 1_000_000, // 400k cached + 600k uncached
        cachedTokens: 400_000,
        outputTokens: 200_000,
        thinkingTokens: 100_000,
      });

      expect(bd.billableInputTokens).toBe(600_000);
      expect(bd.cachedInputTokens).toBe(400_000);
      expect(bd.outputTokens).toBe(200_000);
      expect(bd.thinkingTokens).toBe(100_000);
      // gemini-4-neon: $3/1M input, $0.15/1M cached, $15/1M output/thinking
      expect(bd.inputCostUsd).toBeCloseTo(1.8, 5);
      expect(bd.cachedInputCostUsd).toBeCloseTo(0.06, 5);
      expect(bd.outputCostUsd).toBeCloseTo(3.0, 5);
      expect(bd.thinkingCostUsd).toBeCloseTo(1.5, 5);
      expect(
        bd.inputCostUsd + bd.cachedInputCostUsd + bd.outputCostUsd + bd.thinkingCostUsd,
      ).toBeCloseTo(bd.costUsd, 5);
      // Cache savings = 400k * ($3.00 - $0.15) / 1M = $1.14
      expect(bd.cacheSavingsUsd).toBeCloseTo(1.14, 5);

      const savedMicro = computeDowngradeSavingsMicroUsd({
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-hydrogen',
        inputTokens: 1_000_000,
        cachedTokens: 400_000,
        outputTokens: 200_000,
        thinkingTokens: 100_000,
      });
      // gemini-4-hydrogen is exactly half the rate of gemini-4-neon across all 4 components ($3.18 vs $6.36)
      expect(savedMicro / 1_000_000).toBeCloseTo(3.18, 4);
    });

    it('syncs LiteLLM OSS teams (/team/update -> /team/new), updates key limits, and forwards native rate limits + tags on /key/generate', async () => {
      const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
      const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ url, method, body });

        if (url.endsWith('/team/update')) {
          return new Response(JSON.stringify({ detail: "Team doesn't exist" }), { status: 404 });
        }
        if (url.endsWith('/team/new')) {
          return new Response(JSON.stringify({ team_id: 'team-platform' }), { status: 200 });
        }
        if (url.endsWith('/key/update')) {
          return new Response(JSON.stringify({ key: 'hash-123' }), { status: 200 });
        }
        if (url.endsWith('/key/generate')) {
          return new Response(
            JSON.stringify({ key: 'sk-litellm-native-limits-1234', token: 'hash-native' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.endsWith('/team/list')) {
          return new Response(JSON.stringify([{ team_id: 'team-platform' }]), { status: 200 });
        }
        if (url.includes('/user/daily/activity/aggregated')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  date: '2026-12-14',
                  metrics: {
                    spend: 1.25,
                    prompt_tokens: 10000,
                    completion_tokens: 2500,
                    cache_read_input_tokens: 4000,
                    prompt_caching_savings_spend: 0.08,
                    api_requests: 12,
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as unknown as FetchImpl;

      const client = new LiteLlmClient(
        loadConfig({
          litellmInternalUrl: 'http://litellm:4000',
          litellmMasterKey: 'sk-master',
        }),
        { fetchImpl: mockFetch },
      );

      const synced = await client.syncTeam({
        teamId: 'team-platform',
        teamAlias: 'Platform Engineering',
        orgId: 'org-acme',
        buId: 'bu-eng',
        costCenter: 'CC-4001',
        tpmLimit: 250_000,
        rpmLimit: 120,
        maxParallelRequests: 10,
      });
      expect(synced).toEqual({ synced: true, litellmTeamId: 'team-platform' });

      await client.updateKeyLimits({
        keyHash: 'hash-123',
        litellmTeamId: 'team-platform',
        tpmLimit: 100_000,
        rpmLimit: 30,
        maxParallelRequests: 4,
      });

      const gen = await client.generateKey({
        user: TEST_USER,
        alias: 'native-test',
        authPhase: 'phase1_portal',
        durationSeconds: 3600,
        litellmTeamId: 'team-platform',
        tpmLimit: 100_000,
        rpmLimit: 30,
        maxParallelRequests: 4,
      });
      expect(gen.keyHash).toBe('hash-native');

      const summary = await client.getNativeActivitySummary('2026-12-01', '2026-12-14');
      expect(summary.connected).toBe(true);
      expect(summary.syncedTeamsCount).toBe(1);
      expect(summary.litellmSpendUsd).toBe(1.25);
      expect(summary.litellmCacheReadTokens).toBe(4000);
      expect(summary.litellmRequests).toBe(12);

      const teamNewCall = calls.find((c) => c.url.endsWith('/team/new'));
      expect(teamNewCall?.body).toMatchObject({
        team_id: 'team-platform',
        tpm_limit: 250_000,
        rpm_limit: 120,
        max_parallel_requests: 10,
      });

      const keyGenCall = calls.find((c) => c.url.endsWith('/key/generate'));
      expect(keyGenCall?.body).toMatchObject({
        team_id: 'team-platform',
        tpm_limit: 100_000,
        rpm_limit: 30,
        max_parallel_requests: 4,
      });
      // LiteLLM OSS rejects `tags` with HTTP 403 (Enterprise-only); verify we never send it
      expect(keyGenCall?.body?.tags).toBeUndefined();
    });

    it('serves scope-filtered /api/v1/analytics/usage with 4-way pricing, downgrade ROI, anomaly detection, policy rate-limit round-trip, and strict RBAC', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-finops-analytics-'));
      tempDirs.push(tmpDir);
      const sqlitePath = path.join(tmpDir, 'control-plane.db');

      const { app, services } = await buildApp({
        sqlitePath,
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@company.example.com',
        webDistDir: path.join(tmpDir, 'no-web'),
      });

      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:admin@company.example.com',
        };
        const treeRes = await app.inject({ method: 'GET', url: '/api/v1/hierarchy', headers: adminHeaders });
        expect(treeRes.statusCode).toBe(200);
        const org = treeRes.json().organizations[0];
        const bu = org.businessUnits[0];
        const teamPlat = bu.teams.find((t: { teamId: string }) => t.teamId === 'team-platform') ?? bu.teams[0];
        const teamProd = bu.teams.find((t: { teamId: string }) => t.teamId === 'team-product') ?? bu.teams[1];

        const createUser = async (
          email: string,
          displayName: string,
          teamId: string,
          role: 'developer' | 'team_manager' | 'finops_viewer',
        ) => {
          const user = await services.repo.createUser({
            email,
            displayName,
            orgId: org.orgId,
            buId: bu.buId,
            teamId,
            role,
            status: 'active',
            idpProvider: 'gcp_cloud_identity',
          });
          await services.repo.upsertBudgetPolicy('user', user.userId, {
            monthlyUsdLimit: 100,
            dailyUsdLimit: 25,
            updatedBy: 'test',
          });
          return user;
        };

        const devPlat = await createUser('dev-plat@company.example.com', 'Dev Plat', teamPlat.teamId, 'developer');
        const mgrProd = await createUser('mgr-prod@company.example.com', 'Mgr Prod', teamProd.teamId, 'team_manager');
        const devProd = await createUser('dev-prod@company.example.com', 'Dev Prod', teamProd.teamId, 'developer');
        await createUser('finops@company.example.com', 'FinOps Viewer', teamPlat.teamId, 'finops_viewer');

        // Persist LiteLLM native TPM/RPM/Parallel limits on team policy and verify round-trip
        const putTeamPolicy = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/team/${teamPlat.teamId}`,
          headers: adminHeaders,
          payload: {
            monthlyUsdLimit: 500,
            dailyUsdLimit: null,
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            tpmLimit: 300_000,
            rpmLimit: 90,
            maxParallelRequests: 12,
          },
        });
        expect(putTeamPolicy.statusCode).toBe(200);
        expect(putTeamPolicy.json().tpmLimit).toBe(300_000);
        expect(putTeamPolicy.json().rpmLimit).toBe(90);
        expect(putTeamPolicy.json().maxParallelRequests).toBe(12);

        // Seed multi-day usage events directly in SQLite so we test 4-way pricing, downgrade ROI, and 2x anomaly detection
        const now = new Date();
        const todayIso = now.toISOString();
        const daysAgoIso = (d: number) =>
          new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - d, 10, 0, 0)).toISOString();

        // Low baseline for past 3 days (~$0.45/day)
        for (const d of [1, 2, 3]) {
          await services.repo.insertFinOpsEvent({
            eventId: `evt-base-${d}`,
            requestId: `req-base-${d}`,
            traceId: `trace-base-${d}`,
            eventTs: daysAgoIso(d),
            orgId: org.orgId,
            buId: bu.buId,
            teamId: teamPlat.teamId,
            userId: devPlat.userId,
            userEmail: devPlat.email,
            clientSurface: 'agy-cli',
            requestedModel: 'gemini-4-hydrogen',
            servedModel: 'gemini-4-hydrogen',
            provider: 'google',
            budgetAction: 'ALLOW',
            triggeredScope: null,
            wasDowngraded: false,
            inputTokens: 100_000,
            cachedInputTokens: 50_000,
            outputTokens: 30_000,
            thinkingTokens: 10_000,
            costMicroUsd: 450_000,
            estimatedUsd: 0.45,
            cacheSavingsUsd: 0.07125,
            latencyMs: 500,
            httpStatus: 200,
          });
        }

        // Today spike: devPlat downgraded call (neon -> hydrogen) + devProd frontier call (carbon)
        await services.repo.insertFinOpsEvent({
          eventId: 'evt-today-downgrade',
          requestId: 'req-today-downgrade',
          traceId: 'trace-today-downgrade',
          eventTs: todayIso,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamPlat.teamId,
          userId: devPlat.userId,
          userEmail: devPlat.email,
          clientSurface: 'agy-cli',
          requestedModel: 'gemini-4-neon',
          servedModel: 'gemini-4-hydrogen',
          provider: 'google',
          budgetAction: 'DOWNGRADE',
          triggeredScope: 'team_monthly',
          wasDowngraded: true,
          inputTokens: 400_000,
          cachedInputTokens: 200_000,
          outputTokens: 100_000,
          thinkingTokens: 50_000,
          costMicroUsd: 1_440_000,
          estimatedUsd: 1.44,
          cacheSavingsUsd: 0.285,
          latencyMs: 620,
          httpStatus: 200,
        });

        await services.repo.insertFinOpsEvent({
          eventId: 'evt-today-prod',
          requestId: 'req-today-prod',
          traceId: 'trace-today-prod',
          eventTs: todayIso,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamProd.teamId,
          userId: devProd.userId,
          userEmail: devProd.email,
          clientSurface: 'vscode',
          requestedModel: 'gemini-4-carbon',
          servedModel: 'gemini-4-carbon',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 250_000,
          cachedInputTokens: 100_000,
          outputTokens: 80_000,
          thinkingTokens: 40_000,
          costMicroUsd: 3_020_000,
          estimatedUsd: 3.02,
          cacheSavingsUsd: 0.38,
          latencyMs: 910,
          httpStatus: 200,
        });

        // 1. Org-wide analytics as finops_viewer
        const finopsHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:finops@company.example.com',
        };
        const orgRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=30d',
          headers: finopsHeaders,
        });
        expect(orgRes.statusCode).toBe(200);
        const orgData = orgRes.json();
        expect(orgData.scope.scopeType).toBe('org');
        expect(orgData.summary.requestCount).toBe(5);
        expect(orgData.summary.downgradedCount).toBe(1);
        expect(orgData.summary.cachedInputTokens).toBe(450_000);
        expect(orgData.summary.thinkingTokens).toBe(120_000);
        expect(orgData.summary.inputCostUsd).toBeGreaterThan(0);
        expect(orgData.summary.cachedInputCostUsd).toBeGreaterThan(0);
        expect(orgData.summary.outputCostUsd).toBeGreaterThan(0);
        expect(orgData.summary.thinkingCostUsd).toBeGreaterThan(0);
        expect(
          orgData.summary.inputCostUsd +
            orgData.summary.cachedInputCostUsd +
            orgData.summary.outputCostUsd +
            orgData.summary.thinkingCostUsd,
        ).toBeCloseTo(orgData.summary.totalUsd, 3);
        expect(orgData.summary.cacheSavingsUsd).toBeGreaterThan(0);
        expect(orgData.summary.downgradeSavingsUsd).toBeGreaterThan(1.0);
        // Today ($4.46) vs rolling 7d baseline (~$0.45) -> anomalyDetected = true!
        expect(orgData.forecast.anomalyDetected).toBe(true);
        expect(orgData.forecast.anomalyRatio).toBeGreaterThanOrEqual(2.0);
        expect(orgData.bySurface.map((s: { clientSurface: string }) => s.clientSurface).sort()).toEqual([
          'agy-cli',
          'vscode',
        ]);

        // 2. Team-scoped query returns persisted TPM/RPM/Parallel limits and member rows
        const teamRes = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=team&scopeId=${teamPlat.teamId}&range=30d`,
          headers: adminHeaders,
        });
        expect(teamRes.statusCode).toBe(200);
        const teamData = teamRes.json();
        expect(teamData.scope.tpmLimit).toBe(300_000);
        expect(teamData.scope.rpmLimit).toBe(90);
        expect(teamData.scope.maxParallelRequests).toBe(12);
        expect(teamData.summary.requestCount).toBe(4);
        expect(teamData.childScopeType).toBe('user');

        // 3. Strict RBAC: developer locked to self
        const devPlatHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:dev-plat@company.example.com',
        };
        const devOwn = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=user&scopeId=${devPlat.userId}&range=30d`,
          headers: devPlatHeaders,
        });
        expect(devOwn.statusCode).toBe(200);
        expect(devOwn.json().summary.requestCount).toBe(4);

        const devOther = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=user&scopeId=${devProd.userId}&range=30d`,
          headers: devPlatHeaders,
        });
        expect(devOther.statusCode).toBe(403);
        expect(devOther.json().code).toBe('FORBIDDEN_USER_SCOPE');

        const devOrg = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=30d',
          headers: devPlatHeaders,
        });
        expect(devOrg.statusCode).toBe(403);

        // 4. Strict RBAC: team_manager locked to own team & own members
        const mgrProdHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:mgr-prod@company.example.com',
        };
        const mgrOwnTeam = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=team&scopeId=${teamProd.teamId}&range=30d`,
          headers: mgrProdHeaders,
        });
        expect(mgrOwnTeam.statusCode).toBe(200);
        expect(mgrOwnTeam.json().summary.requestCount).toBe(1);

        const mgrOwnMember = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=user&scopeId=${devProd.userId}&range=30d`,
          headers: mgrProdHeaders,
        });
        expect(mgrOwnMember.statusCode).toBe(200);

        for (const forbiddenUrl of [
          '/api/v1/analytics/usage?scopeType=org&range=30d',
          `/api/v1/analytics/usage?scopeType=bu&scopeId=${bu.buId}&range=30d`,
          `/api/v1/analytics/usage?scopeType=team&scopeId=${teamPlat.teamId}&range=30d`,
          `/api/v1/analytics/usage?scopeType=user&scopeId=${devPlat.userId}&range=30d`,
        ]) {
          const forbidden = await app.inject({ method: 'GET', url: forbiddenUrl, headers: mgrProdHeaders });
          expect(forbidden.statusCode).toBe(403);
          expect(forbidden.json().code).toBe('FORBIDDEN_TEAM_SCOPE');
        }
      } finally {
        await app.close();
      }
    });

    it('generates schema-valid Direct GCP PAYG & BYOID/WIF MDM configs, exposes gcpProjectId in capabilities, and returns unified portal userConfigJson', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-payg-mdm-'));
      tempDirs.push(tmpDir);

      const { app } = await buildApp({
        sqlitePath: path.join(tmpDir, 'payg-mdm.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@company.example.com',
        bqFinopsTable: 'acme-payg-prod.ag_finops.inference_usage_events',
        webDistDir: path.join(tmpDir, 'no-web'),
      });

      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:admin@company.example.com',
        };

        // 1. Authenticated capabilities exposes resolved gcpProjectId from BQ_FINOPS_TABLE
        //    while unauthenticated calls strip gcpProjectId
        const unauthCapRes = await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' });
        expect(unauthCapRes.statusCode).toBe(200);
        expect(unauthCapRes.json().gcpProjectId).toBeUndefined();

        const capRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/capabilities',
          headers: adminHeaders,
        });
        expect(capRes.statusCode).toBe(200);
        expect(capRes.json().gcpProjectId).toBe('acme-payg-prod');

        // 2. Direct GCP PAYG (Standard Google Cloud / Workspace — no wifProvider)
        const stdPaygo = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-config/direct_paygo?gcpLocation=us',
          headers: adminHeaders,
        });
        expect(stdPaygo.statusCode).toBe(200);
        expect(stdPaygo.json()).toEqual({
          gateway: { enabled: false },
          authControls: {
            disableConsumerLogin: true,
            gcpProjectId: 'acme-payg-prod',
            gcpLocation: 'us',
            licenseType: 'paygo',
          },
        });

        // 3. Direct GCP PAYG (BYOID / WIF locked — prevents wrong-tenant Continue with Google Cloud routing)
        const wifResource = 'locations/global/workforcePools/corp-pool/providers/okta-oidc';
        const wifPaygo = await app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-config/direct_paygo?gcpProjectId=custom-paygo-proj&gcpLocation=global&wifProvider=${encodeURIComponent(wifResource)}`,
          headers: adminHeaders,
        });
        expect(wifPaygo.statusCode).toBe(200);
        expect(wifPaygo.json()).toEqual({
          gateway: { enabled: false },
          authControls: {
            disableConsumerLogin: true,
            wifProvider: wifResource,
            gcpProjectId: 'custom-paygo-proj',
            gcpLocation: 'global',
            licenseType: 'paygo',
          },
        });

        // 4. Rejects malformed WIF provider resource name or invalid location with HTTP 400
        const badWif = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-config/direct_paygo?wifProvider=https://wrong-url.example.com',
          headers: adminHeaders,
        });
        expect(badWif.statusCode).toBe(400);

        const badLoc = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-config/direct_paygo?gcpLocation=asia-southeast1',
          headers: adminHeaders,
        });
        expect(badLoc.statusCode).toBe(400);

        // 5. Developer Portal returns unified userConfigJson for ~/.gemini/config/config.json
        const meRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: adminHeaders,
        });
        expect(meRes.statusCode).toBe(200);
        const parsedUserCfg = JSON.parse(meRes.json().setupSnippets.userConfigJson);
        expect(parsedUserCfg.gateway.enabled).toBe(true);
        expect(parsedUserCfg.gateway.wireProtocol).toBe('genai');
        expect(parsedUserCfg.models.defaultModelId).toBe('gemini-4-hydrogen');
      } finally {
        await app.close();
      }
    });

    it('scales to 1,200+ users with lightweight hierarchy, paginated /api/v1/users, executive overview aggregates, and paginated usage leaderboards', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-scale-1200-'));
      tempDirs.push(tmpDir);

      const { app, services } = await buildApp({
        sqlitePath: path.join(tmpDir, 'scale-1200.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'bootstrap',
        bootstrapAdminEmail: 'admin@scale.example.com',
        webDistDir: path.join(tmpDir, 'no-web'),
      });

      try {
        const orgs = await services.repo.listOrganizations();
        const org = orgs[0]!;
        const bu1 = (await services.repo.listBusinessUnits(org.orgId))[0]!;
        const bu2 = await services.repo.createBusinessUnit({
          orgId: org.orgId,
          buId: 'bu-data-ai',
          name: 'Data & AI Engineering',
          costCenter: 'CC-8800',
          buAdminEmail: 'bu-data@scale.example.com',
        });
        await services.repo.upsertBudgetPolicy('bu', bu2.buId, {
          monthlyUsdLimit: 40_000,
          dailyUsdLimit: null,
          alertPct1: 70,
          alertPct2: 85,
          downgradePct: 90,
          hardStopPct: 100,
          downgradeMap: {},
          resetTimezone: 'UTC',
          updatedBy: 'test',
        });

        const team1 = (await services.repo.listTeams(bu1.buId))[0]!;
        const team2 = await services.repo.createTeam({
          orgId: org.orgId,
          buId: bu1.buId,
          teamId: 'team-core-infra',
          name: 'Core Infrastructure',
          managerEmail: 'mgr-infra@scale.example.com',
        });
        const team3 = await services.repo.createTeam({
          orgId: org.orgId,
          buId: bu2.buId,
          teamId: 'team-ml-platform',
          name: 'ML Platform',
          managerEmail: 'mgr-ml@scale.example.com',
        });
        const team4 = await services.repo.createTeam({
          orgId: org.orgId,
          buId: bu2.buId,
          teamId: 'team-applied-ai',
          name: 'Applied AI',
          managerEmail: 'mgr-applied@scale.example.com',
        });

        for (const tm of [team2, team3, team4]) {
          await services.repo.upsertBudgetPolicy('team', tm.teamId, {
            monthlyUsdLimit: 15_000,
            dailyUsdLimit: null,
            alertPct1: 70,
            alertPct2: 85,
            downgradePct: 90,
            hardStopPct: 100,
            downgradeMap: {},
            resetTimezone: 'UTC',
            updatedBy: 'test',
          });
        }

        // Team manager & developer for RBAC verification
        const mgrInfra = await services.repo.createUser({
          orgId: org.orgId,
          buId: bu1.buId,
          teamId: team2.teamId,
          email: 'mgr-infra@scale.example.com',
          displayName: 'Infra Manager',
          role: 'team_manager',
          idpProvider: 'gcp_cloud_identity',
          status: 'active',
        });

        const teamsPool = [
          { buId: bu1.buId, teamId: team1.teamId },
          { buId: bu1.buId, teamId: team2.teamId },
          { buId: bu2.buId, teamId: team3.teamId },
          { buId: bu2.buId, teamId: team4.teamId },
        ];

        const now = new Date();
        const todayOffice = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 11, 15, 0),
        ).toISOString();
        const todayAfterHours = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 30, 0),
        ).toISOString();
        const prevWindowDay = new Date(
          Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 16, 14, 0, 0),
        ).toISOString();

        // Seed 1,200 engineers in one atomic transaction
        const createdUsers: Array<{ userId: string; email: string; buId: string; teamId: string }> =
          [];
        await services.repo.withTransaction(async () => {
          for (let i = 0; i < 1200; i += 1) {
            const slot = teamsPool[i % teamsPool.length]!;
            const pad = String(i).padStart(4, '0');
            const email = `scale-eng-${pad}@scale.example.com`;
            const u = await services.repo.createUser({
              orgId: org.orgId,
              buId: slot.buId,
              teamId: slot.teamId,
              email,
              displayName: `Scale Engineer ${pad}`,
              role: 'developer',
              idpProvider: 'gcp_cloud_identity',
              status: 'active',
            });
            createdUsers.push({
              userId: u.userId,
              email: u.email,
              buId: slot.buId,
              teamId: slot.teamId,
            });
            await services.repo.upsertBudgetPolicy('user', u.userId, {
              monthlyUsdLimit: 100,
              dailyUsdLimit: 25,
              alertPct1: 70,
              alertPct2: 85,
              downgradePct: 90,
              hardStopPct: 100,
              downgradeMap: {},
              resetTimezone: 'UTC',
              updatedBy: 'test',
            });
          }

          // Record representative FinOps usage across top 40 engineers + previous-period baseline
          for (let i = 0; i < 40; i += 1) {
            const u = createdUsers[i]!;
            const isTop = i < 5;
            const usd = isTop ? 92 + i * 3 : 12 + (i % 7) * 8;
            await services.repo.insertFinOpsEvent({
              eventId: `evt-scale-cur-${i}`,
              requestId: `req-scale-cur-${i}`,
              traceId: `trace-scale-cur-${i}`,
              eventTs: i % 3 === 0 ? todayAfterHours : todayOffice,
              orgId: org.orgId,
              buId: u.buId,
              teamId: u.teamId,
              userId: u.userId,
              userEmail: u.email,
              clientSurface: i % 2 === 0 ? 'agy-cli' : 'vscode',
              requestedModel: isTop ? 'gemini-4-carbon' : 'gemini-4-hydrogen',
              servedModel: isTop ? 'gemini-4-hydrogen' : 'gemini-4-hydrogen',
              provider: 'google',
              budgetAction: isTop ? 'DOWNGRADE' : 'ALLOW',
              triggeredScope: isTop ? 'user_monthly' : null,
              wasDowngraded: isTop,
              inputTokens: 180_000,
              cachedInputTokens: 90_000,
              outputTokens: 25_000,
              thinkingTokens: 10_000,
              costMicroUsd: Math.round(usd * 1_000_000),
              estimatedUsd: usd,
              cacheSavingsUsd: Number((usd * 0.12).toFixed(4)),
              latencyMs: 420,
              httpStatus: 200,
            });

            if (i < 15) {
              await services.repo.insertFinOpsEvent({
                eventId: `evt-scale-prev-${i}`,
                requestId: `req-scale-prev-${i}`,
                traceId: `trace-scale-prev-${i}`,
                eventTs: prevWindowDay,
                orgId: org.orgId,
                buId: u.buId,
                teamId: u.teamId,
                userId: u.userId,
                userEmail: u.email,
                clientSurface: 'agy-cli',
                requestedModel: 'gemini-4-neon',
                servedModel: 'gemini-4-neon',
                provider: 'google',
                budgetAction: 'ALLOW',
                triggeredScope: null,
                wasDowngraded: false,
                inputTokens: 100_000,
                cachedInputTokens: 40_000,
                outputTokens: 15_000,
                thinkingTokens: 0,
                costMicroUsd: 18_000_000,
                estimatedUsd: 18,
                cacheSavingsUsd: 1.5,
                latencyMs: 390,
                httpStatus: 200,
              });
            }
          }
        });

        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:admin@scale.example.com',
        };
        const mgrHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${mgrInfra.email}`,
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${createdUsers[0]!.email}`,
        };

        // 1. Lightweight hierarchy omits inline users while preserving exact user counts
        const lightTreeRes = await app.inject({
          method: 'GET',
          url: '/api/v1/hierarchy?includeUsers=false',
          headers: adminHeaders,
        });
        expect(lightTreeRes.statusCode).toBe(200);
        const lightTree = lightTreeRes.json();
        expect(lightTree.totals.totalUsers).toBeGreaterThanOrEqual(1202);
        const allLightTeams = lightTree.organizations[0].businessUnits.flatMap(
          (b: { teams: Array<{ users: unknown[]; userCount: number }> }) => b.teams,
        );
        expect(allLightTeams.every((t: { users: unknown[] }) => t.users.length === 0)).toBe(true);
        const summedCounts = allLightTeams.reduce(
          (sum: number, t: { userCount: number }) => sum + t.userCount,
          0,
        );
        expect(summedCounts).toBe(lightTree.totals.totalUsers);

        // 2. Paginated, searchable /api/v1/users endpoint + facets + RBAC
        const page1Res = await app.inject({
          method: 'GET',
          url: '/api/v1/users?page=1&pageSize=25&sortBy=spend_desc',
          headers: adminHeaders,
        });
        expect(page1Res.statusCode).toBe(200);
        const page1 = page1Res.json();
        expect(page1.items.length).toBe(25);
        expect(page1.total).toBeGreaterThanOrEqual(1202);
        expect(page1.totalPages).toBeGreaterThanOrEqual(49);
        expect(page1.facets.total).toBe(page1.total);
        expect(page1.items[0].monthlySpendUsd).toBeGreaterThanOrEqual(page1.items[1].monthlySpendUsd);

        const searchRes = await app.inject({
          method: 'GET',
          url: '/api/v1/users?q=scale-eng-0420',
          headers: adminHeaders,
        });
        expect(searchRes.statusCode).toBe(200);
        expect(searchRes.json().total).toBe(1);
        expect(searchRes.json().items[0].email).toBe('scale-eng-0420@scale.example.com');

        // team_manager is strictly locked to their own team even if requesting another teamId
        const mgrUsersRes = await app.inject({
          method: 'GET',
          url: `/api/v1/users?teamId=${team3.teamId}&pageSize=50`,
          headers: mgrHeaders,
        });
        expect(mgrUsersRes.statusCode).toBe(200);
        const mgrUsers = mgrUsersRes.json();
        expect(mgrUsers.total).toBe(301); // 300 seeded engineers + mgrInfra
        expect(
          mgrUsers.items.every((u: { teamId: string }) => u.teamId === team2.teamId),
        ).toBe(true);

        // developer is blocked from org-wide /api/v1/users
        const devBlocked = await app.inject({
          method: 'GET',
          url: '/api/v1/users?page=1&pageSize=10',
          headers: devHeaders,
        });
        expect(devBlocked.statusCode).toBe(403);

        // 3. Executive Overview aggregates across all 1,200+ users
        const ovRes = await app.inject({
          method: 'GET',
          url: '/api/v1/overview?range=14d',
          headers: adminHeaders,
        });
        expect(ovRes.statusCode).toBe(200);
        const ov = ovRes.json();
        expect(ov.range).toBe('14d');
        expect(ov.dailySeries.length).toBe(14);
        expect(ov.previousPeriod.dailySeries.length).toBe(14);
        expect(ov.previousPeriod.spendUsd).toBeGreaterThan(0);
        expect(ov.hourlySeries.length).toBe(24);
        expect(ov.userSpendDistribution.length).toBe(7);
        const distSum = ov.userSpendDistribution.reduce(
          (sum: number, b: { userCount: number }) => sum + b.userCount,
          0,
        );
        expect(distSum).toBeGreaterThanOrEqual(1202);
        expect(ov.adoptionFunnel.length).toBe(4);
        expect(ov.adoptionFunnel[0].count).toBeGreaterThanOrEqual(1202);
        expect(ov.adoptionFunnel[1].count).toBeLessThanOrEqual(ov.adoptionFunnel[0].count);
        expect(ov.adoptionFunnel[2].count).toBeLessThanOrEqual(ov.adoptionFunnel[1].count);
        expect(ov.adoptionFunnel[3].count).toBeLessThanOrEqual(ov.adoptionFunnel[0].count);
        expect(ov.topBusinessUnits.length).toBeGreaterThanOrEqual(2);
        expect(ov.topTeams.length).toBeGreaterThanOrEqual(4);
        expect(ov.topUsers.length).toBeLessThanOrEqual(10);
        expect(ov.surfaceBreakdown.length).toBeGreaterThanOrEqual(2);
        expect(ov.tokenMixSummary.totalTokens).toBeGreaterThan(0);

        // 4. Server-paginated Usage Analytics leaderboard
        const usageRes = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=team&scopeId=${team1.teamId}&range=30d&childPage=1&childPageSize=5&childSearch=scale-eng-000`,
          headers: adminHeaders,
        });
        expect(usageRes.statusCode).toBe(200);
        const usage = usageRes.json();
        expect(usage.childPagination.page).toBe(1);
        expect(usage.childPagination.pageSize).toBe(5);
        expect(usage.byChildScope.length).toBeLessThanOrEqual(5);
        expect(usage.byChildScope.length).toBeGreaterThan(0);
        expect(usage.hourlySeries.length).toBe(24);
      } finally {
        await app.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 14. 3-Source Vertex AI Consumption PAYG Telemetry & Token Monitor Metrics
  // -------------------------------------------------------------------------
  describe('3-Source Vertex AI Consumption PAYG Telemetry & Token Monitor Math', () => {
    it('canonicalizes Antigravity route aliases and computes additive velocity, 5-level heatmap, OHLC, and WIF principals', () => {
      // Antigravity aliases from token-monitor + Vertex publisher resource paths
      expect(resolveModelAlias('gemini-flash-worker-agy')).toBe('gemini-4-hydrogen');
      expect(resolveModelAlias('gemini-pro-orchestrator-neon')).toBe('gemini-4-neon');
      expect(resolveModelAlias('gemini-pro-orchestrator-argon')).toBe('gemini-4-argon');
      expect(resolveModelAlias('gemini-pro-orchestrator')).toBe('gemini-4-carbon');
      expect(resolveModelAlias('model_placeholder_m669')).toBe('gemini-4-hydrogen');
      expect(
        resolveModelAlias(
          'projects/demo/locations/global/publishers/google/models/gemini-4-argon@default',
        ),
      ).toBe('gemini-4-argon');

      // Additive velocity invariant: (100 + 900) / (1s + 19s) = 50.0 tok/s (never averages 100 & 47.4)
      const rates = computeThroughputRates({
        timedOutputTokens: 1_000,
        timedTokens: 6_000,
        timedDurationMs: 20_000,
      });
      expect(rates.outputTokPerSec).toBe(50);
      expect(rates.totalTokPerMin).toBe(18_000);
      expect(
        computeThroughputRates({ timedOutputTokens: 500, timedTokens: 1_000, timedDurationMs: 0 }),
      ).toEqual({ outputTokPerSec: 0, totalTokPerMin: 0 });

      // 5-level quantile heatmap & streak counters
      const hm = computeActivityHeatmapAndStreaks(
        [
          { date: '2026-12-11', tokens: 100_000, costUsd: 1, requests: 2, activeTimeMs: 4000 },
          { date: '2026-12-12', tokens: 200_000, costUsd: 2, requests: 4, activeTimeMs: 8000 },
          { date: '2026-12-13', tokens: 400_000, costUsd: 4, requests: 8, activeTimeMs: 12000 },
          { date: '2026-12-14', tokens: 50_000, costUsd: 0.5, requests: 1, activeTimeMs: 2000 },
        ],
        {
          todayKey: '2026-12-14',
          windowDays: 14,
          favoriteModelId: 'gemini-4-neon',
          favoriteModelName: 'Gemini 4 Neon',
        },
      );
      expect(hm.days.length).toBe(14);
      expect(hm.engagement.activeDays).toBe(4);
      expect(hm.engagement.currentStreak).toBe(4);
      expect(hm.engagement.longestStreak).toBe(4);
      expect(hm.engagement.peakDayDate).toBe('2026-12-13');
      expect(hm.days.find((d) => d.date === '2026-12-13')?.tokenIntensity).toBe(4);
      expect(hm.days.find((d) => d.date === '2026-12-12')?.tokenIntensity).toBe(3);
      expect(hm.days.find((d) => d.date === '2026-12-11')?.tokenIntensity).toBe(2);
      expect(hm.days.find((d) => d.date === '2026-12-14')?.tokenIntensity).toBe(1);
      expect(hm.days.find((d) => d.date === '2026-12-10')?.tokenIntensity).toBe(0);

      // OHLC K-line bucketing
      const candles = computeOhlcCandles(
        [
          { date: '2026-12-11', value: 10 },
          { date: '2026-12-12', value: 25 },
          { date: '2026-12-13', value: 18 },
          { date: '2026-12-14', value: 12 },
        ],
        2,
      );
      expect(candles).toHaveLength(2);
      expect(candles[0]).toMatchObject({ open: 10, high: 25, low: 10, close: 25, up: true });
      expect(candles[1]).toMatchObject({ open: 18, high: 18, low: 12, close: 12, up: false });

      // Cloud Identity, BYOID WIF, and Gateway SA detection
      const ci = parseWifOrCloudIdentityPrincipal('accounts.google.com:Alice@Corp.com');
      expect(ci).toMatchObject({
        authMethod: 'cloud_identity',
        email: 'alice@corp.com',
        isGatewayServiceAccount: false,
      });
      const wif = parseWifOrCloudIdentityPrincipal(
        'principal://iam.googleapis.com/locations/global/workforcePools/corp-pool/subject/bob%40corp.com',
      );
      expect(wif).toMatchObject({
        authMethod: 'wif',
        email: 'bob@corp.com',
        poolId: 'corp-pool',
        isGatewayServiceAccount: false,
      });
      const gwSa = parseWifOrCloudIdentityPrincipal(
        'agy-gateway-sa-prod@demo-proj.iam.gserviceaccount.com',
      );
      expect(gwSa.isGatewayServiceAccount).toBe(true);
    });

    it('unifies Custom Logs + Direct Vertex AI PAYG (Cloud Identity & WIF) without double-counting LiteLLM or Gateway SA, and enforces RBAC', async () => {
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayIso = `${todayKey}T10:15:00.000Z`;
      const directTable = 'payg-proj.ag_finops.vertex_request_response_logging';

      const bqFetch: FetchImpl = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        const sql = body.query ?? '';
        if (sql.includes('SELECT 1 AS ok')) {
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: { fields: [{ name: 'ok', type: 'INTEGER' }] },
              rows: [{ f: [{ v: '1' }] }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (sql.includes(directTable)) {
          // Verify SQL explicitly filters out gateway service account & auth_method=gateway
          expect(sql).toContain('agy-gateway-sa');
          expect(sql).toContain('auth_method=gateway');
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'hr', type: 'INTEGER' },
                  { name: 'last_event_ts', type: 'STRING' },
                  { name: 'raw_principal', type: 'STRING' },
                  { name: 'client_surface', type: 'STRING' },
                  { name: 'raw_model', type: 'STRING' },
                  { name: 'req_count', type: 'INTEGER' },
                  { name: 'input_tokens', type: 'INTEGER' },
                  { name: 'cached_input_tokens', type: 'INTEGER' },
                  { name: 'output_tokens', type: 'INTEGER' },
                  { name: 'thinking_tokens', type: 'INTEGER' },
                  { name: 'total_latency_ms', type: 'INTEGER' },
                ],
              },
              rows: [
                {
                  // Direct Cloud Identity user (Team A) calling Antigravity route alias -> gemini-4-neon
                  f: [
                    { v: todayKey },
                    { v: '10' },
                    { v: todayIso },
                    { v: 'alice@payg.example.com' },
                    { v: 'antigravity-direct' },
                    { v: 'gemini-pro-orchestrator-neon' },
                    { v: '4' },
                    { v: '200000' },
                    { v: '100000' },
                    { v: '40000' },
                    { v: '10000' },
                    { v: '10000' },
                  ],
                },
                {
                  // Direct BYOID WIF user (Team B) calling Antigravity route alias -> gemini-4-hydrogen
                  f: [
                    { v: todayKey },
                    { v: '14' },
                    { v: todayIso },
                    {
                      v: 'principal://iam.googleapis.com/locations/global/workforcePools/corp-wif/subject/bob%40payg.example.com',
                    },
                    { v: 'antigravity-direct' },
                    { v: 'gemini-flash-worker-agy' },
                    { v: '3' },
                    { v: '100000' },
                    { v: '20000' },
                    { v: '20000' },
                    { v: '0' },
                    { v: '5000' },
                  ],
                },
                {
                  // Gateway SA row that must ALSO be dropped by JS guard to prevent double-counting
                  f: [
                    { v: todayKey },
                    { v: '11' },
                    { v: todayIso },
                    { v: 'agy-gateway-sa-prod@payg-proj.iam.gserviceaccount.com' },
                    { v: 'antigravity-direct' },
                    { v: 'gemini-4-argon' },
                    { v: '99' },
                    { v: '9999999' },
                    { v: '0' },
                    { v: '999999' },
                    { v: '0' },
                    { v: '10000' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ jobComplete: true, rows: [] }), { status: 200 });
      };

      const litellmFetch: FetchImpl = async (input) => {
        const url = String(input);
        if (url.endsWith('/team/list')) {
          return new Response(
            JSON.stringify([{ team_id: 'team-alpha' }, { team_id: 'team-beta' }]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/user/daily/activity/aggregated')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  date: todayKey,
                  metrics: {
                    spend: 10.0,
                    prompt_tokens: 100_000,
                    completion_tokens: 20_000,
                    cache_read_input_tokens: 50_000,
                    prompt_caching_savings_spend: 0.1,
                    api_requests: 5,
                  },
                  breakdown: {
                    models: {
                      'gemini-4-hydrogen': {
                        metrics: {
                          spend: 10.0,
                          prompt_tokens: 100_000,
                          completion_tokens: 20_000,
                          cache_read_input_tokens: 50_000,
                          api_requests: 5,
                        },
                      },
                    },
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({}), { status: 200 });
      };

      const cfg = loadConfig({
        nodeEnv: 'test',
        databaseUrl: '',
        sqlitePath: ':memory:',
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        seedMode: 'none',
        seedIfEmpty: false,
        litellmInternalUrl: 'https://litellm.internal.test',
        litellmMasterKey: 'sk-test-master',
        bqFinopsTable: '',
        bqSocAuditTable: '',
        bqBillingExportTable: '',
        bqAgyVertexDirectTable: directTable,
      });

      const bqTelemetry = new BigQueryTelemetryService(cfg, {
        fetchImpl: bqFetch,
        tokenFetcher: async () => 'test-oauth-access-token',
      });
      const litellmClient = new LiteLlmClient(cfg, { fetchImpl: litellmFetch });

      const { app, services } = await buildApp(cfg, { bqTelemetry, litellmClient });
      try {
        const org = await services.repo.createOrganization({
          orgId: 'org-payg',
          name: 'PayG Corp',
          costCenter: 'CC-PAYG',
        });
        const bu = await services.repo.createBusinessUnit({
          buId: 'bu-eng',
          orgId: org.orgId,
          name: 'Engineering',
          costCenter: 'CC-ENG',
        });
        const teamA = await services.repo.createTeam({
          teamId: 'team-alpha',
          orgId: org.orgId,
          buId: bu.buId,
          name: 'Team Alpha',
          managerEmail: 'admin@payg.example.com',
        });
        const teamB = await services.repo.createTeam({
          teamId: 'team-beta',
          orgId: org.orgId,
          buId: bu.buId,
          name: 'Team Beta',
          managerEmail: 'mgr-beta@payg.example.com',
        });
        const admin = await services.repo.createUser({
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamA.teamId,
          email: 'admin@payg.example.com',
          displayName: 'Org Admin',
          role: 'org_admin',
          idpProvider: 'gcp_cloud_identity',
          status: 'active',
        });
        const alice = await services.repo.createUser({
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamA.teamId,
          email: 'alice@payg.example.com',
          displayName: 'Alice Direct CI',
          role: 'developer',
          idpProvider: 'gcp_cloud_identity',
          status: 'active',
        });
        const mgrBeta = await services.repo.createUser({
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamB.teamId,
          email: 'mgr-beta@payg.example.com',
          displayName: 'Beta Manager',
          role: 'team_manager',
          idpProvider: 'gcp_cloud_identity',
          status: 'active',
        });
        await services.repo.createUser({
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamB.teamId,
          email: 'bob@payg.example.com',
          displayName: 'Bob Direct WIF',
          role: 'developer',
          idpProvider: 'gcp_cloud_identity',
          status: 'active',
        });
        await services.repo.upsertBudgetPolicy('org', org.orgId, {
          monthlyUsdLimit: 10_000,
          dailyUsdLimit: null,
          alertPct1: 70,
          alertPct2: 85,
          downgradePct: 90,
          hardStopPct: 100,
          downgradeMap: {},
          resetTimezone: 'UTC',
          updatedBy: 'test',
        });

        // Source 1 (Custom Gateway Logs): $10.20 spend (vs LiteLLM's $10.00 -> +1.96% drift)
        await services.repo.insertFinOpsEvent({
          eventId: 'evt-gw-1',
          requestId: 'req-gw-1',
          traceId: 'trace-gw-1',
          eventTs: todayIso,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: teamA.teamId,
          userId: alice.userId,
          userEmail: alice.email,
          clientSurface: 'agy-cli',
          requestedModel: 'gemini-4-hydrogen',
          servedModel: 'gemini-4-hydrogen',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 100_000,
          cachedInputTokens: 50_000,
          outputTokens: 20_000,
          thinkingTokens: 5_000,
          costMicroUsd: 10_200_000,
          estimatedUsd: 10.2,
          cacheSavingsUsd: 0.07,
          latencyMs: 5_000,
          httpStatus: 200,
        });

        const adminHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${admin.email}`,
        };
        const mgrBetaHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${mgrBeta.email}`,
        };

        // 1. All Unified = Custom Gateway Logs ($10.20, 125k tok) + Direct Vertex AI PAYG (370k tok)
        //    NEVER sums LiteLLM's $10.00 AND NEVER includes the dropped agy-gateway-sa row (10M tok)!
        const ovAll = (
          await app.inject({ method: 'GET', url: '/api/v1/overview?range=7d&source=all', headers: adminHeaders })
        ).json();
        expect(ovAll.billingModel).toBe('vertex_payg');
        expect(ovAll.activeSource).toBe('all');
        expect(ovAll.sourceHealth).toHaveLength(3);
        expect(ovAll.sourceHealth.every((s: { status: string }) => s.status === 'live')).toBe(true);
        // Custom ($10.20) vs LiteLLM ($10.00) -> +1.96%
        expect(ovAll.customVsLitellmDriftPct).toBeCloseTo(1.96, 1);
        // Exact total tokens: 125k (Custom Logs) + 250k (Alice Cloud ID) + 120k (Bob WIF) = 495,000
        // (Proves LiteLLM's 120k was NOT double-counted and agy-gateway-sa's 11M was excluded!)
        expect(ovAll.tokenMixSummary.totalTokens).toBe(495_000);
        // Exact additive velocity: (25k + 50k + 20k = 95k output+thinking) / (5s + 10s + 5s = 20s) = 4750.0 tok/s
        expect(ovAll.velocity.outputTokPerSec).toBe(4750);
        expect(ovAll.velocity.topModels.length).toBeGreaterThanOrEqual(2);
        expect(ovAll.activityHeatmap).toHaveLength(90);
        expect(ovAll.dailyLedger).toHaveLength(7);
        // All 3 auth paths represented cleanly
        const authById = Object.fromEntries(
          ovAll.authMethodBreakdown.map((r: { authMethod: string; totalTokens: number }) => [
            r.authMethod,
            r.totalTokens,
          ]),
        );
        expect(authById.gateway_key).toBe(125_000);
        expect(authById.cloud_identity).toBe(250_000);
        expect(authById.wif).toBe(120_000);

        // 2. Source 2 standalone (`source=litellm`) returns LiteLLM's exact $10.00 / 120k tokens
        const ovLitellm = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/overview?range=7d&source=litellm',
            headers: adminHeaders,
          })
        ).json();
        expect(ovLitellm.activeSource).toBe('litellm');
        expect(ovLitellm.tokenMixSummary.totalTokens).toBe(120_000);
        expect(ovLitellm.tokenMixSummary.totalUsd).toBeCloseTo(10.0, 2);

        // 3. Source 3 standalone (`source=antigravity_direct`) returns strictly Direct Cloud ID + WIF (370k tokens)
        const usageDirect = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/analytics/usage?scopeType=org&range=7d&source=antigravity_direct',
            headers: adminHeaders,
          })
        ).json();
        expect(usageDirect.activeSource).toBe('antigravity_direct');
        expect(usageDirect.summary.totalTokens).toBe(370_000);
        // Models canonicalized from Antigravity aliases -> gemini-4-neon & gemini-4-hydrogen
        const directModelIds = usageDirect.byModel.map((m: { modelId: string }) => m.modelId);
        expect(directModelIds).toContain('gemini-4-neon');
        expect(directModelIds).toContain('gemini-4-hydrogen');

        // 4. RBAC isolation on Source 3: Team Beta manager sees ONLY Team Beta users (Bob 120k WIF, Manager 0), NEVER Alice (Team Alpha)
        const mgrDirect = (
          await app.inject({
            method: 'GET',
            url: `/api/v1/analytics/usage?scopeType=team&scopeId=${teamB.teamId}&range=7d&source=antigravity_direct`,
            headers: mgrBetaHeaders,
          })
        ).json();
        expect(mgrDirect.summary.totalTokens).toBe(120_000);
        expect(mgrDirect.byChildScope[0].scopeName).toContain('Bob Direct WIF');
        expect(mgrDirect.byChildScope[0].totalTokens).toBe(120_000);
        expect(
          mgrDirect.byChildScope.some((r: { scopeName: string }) => r.scopeName.includes('Alice')),
        ).toBe(false);
        const crossTeamRes = await app.inject({
          method: 'GET',
          url: `/api/v1/analytics/usage?scopeType=team&scopeId=${teamA.teamId}&range=7d&source=antigravity_direct`,
          headers: mgrBetaHeaders,
        });
        expect(crossTeamRes.statusCode).toBe(403);

        // 5. Ops Telemetry Source Test Endpoint + Capabilities
        const caps = (
          await app.inject({ method: 'GET', url: '/api/v1/ops/capabilities' })
        ).json();
        expect(caps.billingModel).toBe('vertex_payg');
        expect(caps.directVertexPaygConfigured).toBe(true);

        const testDirectRes = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-telemetry-source',
          headers: adminHeaders,
          payload: { source: 'antigravity_direct', tableFqn: directTable },
        });
        expect(testDirectRes.statusCode).toBe(200);
        expect(testDirectRes.json()).toMatchObject({
          ok: true,
          source: 'antigravity_direct',
          status: 'live',
          billingModel: 'vertex_payg',
        });

        const testLiteRes = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-telemetry-source',
          headers: adminHeaders,
          payload: { source: 'litellm' },
        });
        expect(testLiteRes.statusCode).toBe(200);
        expect(testLiteRes.json()).toMatchObject({
          ok: true,
          source: 'litellm',
          status: 'live',
          billingModel: 'vertex_payg',
        });
      } finally {
        await app.close();
      }
    });
  });
});
