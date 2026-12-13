import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '@agy/shared';
import { buildDatabaseUrlFromEnv, loadConfig } from '../config.js';
import { buildPgPoolConfig, PgControlPlaneRepository } from '../db/pgRepository.js';
import { buildRedisOptions } from '../services/budgetEngine.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';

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
] as const;

const TEST_USER: User = {
  userId: 'user-argolis-1',
  idpProvider: 'gcp_cloud_identity',
  idpSubject: 'sub-argolis-1',
  email: 'dev@argolis.example',
  displayName: 'Argolis Developer',
  orgId: 'org-1',
  buId: 'bu-1',
  teamId: 'team-1',
  role: 'developer',
  status: 'active',
  lastIdpSyncAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('Argolis Production Hardening', () => {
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
  });

  describe('Cloud SQL SSL & Memorystore Redis TLS helpers', () => {
    it('configures pg Pool with ssl.rejectUnauthorized=false and strips conflicting sslmode=require', async () => {
      const poolConfig = buildPgPoolConfig(
        'postgresql://agy:p%40ss%2Fw%2Brd%3D1@10.42.0.10:5432/agy_control_plane?sslmode=require',
      );

      expect(poolConfig.ssl).toEqual({ rejectUnauthorized: false });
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

    it('configures Memorystore Redis TLS with CA cert when redisCaCert is set', () => {
      const ca = '-----BEGIN CERTIFICATE-----\nMEMSTORE\n-----END CERTIFICATE-----';
      const withCa = buildRedisOptions({ redisCaCert: ca, redisSsl: true });
      expect(withCa.tls).toEqual({ ca: [ca], rejectUnauthorized: true });

      const sslOnly = buildRedisOptions({ redisCaCert: '', redisSsl: true });
      expect(sslOnly.tls).toEqual({});

      const plain = buildRedisOptions({ redisCaCert: '', redisSsl: false });
      expect(plain.tls).toBeUndefined();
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
  });
});
