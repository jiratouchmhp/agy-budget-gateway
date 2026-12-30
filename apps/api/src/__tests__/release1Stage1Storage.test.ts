import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import {
  MAX_CONSUMED_REFRESH_TOKEN_HASHES,
  SqliteControlPlaneRepository,
  type ControlPlaneRepository,
} from '../db/repository.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r1-s1-'));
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
            if (/^\s*SELECT\b/i.test(sql)) {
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
      const schema = `r1s1_${crypto.randomBytes(4).toString('hex')}`;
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
  describe.skipIf(harness.skip)(`Release 1 Stage 1 repository (${harness.name})`, () => {
    let repo: ControlPlaneRepository;
    let reinit: () => Promise<void>;
    let execRaw: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
    let cleanup: () => Promise<void>;
    let userId: string;

    beforeAll(async () => {
      const ctx = await harness.setup();
      repo = ctx.repo;
      reinit = ctx.reinit;
      execRaw = ctx.execRaw;
      cleanup = ctx.cleanup;

      await repo.createOrganization({ orgId: 'org-1', name: 'Acme' });
      await repo.createBusinessUnit({ buId: 'bu-1', orgId: 'org-1', name: 'Engineering' });
      await repo.createTeam({
        teamId: 'team-1',
        orgId: 'org-1',
        buId: 'bu-1',
        name: 'Platform',
        managerEmail: 'mgr@acme.example',
      });
      const user = await repo.createUser({
        email: 'owner@acme.example',
        displayName: 'Alex Owner',
        orgId: 'org-1',
        buId: 'bu-1',
        teamId: 'team-1',
        role: 'org_admin',
      });
      userId = user.userId;
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    it('persists modelArmorToolResultPiAction with default leave_out and preserves on partial updates', async () => {
      const initial = await repo.getOpsSettings();
      expect(initial.modelArmorToolResultPiAction).toBe('leave_out');

      const updated = await repo.upsertOpsSettings({ modelArmorToolResultPiAction: 'stop_call' });
      expect(updated.modelArmorToolResultPiAction).toBe('stop_call');

      const partial = await repo.upsertOpsSettings({ cacheTargetPct: 77 });
      expect(partial.modelArmorToolResultPiAction).toBe('stop_call');

      const fetched = await repo.getOpsSettings();
      expect(fetched.modelArmorToolResultPiAction).toBe('stop_call');
      expect(fetched.cacheTargetPct).toBe(77);

      const reverted = await repo.upsertOpsSettings({ modelArmorToolResultPiAction: 'leave_out' });
      expect(reverted.modelArmorToolResultPiAction).toBe('leave_out');
    });

    it('upserts budget counter snapshots monotonically, deduplicates batches, filters, and prunes', async () => {
      expect(await repo.upsertBudgetCounterSnapshots([])).toBe(0);

      const count = await repo.upsertBudgetCounterSnapshots([
        {
          redisKey: 'agy:spend:ud:u1:2026-12-30',
          scopeType: 'user_daily',
          scopeId: 'u1',
          periodKey: '2026-12-30',
          spendMicroUsd: 500_000,
        },
        // Duplicate in same batch with higher spend should win without ON CONFLICT error
        {
          redisKey: 'agy:spend:ud:u1:2026-12-30',
          scopeType: 'user_daily',
          scopeId: 'u1',
          periodKey: '2026-12-30',
          spendMicroUsd: 900_000,
        },
        {
          redisKey: 'agy:spend:ud:u1:2026-12-29',
          scopeType: 'user_daily',
          scopeId: 'u1',
          periodKey: '2026-12-29',
          spendMicroUsd: 100_000,
        },
        {
          redisKey: 'agy:spend:tm:team-1:2026-12',
          scopeType: 'team_monthly',
          scopeId: 'team-1',
          periodKey: '2026-12',
          spendMicroUsd: 5_000_000_000,
        },
        {
          redisKey: 'agy:spend:om:org-1:2026-11',
          scopeType: 'org_monthly',
          scopeId: 'org-1',
          periodKey: '2026-11',
          spendMicroUsd: 2_000_000,
        },
      ]);
      expect(count).toBe(4);

      // Lower spend must never move a snapshot backwards; higher spend advances it
      await repo.upsertBudgetCounterSnapshots([
        {
          redisKey: 'agy:spend:ud:u1:2026-12-30',
          scopeType: 'user_daily',
          scopeId: 'u1',
          periodKey: '2026-12-30',
          spendMicroUsd: 250_000,
        },
        {
          redisKey: 'agy:spend:tm:team-1:2026-12',
          scopeType: 'team_monthly',
          scopeId: 'team-1',
          periodKey: '2026-12',
          spendMicroUsd: 6_500_000_000,
        },
      ]);

      const active = await repo.listBudgetCounterSnapshots({
        dayKey: '2026-12-30',
        monthKey: '2026-12',
      });
      expect(active.map((e) => [e.redisKey, e.spendMicroUsd])).toEqual([
        ['agy:spend:tm:team-1:2026-12', 6_500_000_000],
        ['agy:spend:ud:u1:2026-12-30', 900_000],
      ]);

      // Backdate one old row and verify prune deletes only rows older than cutoff
      if (harness.name === 'postgres') {
        await execRaw(
          "UPDATE budget_counter_snapshots SET updated_at = '2025-01-01T00:00:00.000Z'::timestamptz WHERE redis_key = $1",
          ['agy:spend:om:org-1:2026-11'],
        );
      } else {
        await execRaw(
          "UPDATE budget_counter_snapshots SET updated_at = '2025-01-01T00:00:00.000Z' WHERE redis_key = ?",
          ['agy:spend:om:org-1:2026-11'],
        );
      }
      const pruned = await repo.pruneBudgetCounterSnapshots('2026-01-01T00:00:00.000Z');
      expect(pruned).toBe(1);
      const oldList = await repo.listBudgetCounterSnapshots({
        dayKey: '2026-12-29',
        monthKey: '2026-11',
      });
      expect(oldList.map((e) => e.redisKey)).toEqual(['agy:spend:ud:u1:2026-12-29']);
    });

    it('creates directory sync text-cast expression indexes on Postgres', async () => {
      if (harness.name !== 'postgres') return;
      const rows = await execRaw(
        `SELECT indexname FROM pg_indexes
         WHERE schemaname = current_schema()
           AND indexname = ANY($1::text[])
         ORDER BY indexname ASC`,
        [[
          'idx_users_user_id_text',
          'idx_user_identities_user_id_text',
          'idx_user_team_memberships_user_id_text',
        ]],
      );
      expect(rows.map((r) => r.indexname)).toEqual([
        'idx_user_identities_user_id_text',
        'idx_user_team_memberships_user_id_text',
        'idx_users_user_id_text',
      ]);
    });

    it('stores eval_runner keys with v1.1.0-compatible auth_phase, isolates filters, migrates legacy rows, and deletes cleanly', async () => {
      const futureIso = new Date(Date.now() + 86_400_000).toISOString();
      const pastIso = new Date(Date.now() - 86_400_000).toISOString();

      const p1 = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-p1',
        litellmKeyHash: `hash-p1-${crypto.randomUUID()}`,
        keyAlias: 'alias-p1',
        authPhase: 'phase1_portal',
        expiresAt: futureIso,
      });
      const p2 = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-p2',
        litellmKeyHash: `hash-p2-${crypto.randomUUID()}`,
        keyAlias: 'alias-p2',
        authPhase: 'phase2_broker',
        expiresAt: futureIso,
      });
      const evActive = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-ev1',
        litellmKeyHash: `hash-ev1-${crypto.randomUUID()}`,
        keyAlias: 'alias-ev-active',
        authPhase: 'eval_runner',
        expiresAt: futureIso,
      });
      const evRevoked = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-ev2',
        litellmKeyHash: `hash-ev2-${crypto.randomUUID()}`,
        keyAlias: 'alias-ev-revoked',
        authPhase: 'eval_runner',
        expiresAt: futureIso,
        revokedAt: pastIso,
        revokedReason: 'done',
      });
      const evExpired = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-ev3',
        litellmKeyHash: `hash-ev3-${crypto.randomUUID()}`,
        keyAlias: 'alias-ev-expired',
        authPhase: 'eval_runner',
        expiresAt: pastIso,
      });
      const p2Revoked = await repo.createIssuedKey({
        userId,
        keyPrefix: 'sk-p2r',
        litellmKeyHash: `hash-p2r-${crypto.randomUUID()}`,
        keyAlias: 'alias-p2-revoked',
        authPhase: 'phase2_broker',
        expiresAt: futureIso,
        revokedAt: pastIso,
      });

      expect(evActive.authPhase).toBe('eval_runner');

      // Raw DB row stores phase2_broker + is_eval_runner = true/1 for v1.1.0 rollback compatibility
      const rawRows =
        harness.name === 'postgres'
          ? await execRaw(
              'SELECT auth_phase, is_eval_runner FROM issued_keys WHERE key_id::text = $1',
              [evActive.keyId],
            )
          : await execRaw('SELECT auth_phase, is_eval_runner FROM issued_keys WHERE key_id = ?', [
              evActive.keyId,
            ]);
      expect(rawRows[0]?.auth_phase).toBe('phase2_broker');
      expect(Boolean(rawRows[0]?.is_eval_runner)).toBe(true);

      // Postgres CHECK constraint matches v1.1.0 (rejects raw 'eval_runner')
      if (harness.name === 'postgres') {
        await expect(
          execRaw(
            `INSERT INTO issued_keys (user_id, key_prefix, litellm_key_hash, key_alias, auth_phase, expires_at)
             VALUES ($1::uuid, 'sk-bad', $2, 'alias-bad', 'eval_runner', NOW() + INTERVAL '1 hour')`,
            [userId, `hash-bad-${crypto.randomUUID()}`],
          ),
        ).rejects.toThrow();

        // Simulate legacy table with eval_runner allowed and verify re-init migrates it before restoring CHECK
        const legacyId = crypto.randomUUID();
        await execRaw('ALTER TABLE issued_keys DROP CONSTRAINT issued_keys_auth_phase_check');
        await execRaw(
          `INSERT INTO issued_keys (key_id, user_id, key_prefix, litellm_key_hash, key_alias, auth_phase, is_eval_runner, expires_at)
           VALUES ($1::uuid, $2::uuid, 'sk-leg', $3, 'alias-leg', 'eval_runner', FALSE, NOW() + INTERVAL '1 hour')`,
          [legacyId, userId, `hash-leg-${crypto.randomUUID()}`],
        );
        await reinit();
        const migrated = await repo.getIssuedKeyById(legacyId);
        expect(migrated?.authPhase).toBe('eval_runner');
        const migratedRaw = await execRaw(
          'SELECT auth_phase, is_eval_runner FROM issued_keys WHERE key_id::text = $1',
          [legacyId],
        );
        expect(migratedRaw[0]?.auth_phase).toBe('phase2_broker');
        expect(migratedRaw[0]?.is_eval_runner).toBe(true);
        await repo.deleteIssuedKeysByIds([legacyId]);
      } else {
        const legacyId = crypto.randomUUID();
        await execRaw(
          `INSERT INTO issued_keys (key_id, user_id, key_prefix, litellm_key_hash, key_alias, auth_phase, is_eval_runner, expires_at, created_at)
           VALUES (?, ?, 'sk-leg', ?, 'alias-leg', 'eval_runner', 0, ?, ?)`,
          [legacyId, userId, `hash-leg-${crypto.randomUUID()}`, futureIso, pastIso],
        );
        await reinit();
        const migrated = await repo.getIssuedKeyById(legacyId);
        expect(migrated?.authPhase).toBe('eval_runner');
        await repo.deleteIssuedKeysByIds([legacyId]);
      }

      // Filtering isolation
      const defaultKeys = await repo.listIssuedKeys({ userId });
      expect(defaultKeys.map((k) => k.keyId).sort()).toEqual([p1.keyId, p2.keyId, p2Revoked.keyId].sort());

      const p2Only = await repo.listIssuedKeys({ userId, authPhase: 'phase2_broker' });
      expect(p2Only.map((k) => k.keyId).sort()).toEqual([p2.keyId, p2Revoked.keyId].sort());

      const evalOnly = await repo.listIssuedKeys({ userId, authPhase: 'eval_runner' });
      expect(evalOnly.map((k) => k.keyId).sort()).toEqual(
        [evActive.keyId, evRevoked.keyId, evExpired.keyId].sort(),
      );

      const allKeys = await repo.listIssuedKeys({ userId, includeEvaluationKeys: true });
      expect(allKeys).toHaveLength(6);

      // Counts exclude eval keys unless authPhase === 'eval_runner'
      expect((await repo.countActiveKeysByUser({ userIds: [userId] })).get(userId)).toBe(2);
      expect(
        (await repo.countActiveKeysByUser({ userIds: [userId], authPhase: 'phase2_broker' })).get(
          userId,
        ),
      ).toBe(1);
      expect(
        (await repo.countActiveKeysByUser({ userIds: [userId], authPhase: 'eval_runner' })).get(
          userId,
        ),
      ).toBe(1);
      expect((await repo.countActiveKeysByUser()).get(userId)).toBe(2);
      expect(await repo.countActivePhase1Keys()).toBe(1);
      expect(await repo.getActiveKeyCountsSummary()).toEqual({
        activePhase1Keys: 1,
        activeLoopbackKeys: 1,
        expiringWithin7dKeys: 2,
      });

      // deleteInactiveEvalKeys removes only revoked/expired eval keys
      const deletedInactive = await repo.deleteInactiveEvalKeys();
      expect(deletedInactive).toBe(2);
      expect(await repo.getIssuedKeyById(evActive.keyId)).not.toBeNull();
      expect(await repo.getIssuedKeyById(p2Revoked.keyId)).not.toBeNull();

      // deleteIssuedKeysByIds handles duplicates, empty, and non-matching IDs safely
      expect(await repo.deleteIssuedKeysByIds([])).toBe(0);
      const deletedByIds = await repo.deleteIssuedKeysByIds([
        p1.keyId,
        p1.keyId,
        'not-a-real-key-id',
        evActive.keyId,
      ]);
      expect(deletedByIds).toBe(2);
      expect(await repo.getIssuedKeyById(p1.keyId)).toBeNull();
      expect(await repo.getIssuedKeyById(evActive.keyId)).toBeNull();
    });

    it('populates ownerEmail and ownerDisplayName on admin API tokens via LEFT JOIN', async () => {
      const owned = await repo.createAdminApiToken({
        name: 'Owned Token',
        tokenPrefix: 'pat_agy_owned1',
        tokenHash: `tokhash-owned-${crypto.randomUUID()}`,
        role: 'org_admin',
        ownerUserId: userId,
      });
      const orphan = await repo.createAdminApiToken({
        name: 'Orphan Token',
        tokenPrefix: 'pat_agy_orphan',
        tokenHash: `tokhash-orphan-${crypto.randomUUID()}`,
        role: 'org_admin',
        ownerUserId: null,
      });

      expect(owned.ownerEmail).toBe('owner@acme.example');
      expect(owned.ownerDisplayName).toBe('Alex Owner');
      expect(orphan.ownerEmail).toBeNull();
      expect(orphan.ownerDisplayName).toBeNull();

      const fetched = await repo.getAdminApiTokenById(owned.tokenId);
      expect(fetched?.ownerEmail).toBe('owner@acme.example');
      expect(fetched?.ownerDisplayName).toBe('Alex Owner');

      const listed = await repo.listAdminApiTokens({ status: 'active', search: 'token' });
      const byId = new Map(listed.map((t) => [t.tokenId, t]));
      expect(byId.get(owned.tokenId)?.ownerEmail).toBe('owner@acme.example');
      expect(byId.get(owned.tokenId)?.ownerDisplayName).toBe('Alex Owner');
      expect(byId.get(orphan.tokenId)?.ownerEmail).toBeNull();
      expect(byId.get(orphan.tokenId)?.ownerDisplayName).toBeNull();

      const revoked = await repo.revokeAdminApiToken(owned.tokenId);
      expect(revoked?.status).toBe('revoked');
      expect(revoked?.ownerEmail).toBe('owner@acme.example');
    });

    it('lists expired SOC eval suites matching purgeSocEvalSuitesOlderThan', async () => {
      const makeCase = () => ({
        title: 'Task',
        category: 'bug_fix' as const,
        language: 'typescript' as const,
        executionMode: 'agent_workspace' as const,
        promptText: 'Check',
        workspaceFiles: [],
        testCode: null,
        allowedPackages: [],
        expectedTools: [],
        baseline: null,
        hiddenTests: [],
        testRunner: 'node' as const,
      });
      const past = new Date(Date.now() - 86_400_000).toISOString();
      const future = new Date(Date.now() + 10 * 86_400_000).toISOString();
      const cutoff = new Date(Date.now() - 30 * 86_400_000).toISOString();

      const expiredSoc = await repo.createEvalSuite({
        name: 'Expired SOC',
        description: '',
        sourceMode: 'logs_soc',
        containsSocPrompt: true,
        sourceBuId: 'bu-1',
        expiresAt: past,
        createdBy: 'owner@acme.example',
        cases: [makeCase()],
      });
      const oldSoc = await repo.createEvalSuite({
        name: 'Old SOC',
        description: '',
        sourceMode: 'logs_soc',
        containsSocPrompt: true,
        sourceBuId: 'bu-1',
        expiresAt: null,
        createdBy: 'owner@acme.example',
        cases: [makeCase()],
      });
      if (harness.name === 'postgres') {
        await execRaw(
          "UPDATE eval_suites SET created_at = '2025-01-01T00:00:00.000Z'::timestamptz WHERE suite_id = $1",
          [oldSoc.suiteId],
        );
      } else {
        await execRaw(
          "UPDATE eval_suites SET created_at = '2025-01-01T00:00:00.000Z' WHERE suite_id = ?",
          [oldSoc.suiteId],
        );
      }
      const freshSoc = await repo.createEvalSuite({
        name: 'Fresh SOC',
        description: '',
        sourceMode: 'logs_soc',
        containsSocPrompt: true,
        sourceBuId: 'bu-1',
        expiresAt: future,
        createdBy: 'owner@acme.example',
        cases: [makeCase()],
      });
      const expiredNonSoc = await repo.createEvalSuite({
        name: 'Expired Non-SOC',
        description: '',
        sourceMode: 'scratch',
        containsSocPrompt: false,
        sourceBuId: null,
        expiresAt: past,
        createdBy: 'owner@acme.example',
        cases: [makeCase()],
      });

      const listed = await repo.listExpiredSocEvalSuites(cutoff);
      expect(listed.map((s) => s.suiteId).sort()).toEqual(
        [expiredSoc.suiteId, oldSoc.suiteId].sort(),
      );
      expect(listed.find((s) => s.suiteId === oldSoc.suiteId)).toEqual({
        suiteId: oldSoc.suiteId,
        name: 'Old SOC',
        expiresAt: null,
      });
      expect(listed.find((s) => s.suiteId === expiredSoc.suiteId)?.expiresAt).not.toBeNull();

      const purged = await repo.purgeSocEvalSuitesOlderThan(cutoff);
      expect(purged).toBe(2);
      expect(await repo.listExpiredSocEvalSuites(cutoff)).toEqual([]);
      expect(await repo.getEvalSuite(freshSoc.suiteId)).not.toBeNull();
      expect(await repo.getEvalSuite(expiredNonSoc.suiteId)).not.toBeNull();
    });

    it('tracks consumedRefreshTokenHashes (capped at 5) and honors keepPrevRefreshTokenHash', async () => {
      const expires = new Date(Date.now() + 14 * 86_400_000).toISOString();
      const dev = await repo.createEnrolledDevice({
        userId,
        deviceName: 'Laptop',
        os: 'linux',
        arch: 'x64',
        clientVersion: '1.2.0',
        publicJwkJson: '{}',
        jwkThumbprint: `jkt-${crypto.randomUUID()}`,
        refreshTokenHash: 'h1',
        refreshExpiresAt: expires,
      });
      expect(dev.consumedRefreshTokenHashes).toEqual([]);

      // Normal rotation h1 -> h2: prev = h1, consumed = []
      const r1 = await repo.rotateDeviceRefreshToken(dev.deviceId, {
        expectedRefreshTokenHash: 'h1',
        newRefreshTokenHash: 'h2',
        newRefreshExpiresAt: expires,
      });
      expect(r1?.refreshTokenHash).toBe('h2');
      expect(r1?.prevRefreshTokenHash).toBe('h1');
      expect(r1?.consumedRefreshTokenHashes).toEqual([]);
      const prevRotatedAt1 = r1?.prevRefreshRotatedAt;

      // Retry with keepPrevRefreshTokenHash: h2 -> h2_retry, prev stays h1, consumed stays []
      const retry = await repo.rotateDeviceRefreshToken(dev.deviceId, {
        expectedRefreshTokenHash: 'h2',
        newRefreshTokenHash: 'h2_retry',
        newRefreshExpiresAt: expires,
        keepPrevRefreshTokenHash: true,
        lastSeenAt: new Date(Date.now() + 60_000).toISOString(),
      });
      expect(retry?.refreshTokenHash).toBe('h2_retry');
      expect(retry?.prevRefreshTokenHash).toBe('h1');
      expect(retry?.prevRefreshRotatedAt).toBe(prevRotatedAt1);
      expect(retry?.consumedRefreshTokenHashes).toEqual([]);

      // Mismatched expectedRefreshTokenHash returns null
      expect(
        await repo.rotateDeviceRefreshToken(dev.deviceId, {
          expectedRefreshTokenHash: 'wrong',
          newRefreshTokenHash: 'h_nope',
          newRefreshExpiresAt: expires,
        }),
      ).toBeNull();

      // Normal advancement h2_retry -> h3: prev = h2_retry, h1 moves into consumed
      const r2 = await repo.rotateDeviceRefreshToken(dev.deviceId, {
        expectedRefreshTokenHash: 'h2_retry',
        newRefreshTokenHash: 'h3',
        newRefreshExpiresAt: expires,
      });
      expect(r2?.prevRefreshTokenHash).toBe('h2_retry');
      expect(r2?.consumedRefreshTokenHashes).toEqual(['h1']);

      // Rotate 6 more times to verify cap of 5 (oldest-to-newest)
      let current = 'h3';
      for (const next of ['h4', 'h5', 'h6', 'h7', 'h8', 'h9']) {
        const res = await repo.rotateDeviceRefreshToken(dev.deviceId, {
          expectedRefreshTokenHash: current,
          newRefreshTokenHash: next,
          newRefreshExpiresAt: expires,
        });
        expect(res).not.toBeNull();
        current = next;
      }
      const latest = await repo.getEnrolledDevice(dev.deviceId);
      expect(latest?.refreshTokenHash).toBe('h9');
      expect(latest?.prevRefreshTokenHash).toBe('h8');
      expect(latest?.consumedRefreshTokenHashes).toHaveLength(MAX_CONSUMED_REFRESH_TOKEN_HASHES);
      expect(latest?.consumedRefreshTokenHashes).toEqual(['h3', 'h4', 'h5', 'h6', 'h7']);

      // Public list must never expose consumedRefreshTokenHashes
      const listed = await repo.listEnrolledDevices({ userId });
      expect('consumedRefreshTokenHashes' in listed.items[0]!).toBe(false);
    });

    it('persists, mirrors, preserves, and clears lastSyncFailedAt and lastSyncError on IdP config and sources', async () => {
      const initial = await repo.getIdpConfig();
      expect(initial.lastSyncFailedAt).toBeNull();
      expect(initial.lastSyncError).toBeNull();

      const failedAt = '2026-12-30T02:00:00.000Z';
      const afterFail = await repo.updateIdpConfigSyncDiagnostics({
        lastSyncMode: 'directory_api_error',
        lastSyncGroupsDiscovered: 0,
        lastOffboardSkippedReason: 'Directory unreachable',
        lastSyncFailedAt: failedAt,
        lastSyncError: 'HTTP 503 from directory',
      });
      expect(afterFail.lastSyncFailedAt).toBe(failedAt);
      expect(afterFail.lastSyncError).toBe('HTTP 503 from directory');

      // Omitting failure fields on subsequent update preserves them
      const preserved = await repo.upsertIdpConfig({ syncIntervalMinutes: 30 });
      expect(preserved.lastSyncFailedAt).toBe(failedAt);
      expect(preserved.lastSyncError).toBe('HTTP 503 from directory');

      // Primary source mirrors failure fields
      const sources = await repo.listIdpSources();
      expect(sources.length).toBeGreaterThanOrEqual(1);
      const primary = sources.find((s) => s.isPrimary)!;
      expect(primary.lastSyncFailedAt).toBe(failedAt);
      expect(primary.lastSyncError).toBe('HTTP 503 from directory');

      // Clearing via updateIdpSource mirrors back to idp_config
      const clearedSource = await repo.updateIdpSource(primary.sourceId, {
        lastSyncFailedAt: null,
        lastSyncError: null,
      });
      expect(clearedSource?.lastSyncFailedAt).toBeNull();
      expect(clearedSource?.lastSyncError).toBeNull();

      const reloadedCfg = await repo.getIdpConfig();
      expect(reloadedCfg.lastSyncFailedAt).toBeNull();
      expect(reloadedCfg.lastSyncError).toBeNull();

      // Secondary source tracks its own failure state independently
      const secondary = await repo.createIdpSource({
        name: 'Secondary',
        provider: 'generic_oidc',
        isPrimary: false,
      });
      expect(secondary.lastSyncFailedAt).toBeNull();
      expect(secondary.lastSyncError).toBeNull();
      const updatedSec = await repo.updateIdpSource(secondary.sourceId, {
        lastSyncFailedAt: failedAt,
        lastSyncError: 'Secondary error',
      });
      expect(updatedSec?.lastSyncFailedAt).toBe(failedAt);
      expect(updatedSec?.lastSyncError).toBe('Secondary error');
      expect((await repo.getIdpConfig()).lastSyncFailedAt).toBeNull();
    });
  });
}
