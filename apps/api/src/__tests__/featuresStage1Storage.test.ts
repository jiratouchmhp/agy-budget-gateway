import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_LAPTOP_SAFETY_POLICY,
  buildAntigravityAdminSafetySettings,
  type LaptopSafetyPolicy,
} from '@agy/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-feat-s1-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

interface DriverHarness {
  name: 'sqlite' | 'postgres';
  skip: boolean;
  setup: () => Promise<{
    repo: ControlPlaneRepository;
    reinit: () => Promise<void>;
    execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    cleanup: () => Promise<void>;
  }>;
}

const harnesses: DriverHarness[] = [
  {
    name: 'sqlite',
    skip: false,
    setup: async () => {
      const dbPath = makeTempDb();
      const repo = new SqliteControlPlaneRepository(dbPath);
      await repo.init();
      return {
        repo,
        reinit: async () => {
          const second = new SqliteControlPlaneRepository(dbPath);
          await second.init();
          await second.close();
        },
        execRaw: async (sql, params = []) => {
          const raw = new DatabaseSync(dbPath);
          try {
            const stmt = raw.prepare(sql);
            const args = params as Array<string | number | null | Uint8Array>;
            if (/^\s*SELECT\b/i.test(sql) || /^\s*PRAGMA\b/i.test(sql)) {
              return stmt.all(...args) as Record<string, unknown>[];
            }
            stmt.run(...args);
            return [];
          } finally {
            raw.close();
          }
        },
        cleanup: async () => {
          await repo.close();
        },
      };
    },
  },
  {
    name: 'postgres',
    skip: !postgresUrl,
    setup: async () => {
      const schema = `feats1_${crypto.randomBytes(4).toString('hex')}`;
      const admin = new pg.Client({ connectionString: postgresUrl });
      await admin.connect();
      await admin.query(`CREATE SCHEMA ${schema}`);
      await admin.query(`SET search_path TO ${schema}, public`);
      const scopedUrl = new URL(postgresUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schema},public`);
      const repo = new PgControlPlaneRepository(scopedUrl.toString());
      await repo.init();
      return {
        repo,
        reinit: async () => {
          const second = new PgControlPlaneRepository(scopedUrl.toString());
          await second.init({ skipIfVersionMatches: false });
          await second.close();
        },
        execRaw: async (sql, params = []) => {
          const res = await admin.query(sql, params);
          return res.rows as Record<string, unknown>[];
        },
        cleanup: async () => {
          await repo.close();
          await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
          await admin.end();
        },
      };
    },
  },
];

for (const harness of harnesses) {
  const runDescribe = harness.skip ? describe.skip : describe;
  runDescribe(`Features Stage 1 storage (${harness.name})`, () => {
    let repo: ControlPlaneRepository;
    let reinit: () => Promise<void>;
    let execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    let cleanup: () => Promise<void>;

    beforeAll(async () => {
      const ctx = await harness.setup();
      repo = ctx.repo;
      reinit = ctx.reinit;
      execRaw = ctx.execRaw;
      cleanup = ctx.cleanup;
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    it('adds laptop_safety_policy_json idempotently when upgrading an existing ops_settings table', async () => {
      await repo.getOpsSettings();
      if (harness.name === 'postgres') {
        await execRaw('ALTER TABLE ops_settings DROP COLUMN IF EXISTS laptop_safety_policy_json');
      } else {
        await execRaw('ALTER TABLE ops_settings DROP COLUMN laptop_safety_policy_json');
      }
      await expect(reinit()).resolves.toBeUndefined();

      const ops = await repo.getOpsSettings();
      expect(ops.laptopSafetyPolicy).toEqual(DEFAULT_LAPTOP_SAFETY_POLICY);
      expect(ops.laptopSafetyPolicy?.agentControls.permissionPreset).toBe('default');
    });

    it('persists, preserves, validates, resets, and safely falls back for laptopSafetyPolicy', async () => {
      const initial = await repo.getOpsSettings();
      expect(initial.laptopSafetyPolicy).toEqual(DEFAULT_LAPTOP_SAFETY_POLICY);

      // Unrelated update keeps raw column NULL when never configured.
      await repo.upsertOpsSettings({ cacheTargetPct: 72 });
      const rawBefore = await execRaw(
        "SELECT laptop_safety_policy_json FROM ops_settings WHERE id = 'default'",
      );
      expect(rawBefore[0]?.laptop_safety_policy_json).toBeNull();
      expect(await repo.getRawLaptopSafetyPolicyJson?.()).toBeNull();

      const custom: LaptopSafetyPolicy = {
        agentControls: {
          permissionPreset: 'request_review',
          remotePermissionPreset: 'default',
        },
        browserControls: {
          browserEnabled: true,
          javascriptExecutionPolicy: 'request_review',
          actuationAllowedUrls: ['https://*.example.com/*', 'http://localhost:3000/*'],
        },
        mcpControls: {
          mcpEnabled: true,
          mcpAllowlist: {
            mcpServers: {
              local_servers: [{ id: 'local-lint', command: 'node', args: ['lint-mcp.js'] }],
              remote_servers: [{ id: 'docs', url: 'https://mcp.example.com/mcp' }],
            },
          },
        },
        pluginControls: {
          pluginsDisabled: false,
          marketplaceDisabled: true,
        },
      };

      const saved = await repo.upsertOpsSettings({ laptopSafetyPolicy: custom });
      expect(saved.laptopSafetyPolicy).toEqual(custom);
      expect(saved.cacheTargetPct).toBe(72);

      // Unrelated update preserves configured policy.
      const preserved = await repo.upsertOpsSettings({ cacheTargetPct: 78 });
      expect(preserved.cacheTargetPct).toBe(78);
      expect(preserved.laptopSafetyPolicy).toEqual(custom);

      const reloaded = await repo.getOpsSettings();
      expect(reloaded.laptopSafetyPolicy).toEqual(custom);
      expect(buildAntigravityAdminSafetySettings(reloaded.laptopSafetyPolicy)).toEqual(custom);

      // Rejects invalid policy directly passed to repository.
      await expect(
        repo.upsertOpsSettings({
          laptopSafetyPolicy: {
            ...custom,
            agentControls: { permissionPreset: 'off' as LaptopSafetyPolicy['agentControls']['permissionPreset'] },
          },
        }),
      ).rejects.toThrow();

      // Malformed JSON or invalid value in DB falls back safely to defaults on read,
      // while getRawLaptopSafetyPolicyJson exposes the raw column so download/MDM fail closed.
      await execRaw(
        "UPDATE ops_settings SET laptop_safety_policy_json = '{not-json' WHERE id = 'default'",
      );
      expect((await repo.getOpsSettings()).laptopSafetyPolicy).toEqual(
        DEFAULT_LAPTOP_SAFETY_POLICY,
      );
      expect(await repo.getRawLaptopSafetyPolicyJson?.()).toBe('{not-json');

      await execRaw(
        `UPDATE ops_settings SET laptop_safety_policy_json = '{"agentControls":{"permissionPreset":"invalid"}}' WHERE id = 'default'`,
      );
      expect((await repo.getOpsSettings()).laptopSafetyPolicy).toEqual(
        DEFAULT_LAPTOP_SAFETY_POLICY,
      );
      expect(await repo.getRawLaptopSafetyPolicyJson?.()).toBe(
        '{"agentControls":{"permissionPreset":"invalid"}}',
      );

      // Null resets back to default and clears raw column.
      const reset = await repo.upsertOpsSettings({ laptopSafetyPolicy: null });
      expect(reset.laptopSafetyPolicy).toEqual(DEFAULT_LAPTOP_SAFETY_POLICY);
      const rawAfter = await execRaw(
        "SELECT laptop_safety_policy_json FROM ops_settings WHERE id = 'default'",
      );
      expect(rawAfter[0]?.laptop_safety_policy_json).toBeNull();
      expect(await repo.getRawLaptopSafetyPolicyJson?.()).toBeNull();
    });
  });
}
