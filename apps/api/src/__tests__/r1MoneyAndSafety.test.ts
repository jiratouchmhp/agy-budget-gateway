import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  CreateModelCatalogInputSchema,
  DEFAULT_MODEL_PRICING_MAP,
  MdmBundleResponseSchema,
  ModelCatalogEntrySchema,
  OpsSettingsSchema,
  UpdateModelCatalogInputSchema,
  UpdateOpsSettingsInputSchema,
} from '@agy/shared';
import { DEFAULT_GEMINI_CACHE_WRITE_PRICING } from '@agy/shared/pricing';
import type { Redis } from 'ioredis';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { bootstrapProductionData } from '../db/bootstrap.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { buildApp, type BuiltApp } from '../server.js';
import {
  BudgetEngine,
  getDateKeyInTz,
  getLocalMidnightIsoInTz,
  normalizeTimeZone,
} from '../services/budgetEngine.js';

const REPO_ROOT = path.resolve(process.cwd(), '../..');
const EXT_ROOT = path.join(REPO_ROOT, 'client', 'agy-connect-vscode');
const SCHEMA_SQL = fs.readFileSync(path.join(REPO_ROOT, 'db', 'schema.sql'), 'utf8');
const PG_REPO_TS = fs.readFileSync(
  path.join(REPO_ROOT, 'apps', 'api', 'src', 'db', 'pgRepository.ts'),
  'utf8',
);

const tempDirs: string[] = [];
let activeApp: BuiltApp | null = null;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockRedis() {
  const hashes = new Map<string, Record<string, string>>();
  const kv = new Map<string, string>();
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const client = {
    status: 'ready',
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
      return client;
    },
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string) => {
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      return 1;
    },
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
          });
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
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
  } as unknown as Redis;
  return { client, hashes, kv };
}

afterEach(async () => {
  if (activeApp) {
    await activeApp.app.close();
    activeApp = null;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Release 1: Money and safety', () => {
  describe('A1: extension_only rollout kits never touch user settings.json', () => {
    it('omits user settings.json and chown across macOS, Windows, and Linux and passes bash -n', async () => {
      const tmpDir = makeTempDir('agy-r1-a1-');
      const { buildVsix } = (await import(
        pathToFileURL(path.join(EXT_ROOT, 'scripts', 'build_vsix.mjs')).href
      )) as { buildVsix: (opts: { rootDir: string; outPath: string }) => void };
      buildVsix({ rootDir: EXT_ROOT, outPath: path.join(tmpDir, 'agy-connect.vsix') });

      const prevDownloads = process.env.CLIENT_DOWNLOADS_DIR;
      process.env.CLIENT_DOWNLOADS_DIR = tmpDir;
      try {
        activeApp = await buildApp({
          sqlitePath: ':memory:',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
          gatewayPublicHost: 'https://gw.example.com',
          controlPlaneHost: 'https://portal.example.com',
        });

        for (const targetOs of ['macos', 'windows', 'linux'] as const) {
          const res = await activeApp.app.inject({
            method: 'GET',
            url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=extension_only`,
          });
          expect(res.statusCode).toBe(200);
          const bundle = MdmBundleResponseSchema.parse(res.json());
          const script = bundle.installScriptContent;

          // Still writes the managed policy file and installs the verified .vsix
          expect(script).toContain('managed_extension_settings.json');
          expect(script).toContain('--install-extension');
          expect(script).toContain('/extension.vsix');

          // Never reads, writes, or chowns standalone user settings.json
          expect(script).not.toMatch(/(?<![a-zA-Z0-9_])settings\.json/);
          expect(script).not.toContain('chown');
          expect(script).not.toContain('PolicyObj');

          if (targetOs === 'macos' || targetOs === 'windows') {
            const notesText = bundle.notes.join(' ');
            expect(notesText).toContain('settings.json');
            expect(notesText).toContain('untouched');
            expect(notesText).toContain('1 January 2027');
          }

          if (targetOs === 'macos' || targetOs === 'linux') {
            const scriptPath = path.join(tmpDir, bundle.installScriptFilename);
            fs.writeFileSync(scriptPath, script, 'utf8');
            execFileSync('bash', ['-n', scriptPath]);
          }
        }
      } finally {
        if (prevDownloads === undefined) delete process.env.CLIENT_DOWNLOADS_DIR;
        else process.env.CLIENT_DOWNLOADS_DIR = prevDownloads;
      }
    });
  });

  describe('A3: minimum client version validation', () => {
    it('validates semver format, trims/clears empty strings, and rejects values above served version', async () => {
      expect(UpdateOpsSettingsInputSchema.parse({ minClientVersion: '' }).minClientVersion).toBeNull();
      expect(
        UpdateOpsSettingsInputSchema.parse({ minClientVersion: '   ' }).minClientVersion,
      ).toBeNull();
      expect(
        UpdateOpsSettingsInputSchema.parse({ minClientVersion: null }).minClientVersion,
      ).toBeNull();
      expect(
        UpdateOpsSettingsInputSchema.parse({ minClientVersion: ' 1.2.0 ' }).minClientVersion,
      ).toBe('1.2.0');

      for (const bad of ['v1.5.1', '1.5', 'latest', '1.5.1-beta.1', 'abc', '1.2.3.4']) {
        const parsed = UpdateOpsSettingsInputSchema.safeParse({ minClientVersion: bad });
        expect(parsed.success).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues[0]?.message).toBe(
            'Enter a version as major.minor.patch (for example, 1.5.1).',
          );
        }
      }

      // Read-side schema still tolerates an already-stored legacy value
      const legacyRead = OpsSettingsSchema.safeParse({
        modelArmorMode: 'enforce_mask',
        modelArmorTemplateId: 'tpl',
        failClosedOnRedisError: true,
        slackWebhookUrl: null,
        teamsWebhookUrl: null,
        alertEmailRecipients: [],
        defaultResetTimezone: 'UTC',
        gatewayPublicHost: 'https://gw.example.com',
        controlPlaneHost: 'https://portal.example.com',
        promptAuditRetentionDays: 90,
        autoDowngradeEnabled: true,
        allowPhase1StaticKeys: false,
        defaultUserMonthlyUsdLimit: 100,
        defaultUserDailyUsdLimit: 25,
        seatBenchmarkUsdPerUser: 30,
        cacheTargetPct: 70,
        runawayHourlyUsdThreshold: 15,
        runawayHourlyReqThreshold: 30,
        bqBillingExportTable: null,
        bqAgyVertexDirectTable: null,
        bqAgyVertexAuditTable: null,
        minClientVersion: 'legacy-bad',
        updatedAt: '2027-01-01T00:00:00.000Z',
      });
      expect(legacyRead.success).toBe(true);

      const emptyDownloads = makeTempDir('agy-r1-a3-');
      const prevDownloads = process.env.CLIENT_DOWNLOADS_DIR;
      process.env.CLIENT_DOWNLOADS_DIR = emptyDownloads;
      try {
        activeApp = await buildApp({
          sqlitePath: ':memory:',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
        });

        const badFmt = await activeApp.app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          payload: { minClientVersion: 'v1.5.1' },
        });
        expect(badFmt.statusCode).toBe(400);

        const tooHigh = await activeApp.app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          payload: { minClientVersion: '9.0.0' },
        });
        expect(tooHigh.statusCode).toBe(400);
        expect(tooHigh.json()).toEqual({
          code: 'MIN_VERSION_TOO_HIGH',
          error: `Your server hands out version ${DEFAULT_CLIENT_LATEST_VERSION}. A higher minimum would stop everyone.`,
        });

        const ok = await activeApp.app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          payload: { minClientVersion: DEFAULT_CLIENT_LATEST_VERSION },
        });
        expect(ok.statusCode).toBe(200);
        expect(ok.json().minClientVersion).toBe(DEFAULT_CLIENT_LATEST_VERSION);

        const cleared = await activeApp.app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          payload: { minClientVersion: '' },
        });
        expect(cleared.statusCode).toBe(200);
        expect(cleared.json().minClientVersion).toBeNull();
      } finally {
        if (prevDownloads === undefined) delete process.env.CLIENT_DOWNLOADS_DIR;
        else process.env.CLIENT_DOWNLOADS_DIR = prevDownloads;
      }
    });
  });

  describe('B3: timezone formatter cache', () => {
    it('returns accurate cached timezone results and handles >500 unknown zones cleanly', () => {
      expect(normalizeTimeZone(undefined)).toBe('UTC');
      expect(normalizeTimeZone('utc')).toBe('UTC');
      expect(normalizeTimeZone('Asia/Bangkok')).toBe('Asia/Bangkok');
      expect(normalizeTimeZone('America/New_York')).toBe('America/New_York');
      expect(normalizeTimeZone('Not/A_Zone')).toBe('UTC');

      const instant = new Date('2027-01-01T18:30:00Z');
      expect(getDateKeyInTz(instant, 'UTC')).toBe('2027-01-01');
      expect(getDateKeyInTz(instant, 'Asia/Bangkok')).toBe('2027-01-02');
      expect(getDateKeyInTz(instant, 'Asia/Bangkok')).toBe('2027-01-02');
      expect(getLocalMidnightIsoInTz('2027-01-02', 'Asia/Bangkok')).toBe(
        '2027-01-01T17:00:00.000Z',
      );
      // DST spring-forward date in America/New_York (2027-03-14 starts at EST -05:00)
      expect(getLocalMidnightIsoInTz('2027-03-14', 'America/New_York')).toBe(
        '2027-03-14T05:00:00.000Z',
      );

      for (let i = 0; i < 600; i += 1) {
        expect(normalizeTimeZone(`Invalid/Zone_${i}`)).toBe('UTC');
      }
      expect(normalizeTimeZone('Asia/Bangkok')).toBe('Asia/Bangkok');
    });
  });

  describe('B4: budget policy audit log diff', () => {
    it('records entity names, exact changed fields, and distinct before/after snapshots', async () => {
      activeApp = await buildApp({
        sqlitePath: ':memory:',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
      });
      const { repo } = activeApp.services;
      await repo.createTeam({
        teamId: 'team-payments-web',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        name: 'Payments Web',
        managerEmail: 'mgr@example.com',
      });
      await repo.upsertBudgetPolicy('team', 'team-payments-web', {
        monthlyUsdLimit: 5000,
        monthlyUncapped: false,
        dailyUsdLimit: null,
        defaultMemberDailyUsdLimit: 25,
        enforcementMode: 'enforce',
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
        updatedBy: 'seed',
      });
      const dana = await repo.createUser({
        email: 'dana@example.com',
        displayName: 'Dana Lee',
        orgId: 'org-enterprise',
        buId: 'bu-engineering',
        teamId: 'team-payments-web',
        role: 'developer',
        status: 'active',
      });
      await repo.upsertBudgetPolicy('user', dana.userId, {
        monthlyUsdLimit: 0,
        monthlyUncapped: true,
        dailyUsdLimit: 25,
        allowanceSource: 'custom',
        updatedBy: 'seed',
      });

      const latestBudgetAudit = async () => {
        const res = await repo.listAdminAuditEvents({ action: 'budget.update', limit: 1 });
        return res.events[0]!;
      };

      // 1. Team member daily allowance raised $25 -> $100
      let res = await activeApp.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/team/team-payments-web',
        payload: {
          monthlyUsdLimit: 5000,
          monthlyUncapped: false,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: 100,
          enforcementMode: 'enforce',
        },
      });
      expect(res.statusCode).toBe(200);
      let audit = await latestBudgetAudit();
      expect(audit.summary).toBe('Payments Web: daily allowance for members $25 to $100');
      expect(JSON.parse(audit.beforeJson ?? '{}').defaultMemberDailyUsdLimit).toBe(25);
      expect(JSON.parse(audit.afterJson ?? '{}').defaultMemberDailyUsdLimit).toBe(100);

      // 2. Team switched to Monitor only (shadow)
      res = await activeApp.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/team/team-payments-web',
        payload: {
          monthlyUsdLimit: 5000,
          monthlyUncapped: false,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: 100,
          enforcementMode: 'shadow',
        },
      });
      expect(res.statusCode).toBe(200);
      audit = await latestBudgetAudit();
      expect(audit.summary).toBe('Payments Web: enforcement mode Enforce to Monitor only');
      expect(JSON.parse(audit.beforeJson ?? '{}').enforcementMode).toBe('enforce');
      expect(JSON.parse(audit.afterJson ?? '{}').enforcementMode).toBe('shadow');

      // 3. Multiple changes: monthly $5,000 -> $6,000 and member daily $100 -> $50
      res = await activeApp.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/team/team-payments-web',
        payload: {
          monthlyUsdLimit: 6000,
          monthlyUncapped: false,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: 50,
          enforcementMode: 'shadow',
        },
      });
      expect(res.statusCode).toBe(200);
      audit = await latestBudgetAudit();
      expect(audit.summary).toBe(
        'Payments Web: monthly limit $5,000 to $6,000, daily allowance for members $100 to $50',
      );

      // 4. Alert thresholds changed
      res = await activeApp.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/team/team-payments-web',
        payload: {
          monthlyUsdLimit: 6000,
          monthlyUncapped: false,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: 50,
          enforcementMode: 'shadow',
          alertPct1: 60,
          alertPct2: 80,
        },
      });
      expect(res.statusCode).toBe(200);
      audit = await latestBudgetAudit();
      expect(audit.summary).toBe('Payments Web: alert thresholds 70%/85% to 60%/80%');
      expect(JSON.parse(audit.beforeJson ?? '{}')).toMatchObject({ alertPct1: 70, alertPct2: 85 });
      expect(JSON.parse(audit.afterJson ?? '{}')).toMatchObject({ alertPct1: 60, alertPct2: 80 });

      // 5. No-op save
      res = await activeApp.app.inject({
        method: 'PUT',
        url: '/api/v1/budgets/team/team-payments-web',
        payload: {
          monthlyUsdLimit: 6000,
          monthlyUncapped: false,
          dailyUsdLimit: null,
          defaultMemberDailyUsdLimit: 50,
          enforcementMode: 'shadow',
          alertPct1: 60,
          alertPct2: 80,
        },
      });
      expect(res.statusCode).toBe(200);
      audit = await latestBudgetAudit();
      expect(audit.summary).toBe('Payments Web: policy saved with no changes');

      // 6. User daily limit raised $25 -> $250 (uses email, not raw user:<uuid>)
      res = await activeApp.app.inject({
        method: 'PUT',
        url: `/api/v1/budgets/user/${dana.userId}`,
        payload: {
          monthlyUsdLimit: 0,
          monthlyUncapped: true,
          dailyUsdLimit: 250,
        },
      });
      expect(res.statusCode).toBe(200);
      audit = await latestBudgetAudit();
      expect(audit.summary).toBe('dana@example.com: daily limit $25 to $250');
      expect(JSON.parse(audit.beforeJson ?? '{}').dailyUsdLimit).toBe(25);
      expect(JSON.parse(audit.afterJson ?? '{}').dailyUsdLimit).toBe(250);
    });
  });

  describe('M4: model catalog cache-write price and effective date', () => {
    it('exports Gemini 4 defaults and validates/normalizes dates in Zod schemas', () => {
      expect(DEFAULT_GEMINI_CACHE_WRITE_PRICING).toEqual({
        'gemini-4-neon': {
          cacheWriteUsdPer1m: 3.75,
          cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
        },
        'gemini-4-hydrogen': {
          cacheWriteUsdPer1m: 1.875,
          cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
        },
        'gemini-helium': {
          cacheWriteUsdPer1m: 1.875,
          cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
        },
      });
      expect(DEFAULT_MODEL_PRICING_MAP['gemini-4-neon']).toMatchObject({
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      });
      expect(DEFAULT_MODEL_PRICING_MAP['gemini-4-carbon']).toMatchObject({
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });
      expect(DEFAULT_MODEL_PRICING_MAP['gemini-4-argon']).toMatchObject({
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });

      const created = CreateModelCatalogInputSchema.parse({
        modelId: 'test-m4',
        displayName: 'Test M4',
        provider: 'google',
        tier: 'pro',
        inputUsdPer1m: 3,
        outputUsdPer1m: 15,
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12',
      });
      expect(created.cacheWriteUsdPer1m).toBe(3.75);
      expect(created.cacheWriteEffectiveAt).toBe('2027-01-12T00:00:00Z');

      const isoUpdated = UpdateModelCatalogInputSchema.parse({
        cacheWriteUsdPer1m: 0,
        cacheWriteEffectiveAt: '2027-01-12T07:00:00+07:00',
      });
      expect(isoUpdated.cacheWriteUsdPer1m).toBe(0);
      expect(isoUpdated.cacheWriteEffectiveAt).toBe('2027-01-12T00:00:00.000Z');

      expect(
        UpdateModelCatalogInputSchema.parse({ cacheWriteEffectiveAt: '' }).cacheWriteEffectiveAt,
      ).toBeNull();
      expect(
        UpdateModelCatalogInputSchema.safeParse({ cacheWriteUsdPer1m: -0.01 }).success,
      ).toBe(false);
      expect(
        UpdateModelCatalogInputSchema.safeParse({ cacheWriteUsdPer1m: 10_000.01 }).success,
      ).toBe(false);
      expect(
        UpdateModelCatalogInputSchema.safeParse({ cacheWriteEffectiveAt: 'not-a-date' }).success,
      ).toBe(false);
      expect(
        UpdateModelCatalogInputSchema.safeParse({ cacheWriteEffectiveAt: '2027-02-30' }).success,
      ).toBe(false);

      expect(ModelCatalogEntrySchema.parse(DEFAULT_MODEL_PRICING_MAP['gemini-4-neon'])).toMatchObject(
        {
          cacheWriteUsdPer1m: 3.75,
          cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
        },
      );
    });

    it('declares additive PG columns in db/schema.sql and pgRepository.ts before indexes', () => {
      const beforeIndexes = SCHEMA_SQL.slice(0, SCHEMA_SQL.search(/^CREATE (?:UNIQUE )?INDEX/m));
      for (const [col, type] of [
        ['cache_write_usd_per_1m', 'NUMERIC(12, 6)'],
        ['cache_write_effective_at', 'TIMESTAMPTZ'],
      ] as const) {
        expect(SCHEMA_SQL).toContain(col);
        expect(beforeIndexes).toContain(
          `ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS ${col} ${type};`,
        );
        expect(PG_REPO_TS).toContain(
          `ALTER TABLE model_catalog ADD COLUMN IF NOT EXISTS ${col} ${type};`,
        );
      }
    });

    it('persists, upgrades, backfills without overwriting admin values, and syncs to Redis and API audit', async () => {
      const dir = makeTempDir('agy-r1-m4-');
      const dbFile = path.join(dir, 'cp.db');
      const repo = new SqliteControlPlaneRepository(dbFile);
      await repo.init();
      await repo.createModel({
        modelId: 'legacy-m',
        displayName: 'Legacy Model',
        provider: 'google',
        tier: 'pro',
        inputUsdPer1m: 3,
        outputUsdPer1m: 15,
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      });
      await repo.close();

      // Simulate older SQLite DB lacking the two columns
      const rawDb = new DatabaseSync(dbFile);
      rawDb.exec('ALTER TABLE model_catalog DROP COLUMN cache_write_usd_per_1m;');
      rawDb.exec('ALTER TABLE model_catalog DROP COLUMN cache_write_effective_at;');
      rawDb.close();

      const upgraded = new SqliteControlPlaneRepository(dbFile);
      await upgraded.init();
      expect(await upgraded.getModel('legacy-m')).toMatchObject({
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });
      await upgraded.close();

      // API + Redis + bootstrap backfill
      const { client: mockRedis, hashes } = createMockRedis();
      activeApp = await buildApp(
        {
          sqlitePath: ':memory:',
          seedMode: 'bootstrap',
          authMode: 'dev_open',
        },
        { redisClient: mockRedis },
      );
      const neon = await activeApp.services.repo.getModel('gemini-4-neon');
      expect(neon).toMatchObject({
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      });
      expect(hashes.get('agy:model:gemini-4-neon')).toMatchObject({
        cache_write_usd_per_1m: '3.75',
        cache_write_effective_at: '2027-01-12T00:00:00Z',
      });
      expect(hashes.get('agy:model:gemini-4-carbon')).toMatchObject({
        cache_write_usd_per_1m: '',
        cache_write_effective_at: '',
      });

      // Backfill fills null/null rows, preserves explicit admin override (including 0)
      await activeApp.services.repo.updateModel('gemini-4-neon', {
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });
      await activeApp.services.repo.updateModel('gemini-4-hydrogen', {
        cacheWriteUsdPer1m: 0,
        cacheWriteEffectiveAt: null,
      });
      await bootstrapProductionData(activeApp.services.repo, activeApp.services.config);
      expect(await activeApp.services.repo.getModel('gemini-4-neon')).toMatchObject({
        cacheWriteUsdPer1m: 3.75,
        cacheWriteEffectiveAt: '2027-01-12T00:00:00Z',
      });
      expect(await activeApp.services.repo.getModel('gemini-4-hydrogen')).toMatchObject({
        cacheWriteUsdPer1m: 0,
        cacheWriteEffectiveAt: null,
      });
      expect(
        BudgetEngine['serializeModelForRedis'](
          (await activeApp.services.repo.getModel('gemini-4-hydrogen'))!,
        ),
      ).toMatchObject({
        cache_write_usd_per_1m: '0',
        cache_write_effective_at: '',
      });

      // POST / PATCH /api/v1/models and audit trail
      const createdRes = await activeApp.app.inject({
        method: 'POST',
        url: '/api/v1/models',
        payload: {
          modelId: 'custom-cw',
          displayName: 'Custom CW',
          provider: 'google',
          tier: 'pro',
          enabled: false,
          inputUsdPer1m: 2,
          outputUsdPer1m: 10,
          cacheWriteUsdPer1m: 2.5,
          cacheWriteEffectiveAt: '2027-02-01',
        },
      });
      expect(createdRes.statusCode).toBe(201);
      expect(createdRes.json()).toMatchObject({
        cacheWriteUsdPer1m: 2.5,
        cacheWriteEffectiveAt: '2027-02-01T00:00:00Z',
      });

      const patchRes = await activeApp.app.inject({
        method: 'PATCH',
        url: '/api/v1/models/custom-cw',
        payload: {
          cacheWriteUsdPer1m: null,
          cacheWriteEffectiveAt: null,
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json()).toMatchObject({
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });
      expect(hashes.get('agy:model:custom-cw')).toMatchObject({
        cache_write_usd_per_1m: '',
        cache_write_effective_at: '',
      });
      const audits = await activeApp.services.repo.listAdminAuditEvents({
        action: 'model.update',
        limit: 1,
      });
      expect(JSON.parse(audits.events[0]!.beforeJson ?? '{}')).toMatchObject({
        cacheWriteUsdPer1m: 2.5,
        cacheWriteEffectiveAt: '2027-02-01T00:00:00Z',
      });
      expect(JSON.parse(audits.events[0]!.afterJson ?? '{}')).toMatchObject({
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
      });
    });

    it('rejects MIN_VERSION_TOO_HIGH on tenant config import before writing (both dryRun and live)', async () => {
      const dir = makeTempDir('agy-r1-import-');
      activeApp = await buildApp({
        nodeEnv: 'test',
        logLevel: 'silent',
        databaseUrl: '',
        sqlitePath: path.join(dir, 'r1-import-minver.db'),
        redisUrl: '',
        litellmInternalUrl: '',
        seedMode: 'bootstrap',
        authMode: 'dev_open',
        webDistDir: path.join(dir, 'no-web'),
      });
      const exported = (
        await activeApp.app.inject({ method: 'GET', url: '/api/v1/ops/export-config' })
      ).json();
      const payload = {
        ...exported,
        organizations: [
          ...exported.organizations,
          { orgId: 'org-should-not-commit', name: 'Should Not Commit', costCenter: null, active: true },
        ],
        opsSettings: {
          ...exported.opsSettings,
          minClientVersion: '99.0.0',
        },
      };
      const dryRes = await activeApp.app.inject({
        method: 'POST',
        url: '/api/v1/ops/import-config?dryRun=true',
        payload,
      });
      expect(dryRes.statusCode).toBe(400);
      expect(dryRes.json().code).toBe('MIN_VERSION_TOO_HIGH');

      const liveRes = await activeApp.app.inject({
        method: 'POST',
        url: '/api/v1/ops/import-config',
        payload,
      });
      expect(liveRes.statusCode).toBe(400);
      expect(liveRes.json().code).toBe('MIN_VERSION_TOO_HIGH');
      expect(await activeApp.services.repo.getOrganization('org-should-not-commit')).toBeNull();
    });
  });
});
