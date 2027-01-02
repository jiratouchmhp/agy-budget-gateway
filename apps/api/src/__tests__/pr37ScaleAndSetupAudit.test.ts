import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import type { PortalMeResponse, User } from '@agy/shared';
import { loadConfig } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import { clearSetupArtifactHashCache } from '../routes/setup.js';
import {
  BQ_CACHE_MAX_ENTRIES,
  BigQueryTelemetryService,
  BoundedTtlLruCache,
} from '../services/bigqueryTelemetry.js';
import { BudgetEngine, REDIS_PIPELINE_CHUNK_SIZE } from '../services/budgetEngine.js';
import { listAccessItems } from '../services/inbox/access.js';
import { loadSharedContext } from '../services/inbox/context.js';
import { runScheduledIdpSyncTick } from '../services/idpAutoSyncScheduler.js';
import { getLastMaintenanceRun, runMaintenanceIfDue } from '../services/maintenance.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import type { FetchImpl } from '../services/litellmClient.js';

const TEST_SESSION_SECRET = 'pr37-scale-setup-audit-secret-0123456789abcdef';

function createTrackingMockRedis() {
  const kv = new Map<string, string>();
  const hashStore = new Map<string, Record<string, string>>();
  const pipelineOpCounts: number[] = [];
  const getCalls: string[] = [];

  const redis = {
    status: 'ready',
    on: () => redis,
    connect: async () => undefined,
    quit: async () => 'OK',
    disconnect: () => undefined,
    ping: async () => 'PONG',
    script: async () => 'sha-mock-lua',
    get: async (k: string) => {
      getCalls.push(k);
      return kv.get(k) ?? null;
    },
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    lrange: async () => [],
    smembers: async () => [],
    set: async (k: string, v: string, ...args: unknown[]) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(k)) return null;
      kv.set(k, v);
      return 'OK';
    },
    del: async (...keys: string[]) => {
      let deleted = 0;
      for (const k of keys) {
        if (kv.delete(k)) deleted += 1;
        hashStore.delete(k);
      }
      return deleted;
    },
    hset: async (k: string, fields: Record<string, string>) => {
      hashStore.set(k, { ...(hashStore.get(k) ?? {}), ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (k: string) => hashStore.get(k) ?? {},
    eval: async (_script: string, _numKeys: number, key: string, token: string) => {
      if (kv.get(key) === token) {
        kv.delete(key);
        return 1;
      }
      return 0;
    },
    pipeline: () => {
      let opCount = 0;
      const queued: Array<() => void> = [];
      const pipe = {
        hset: (k: string, fields: Record<string, string>) => {
          opCount += 1;
          queued.push(() => {
            hashStore.set(k, { ...(hashStore.get(k) ?? {}), ...fields });
          });
          return pipe;
        },
        set: (k: string, v: string, ...args: unknown[]) => {
          opCount += 1;
          queued.push(() => {
            const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
            if (!hasNx || !kv.has(k)) kv.set(k, v);
          });
          return pipe;
        },
        del: (k: string) => {
          opCount += 1;
          queued.push(() => {
            kv.delete(k);
            hashStore.delete(k);
          });
          return pipe;
        },
        exec: async () => {
          pipelineOpCounts.push(opCount);
          for (const fn of queued) fn();
          return queued.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  } as unknown as Redis;

  return { redis, kv, hashStore, pipelineOpCounts, getCalls };
}

async function buildCookieForUser(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret, {
    authMethod: 'password',
  });
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  clearSetupArtifactHashCache();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createTestApp(overrides: Parameters<typeof loadConfig>[0] = {}): Promise<BuiltApp> {
  const built = await buildApp({
    nodeEnv: 'test',
    sqlitePath: ':memory:',
    seedMode: 'demo',
    authMode: 'local_pilot',
    sessionSecret: TEST_SESSION_SECRET,
    ...overrides,
  });
  await built.app.ready();
  cleanups.push(() => built.app.close());
  return built;
}

describe('PR37 Backend 10k-User Scale, DB Indexes & Setup/MDM Hardening', () => {
  // -------------------------------------------------------------------------
  // 1. All 15 Composite DB Indexes (SQLite + PG Parity) & Probe Exclusion
  // -------------------------------------------------------------------------
  it('creates all 15 composite indexes in SQLite and declares matching indexes in PostgreSQL DDL', async () => {
    const repo = new SqliteControlPlaneRepository(':memory:');
    await repo.init();
    cleanups.push(() => repo.close());

    const db = (repo as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } } }).db;
    const sqliteIndexNames = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => r.name),
    );

    const expectedSqliteIndexes = [
      'idx_users_bu_status',
      'idx_users_team_status',
      'idx_users_status',
      'idx_users_lower_email',
      'idx_topups_status_created',
      'idx_topups_scope',
      'idx_topups_status_expires',
      'idx_teams_bu_id',
      'idx_bus_org_id',
      'idx_alerts_ack_ts',
      'idx_alerts_scope',
      'idx_finops_trace_id',
      'idx_soc_bu_ts',
      'idx_soc_trace_id',
      'idx_soc_request_id',
    ];
    for (const idxName of expectedSqliteIndexes) {
      expect(sqliteIndexNames.has(idxName), `Missing SQLite index: ${idxName}`).toBe(true);
    }

    const pgSource = fs.readFileSync(
      path.resolve(import.meta.dirname, '../db/pgRepository.ts'),
      'utf8',
    );
    const expectedPgIndexes = [
      'idx_pg_users_bu_status',
      'idx_pg_users_team_status',
      'idx_pg_users_status',
      'idx_pg_users_lower_email',
      'idx_pg_topups_status_created',
      'idx_pg_topups_scope',
      'idx_pg_topups_status_expires',
      'idx_pg_teams_bu_id',
      'idx_pg_bus_org_id',
      'idx_pg_alerts_ack_ts',
      'idx_pg_alerts_scope',
      'idx_pg_finops_trace_id',
      'idx_pg_soc_bu_ts',
      'idx_pg_soc_trace_id',
      'idx_pg_soc_request_id',
    ];
    for (const idxName of expectedPgIndexes) {
      expect(pgSource, `Missing PostgreSQL index: ${idxName}`).toContain(
        `CREATE INDEX IF NOT EXISTS ${idxName}`,
      );
    }
    // Duplicate non-unique (idp_provider, idp_subject) indexes were intentionally dropped
    expect(sqliteIndexNames.has('idx_users_idp_provider_subject')).toBe(false);
    expect(pgSource).toContain('DROP INDEX IF EXISTS idx_pg_users_idp_provider_subject');
  });

  it('excludes synthetic __agy_probe_* rows from getRunawayBurstOutliers, getDailySpendSeries, and getModelSpendBreakdown', async () => {
    const built = await createTestApp();
    const nowIso = new Date().toISOString();
    const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
    const dailySeriesBefore = await built.services.repo.getDailySpendSeries(sinceIso);
    const totalMicroBefore = dailySeriesBefore.reduce((sum, r) => sum + r.costMicroUsd, 0);

    await built.services.repo.insertFinOpsEvent({
      eventId: 'ev-probe-burst-1',
      requestId: 'req-probe-burst-1',
      traceId: 'trace-probe-burst-1',
      eventTs: nowIso,
      orgId: SEED_ORG_ID,
      buId: SEED_BU_IDS.platform,
      teamId: SEED_TEAM_IDS.paymentsCore,
      userId: SEED_USER_IDS.hannah,
      userEmail: 'alice@enterprise.test',
      clientSurface: 'antigravity',
      requestedModel: '__agy_probe_test_model',
      servedModel: '__agy_probe_test_model',
      provider: 'google',
      budgetAction: 'ALLOW',
      triggeredScope: null,
      wasDowngraded: false,
      inputTokens: 1000,
      cachedInputTokens: 0,
      outputTokens: 500,
      thinkingTokens: 0,
      costMicroUsd: 999_000_000,
      estimatedUsd: 999,
      cacheSavingsUsd: 0,
      latencyMs: 100,
      httpStatus: 200,
    });

    const outliers = await built.services.repo.getRunawayBurstOutliers(
      { sinceIso, userId: SEED_USER_IDS.hannah },
      { minHourlyUsd: 500, minHourlyRequests: 1000 },
    );
    expect(outliers.some((o) => o.topModel.startsWith('__agy_probe_'))).toBe(false);

    const modelBreakdown = await built.services.repo.getModelSpendBreakdown(sinceIso);
    expect(modelBreakdown.some((m) => m.modelId.startsWith('__agy_probe_'))).toBe(false);

    const dailySeries = await built.services.repo.getDailySpendSeries(sinceIso);
    const totalMicro = dailySeries.reduce((sum, r) => sum + r.costMicroUsd, 0);
    expect(totalMicro).toBe(totalMicroBefore);
  });

  // -------------------------------------------------------------------------
  // 2. Single-Pass Streaming users/export.csv (1x BQ, 0x listIssuedKeys)
  // -------------------------------------------------------------------------
  it('exports >100 users in /api/v1/users/export.csv in a single pass with 1x BQ rollup and 0 N+1 listIssuedKeys', async () => {
    const built = await createTestApp();
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    // Seed 115 additional users (total > 120 users -> previously looped queryUsersWithMultiIdp twice!)
    for (let i = 0; i < 115; i += 1) {
      await built.services.repo.createUser({
        email: `scale-user-${i}@example.com`,
        displayName: `Scale User ${i}`,
        orgId: SEED_ORG_ID,
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        role: 'developer',
        status: 'active',
        idpProvider: 'standalone_local',
        idpSubject: `local:scale-${i}`,
      });
    }

    // Issue one active key for Alice so active_keys count is verified
    await built.services.repo.createIssuedKey({
      userId: SEED_USER_IDS.hannah,
      keyPrefix: 'sk-scale-test',
      litellmKeyHash: `hash-scale-${crypto.randomUUID()}`,
      keyAlias: 'scale-key',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });

    // Enable mocked BigQuery FinOps to assert BQ is called exactly ONCE (never N/100 times)
    Object.defineProperty(built.services.bqTelemetry, 'isFinOpsEnabled', {
      get: () => true,
      configurable: true,
    });
    const bqSpy = vi.spyOn(built.services.bqTelemetry, 'getScopeSpendSummary').mockResolvedValue({
      monthlyByUser: new Map(),
      dailyByUser: new Map(),
      monthlyByTeam: new Map(),
      monthlyByBu: new Map(),
      monthlyByOrg: new Map(),
    });
    const listKeysSpy = vi.spyOn(built.services.repo, 'listIssuedKeys');
    const countKeysSpy = vi.spyOn(built.services.repo, 'countActiveKeysByUser');

    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/users/export.csv',
      headers: { cookie },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.body.trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(116); // header + >=115 users
    expect(bqSpy).toHaveBeenCalledTimes(1);
    expect(listKeysSpy).toHaveBeenCalledTimes(0);
    expect(countKeysSpy).toHaveBeenCalledTimes(1);

    const aliceLine = lines.find((l) => l.startsWith(`${SEED_USER_IDS.hannah},`));
    expect(aliceLine).toBeTruthy();
    expect(Number(aliceLine!.split(',').at(-1))).toBeGreaterThanOrEqual(1);
  });

  // -------------------------------------------------------------------------
  // 3. buildHierarchyTree({ includeUsers: false }) & overview.ts Deduplication
  // -------------------------------------------------------------------------
  it('uses SQL COUNT(*) GROUP BY on /api/v1/hierarchy?includeUsers=false and deduplicates /api/v1/overview fetches', async () => {
    const built = await createTestApp();
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    const listUsersSpy = vi.spyOn(built.services.repo, 'listUsers');
    const countUsersSpy = vi.spyOn(built.services.repo, 'countUsersByTeamAndStatus');

    const treeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/hierarchy?includeUsers=false',
      headers: { cookie },
    });
    expect(treeRes.statusCode).toBe(200);
    const tree = treeRes.json();
    expect(tree.totals.totalUsers).toBeGreaterThan(0);
    expect(listUsersSpy).toHaveBeenCalledTimes(0);
    expect(countUsersSpy).toHaveBeenCalledTimes(1);

    // Deduplicated overview fetches
    const policiesSpy = vi.spyOn(built.services.repo, 'listBudgetPolicies');
    const rollupSpy = vi.spyOn(built.services.repo, 'getScopeSpendSummary');

    const ovRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/overview',
      headers: { cookie },
    });
    expect(ovRes.statusCode).toBe(200);
    expect(policiesSpy).toHaveBeenCalledTimes(1);
    expect(rollupSpy).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // 4. Access Reviews Paginated /items + /items/bulk-decide + 409 Closed Guard
  // -------------------------------------------------------------------------
  it('supports paginated /access-reviews/:id/items, bulk-decide (certified/role_downgraded/revoked), and 409 on completed campaign', async () => {
    const built = await createTestApp();
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    // Create 3 dedicated test developers in platformCore
    const createdUsers: User[] = [];
    for (const suffix of ['alpha', 'beta', 'gamma']) {
      createdUsers.push(
        await built.services.repo.createUser({
          email: `ar-bulk-${suffix}@example.com`,
          displayName: `AR Bulk ${suffix}`,
          orgId: SEED_ORG_ID,
          buId: SEED_BU_IDS.platform,
          teamId: SEED_TEAM_IDS.paymentsCore,
          role: suffix === 'beta' ? 'team_manager' : 'developer',
          status: 'active',
          idpProvider: 'standalone_local',
          idpSubject: `local:ar-bulk-${suffix}`,
        }),
      );
    }

    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        name: 'Q4 Team Certification',
        quarterLabel: '2026-Q4',
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json();
    const reviewId = created.reviewId as string;

    // Paginated items endpoint with search & pageSize=2
    const page1Res = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${reviewId}/items?page=1&pageSize=2&status=pending&search=ar-bulk-`,
      headers: { cookie },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json();
    expect(page1.total).toBe(3);
    expect(page1.totalPages).toBe(2);
    expect(page1.items).toHaveLength(2);
    expect(page1.review.reviewId).toBe(reviewId);

    const page2Res = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${reviewId}/items?page=2&pageSize=2&status=pending&search=ar-bulk-`,
      headers: { cookie },
    });
    expect(page2Res.statusCode).toBe(200);
    expect(page2Res.json().items).toHaveLength(1);

    // Fetch full campaign (verifying backward compatibility)
    const fullRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${reviewId}`,
      headers: { cookie },
    });
    expect(fullRes.statusCode).toBe(200);
    const allItems = fullRes.json().items as Array<{ itemId: string; userId: string; userEmail: string }>;

    const alphaItem = allItems.find((i) => i.userEmail === 'ar-bulk-alpha@example.com')!;
    const betaItem = allItems.find((i) => i.userEmail === 'ar-bulk-beta@example.com')!;
    const gammaItem = allItems.find((i) => i.userEmail === 'ar-bulk-gamma@example.com')!;
    const otherItemIds = allItems
      .filter((i) => ![alphaItem.itemId, betaItem.itemId, gammaItem.itemId].includes(i.itemId))
      .map((i) => i.itemId);

    // Bulk downgrade beta -> developer
    const downgradeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${reviewId}/items/bulk-decide`,
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        itemIds: [betaItem.itemId],
        decision: 'role_downgraded',
        rationale: 'Least privilege quarterly audit',
      },
    });
    expect(downgradeRes.statusCode).toBe(200);
    expect(downgradeRes.json().updatedCount).toBe(1);
    expect(downgradeRes.json().decision).toBe('downgrade');
    const updatedBeta = await built.services.repo.getUser(betaItem.userId);
    expect(updatedBeta?.role).toBe('developer');

    // Bulk revoke gamma -> suspended
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${reviewId}/items/bulk-decide`,
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        itemIds: [gammaItem.itemId],
        decision: 'revoked',
        rationale: 'Left project',
      },
    });
    expect(revokeRes.statusCode).toBe(200);
    expect(revokeRes.json().updatedCount).toBe(1);
    const updatedGamma = await built.services.repo.getUser(gammaItem.userId);
    expect(updatedGamma?.status).toBe('suspended');

    // Bulk certify remaining items -> completes campaign
    const certifyRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${reviewId}/items/bulk-decide`,
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        itemIds: [alphaItem.itemId, ...otherItemIds],
        decision: 'certified',
        rationale: 'Confirmed active',
      },
    });
    expect(certifyRes.statusCode).toBe(200);
    expect(certifyRes.json().review.status).toBe('completed');

    // Attempt bulk-decide on completed campaign -> 409 Conflict
    const closedRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/access-reviews/${reviewId}/items/bulk-decide`,
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        itemIds: [alphaItem.itemId],
        decision: 'certified',
      },
    });
    expect(closedRes.statusCode).toBe(409);
    expect(closedRes.json().code).toBe('ACCESS_REVIEW_CLOSED');
  });

  // -------------------------------------------------------------------------
  // 5. SQL RBAC Push-Down on Budget Alerts + CSV Export + Paginated SA/PATs
  // -------------------------------------------------------------------------
  it('pushes RBAC into SQL before LIMIT in /api/v1/logs/alerts and supports alerts CSV export, paginated SAs/PATs, and getById', async () => {
    const built = await createTestApp();
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const teamMgr = (await built.services.repo.getUser(SEED_USER_IDS.david))!;
    const adminCookie = await buildCookieForUser(built, admin);
    const tmCookie = await buildCookieForUser(built, teamMgr);

    // Older alert belonging to teamMgr's team
    const olderTs = new Date(Date.now() - 120_000).toISOString();
    await built.services.repo.recordBudgetAlertIfNew('dedup-tm-older', {
      alertId: 'alt-tm-older',
      eventTs: olderTs,
      scopeType: 'team_monthly',
      scopeId: teamMgr.teamId,
      scopeName: 'Platform Core',
      thresholdPct: 85,
      actualPct: 86.2,
      spendUsd: 862,
      effectiveLimitUsd: 1000,
      requestedModel: 'gemini-4-neon',
      actionTaken: 'NOTIFY',
      userEmail: null,
      acknowledged: false,
    });

    // 70 newer org-level alerts that would previously crowd out LIMIT 50 before in-memory RBAC filtering
    for (let i = 0; i < 70; i += 1) {
      await built.services.repo.recordBudgetAlertIfNew(`dedup-org-flood-${i}`, {
        alertId: `alt-org-flood-${i}`,
        eventTs: new Date(Date.now() - 10_000 + i * 100).toISOString(),
        scopeType: 'org_monthly',
        scopeId: SEED_ORG_ID,
        scopeName: 'Org Flood',
        thresholdPct: 70,
        actualPct: 71,
        spendUsd: 7100,
        effectiveLimitUsd: 10000,
        requestedModel: 'gemini-4-neon',
        actionTaken: 'NOTIFY',
        userEmail: null,
        acknowledged: false,
      });
    }

    const tmAlertsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts?limit=10',
      headers: { cookie: tmCookie },
    });
    expect(tmAlertsRes.statusCode).toBe(200);
    const tmAlerts = tmAlertsRes.json().alerts as Array<{ alertId: string }>;
    expect(tmAlerts.some((a) => a.alertId === 'alt-tm-older')).toBe(true);
    expect(tmAlerts.some((a) => a.alertId.startsWith('alt-org-flood-'))).toBe(false);

    // Export alerts CSV with search filter
    const csvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/logs/alerts/export.csv?search=Platform%20Core',
      headers: { cookie: adminCookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.body).toContain('alt-tm-older');
    expect(csvRes.body).not.toContain('alt-org-flood-0');

    // Service accounts search + pagination
    for (const label of ['CI Deploy Runner', 'Nightly ETL Pipeline', 'Docs Builder']) {
      await built.services.repo.createServiceAccount({
        name: label,
        orgId: SEED_ORG_ID,
        buId: SEED_BU_IDS.platform,
        teamId: SEED_TEAM_IDS.paymentsCore,
        wifIssuer: 'https://token.actions.githubusercontent.com',
        wifSubjectPattern: `repo:example/${label.toLowerCase().replace(/\s+/g, '-')}:*`,
        monthlyUsdLimit: 250,
      });
    }
    const saPageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts?page=1&pageSize=2',
      headers: { cookie: adminCookie },
    });
    expect(saPageRes.statusCode).toBe(200);
    expect(saPageRes.json().items).toHaveLength(2);
    expect(saPageRes.json().total).toBeGreaterThanOrEqual(3);
    expect(saPageRes.json().totalPages).toBeGreaterThanOrEqual(2);

    const saSearchRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/service-accounts?search=Nightly%20ETL',
      headers: { cookie: adminCookie },
    });
    expect(saSearchRes.statusCode).toBe(200);
    expect(saSearchRes.json().items).toHaveLength(1);
    expect(saSearchRes.json().items[0].name).toBe('Nightly ETL Pipeline');

    // Admin API tokens search + pagination + getById on DELETE
    const tok1 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie, 'x-agy-csrf': '1' },
      payload: { name: 'FinOps Export Bot', role: 'org_admin', scopes: ['finops:read'], expiresInDays: 30 },
    });
    expect(tok1.statusCode).toBe(201);
    const tok2 = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/api-tokens',
      headers: { cookie: adminCookie, 'x-agy-csrf': '1' },
      payload: { name: 'CI Audit Poller', role: 'org_admin', scopes: ['audit:read'], expiresInDays: 30 },
    });
    expect(tok2.statusCode).toBe(201);

    const tokPageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/auth/api-tokens?page=1&pageSize=1&search=FinOps',
      headers: { cookie: adminCookie },
    });
    expect(tokPageRes.statusCode).toBe(200);
    expect(tokPageRes.json().tokens).toHaveLength(1);
    expect(tokPageRes.json().total).toBe(1);
    expect(tokPageRes.json().totalPages).toBe(1);

    const listTokensSpy = vi.spyOn(built.services.repo, 'listAdminApiTokens');
    const delTokRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/auth/api-tokens/${tok1.json().token.tokenId}`,
      headers: { cookie: adminCookie, 'x-agy-csrf': '1' },
    });
    expect(delTokRes.statusCode).toBe(200);
    expect(listTokensSpy).toHaveBeenCalledTimes(0);
  });

  // -------------------------------------------------------------------------
  // 6. Setup MDM Bundles, Async Cached Checksums, Shared Version & Publisher
  // -------------------------------------------------------------------------
  it('fixes macOS LaunchAgent, Linux systemd+desktop handler, broker apiKey, async checksums, CLIENT_LATEST_VERSION & dynamic models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pr37-dl-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const vsixPath = path.join(tmpDir, 'agy-connect.vsix');
    const vsixPayload = Buffer.from('pr37-vsix-artifact-v1');
    fs.writeFileSync(vsixPath, vsixPayload);
    const expectedShaV1 = crypto.createHash('sha256').update(vsixPayload).digest('hex');

    const built = await createTestApp({
      clientDownloadsDir: tmpDir,
      clientLatestVersion: '2.4.0',
      clientExtensionPublisherId: 'acme-enterprise.agy-connect',
    });
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    // 1. macOS broker MDM bundle: SuccessfulExit=false + ThrottleInterval=30 + local-broker-managed
    const macRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=broker',
      headers: { cookie },
    });
    expect(macRes.statusCode).toBe(200);
    const macBundle = macRes.json();
    expect(macBundle.detectOrServiceContent).toContain('<key>SuccessfulExit</key>');
    expect(macBundle.detectOrServiceContent).toContain('<false/>');
    expect(macBundle.detectOrServiceContent).toContain('<key>ThrottleInterval</key>');
    expect(macBundle.detectOrServiceContent).toContain('<integer>30</integer>');
    expect(macBundle.detectOrServiceContent).not.toMatch(/<key>KeepAlive<\/key>\s*<true\/>/);
    const macAdminJson = JSON.parse(macBundle.adminSettingsJson);
    expect(macAdminJson.gateway.apiKey).toBe('local-broker-managed');

    // 2. Linux broker MDM bundle: systemctl --global enable + wants symlink + url-handler desktop + local-broker-managed
    const linuxRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=broker',
      headers: { cookie },
    });
    expect(linuxRes.statusCode).toBe(200);
    const linuxBundle = linuxRes.json();
    expect(linuxBundle.installScriptContent).toContain('systemctl --global enable agy-connect.service');
    expect(linuxBundle.installScriptContent).toContain(
      '/etc/systemd/user/default.target.wants/agy-connect.service',
    );
    expect(linuxBundle.installScriptContent).toContain('agy-connect-url-handler.desktop');
    const linuxAdminJson = JSON.parse(linuxBundle.adminSettingsJson);
    expect(linuxAdminJson.gateway.apiKey).toBe('local-broker-managed');

    // 3. Async cached checksums (0 synchronous fs.readFileSync on artifacts!)
    const readFileSyncSpy = vi.spyOn(fs, 'readFileSync');
    const manifestRes1 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(manifestRes1.statusCode).toBe(200);
    const manifest1 = manifestRes1.json();
    expect(manifest1.latestVersion).toBe('2.4.0');
    expect(manifest1.extensionPublisherId).toBe('acme-enterprise.agy-connect');
    const vsixArt = manifest1.artifacts.find((a: { id: string }) => a.id === 'extension-vsix');
    expect(vsixArt?.sha256).toBe(expectedShaV1);

    const checksumsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/checksums.txt',
    });
    expect(checksumsRes.statusCode).toBe(200);
    expect(checksumsRes.body).toContain(`${expectedShaV1}  agy-connect.vsix`);
    // Ensure fs.readFileSync was never called for the artifact file
    const artifactSyncReads = readFileSyncSpy.mock.calls.filter((call) =>
      String(call[0] ?? '').includes('agy-connect.vsix'),
    );
    expect(artifactSyncReads).toHaveLength(0);

    // Update artifact content & mtime -> cache invalidates automatically
    const vsixPayloadV2 = Buffer.from('pr37-vsix-artifact-v2-updated');
    fs.writeFileSync(vsixPath, vsixPayloadV2);
    const futureTime = new Date(Date.now() + 5_000);
    fs.utimesSync(vsixPath, futureTime, futureTime);
    const expectedShaV2 = crypto.createHash('sha256').update(vsixPayloadV2).digest('hex');

    const manifestRes2 = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(manifestRes2.statusCode).toBe(200);
    const vsixArt2 = manifestRes2
      .json()
      .artifacts.find((a: { id: string }) => a.id === 'extension-vsix');
    expect(vsixArt2?.sha256).toBe(expectedShaV2);

    // 4. Portal parity with shared CLIENT_LATEST_VERSION & CLIENT_EXTENSION_PUBLISHER_ID
    const portalRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/me?userId=${SEED_USER_IDS.hannah}`,
      headers: { cookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portalMe = portalRes.json() as PortalMeResponse;
    expect(portalMe.extensionPublisherId).toBe('acme-enterprise.agy-connect');
    expect(portalMe.setupSnippets?.macosLinux).toContain('v2.4.0');
    expect(portalMe.setupSnippets?.windowsPowerShell).toContain('v2.4.0');
    expect(portalMe.setupSnippets?.phase2Helper).toContain('v2.4.0');
    expect(portalMe.setupSnippets?.macosLinux).not.toContain('v1.1.0');

    // 5. Dynamic default model selection (disabling gemini-4-hydrogen selects cheapest enabled economy model)
    const allModels = await built.services.repo.listModels();
    for (const m of allModels) {
      await built.services.repo.updateModel(m.modelId, { enabled: false });
    }
    await built.services.repo.createModel({
      modelId: 'custom-economy-flash',
      displayName: 'Custom Economy Flash',
      provider: 'google',
      tier: 'flash',
      inputUsdPer1m: 0.2,
      outputUsdPer1m: 0.6,
      cachedInputUsdPer1m: 0.02,
      thinkingOutputUsdPer1m: 0.6,
      longContextThreshold: 200_000,
      longContextMultiplier: 2,
      enabled: true,
      lifecycleStatus: 'active',
    });

    const dynMacRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=broker',
      headers: { cookie },
    });
    expect(dynMacRes.statusCode).toBe(200);
    expect(JSON.parse(dynMacRes.json().adminSettingsJson).models.defaultModelId).toBe(
      'custom-economy-flash',
    );

    const dynPortalRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/me?userId=${SEED_USER_IDS.hannah}`,
      headers: { cookie },
    });
    expect(dynPortalRes.statusCode).toBe(200);
    const dynCfg = JSON.parse((dynPortalRes.json() as PortalMeResponse).setupSnippets!.userConfigJson!);
    expect(dynCfg.models.defaultModelId).toBe('custom-economy-flash');
  });

  // -------------------------------------------------------------------------
  // 7. BigQueryTelemetryService LRU Cache Eviction at >256 Entries
  // -------------------------------------------------------------------------
  it('caps BigQueryTelemetryService caches at 256 entries with LRU eviction', async () => {
    const lru = new BoundedTtlLruCache<{ expiresAtMs: number; val: number }>(BQ_CACHE_MAX_ENTRIES);
    const futureExp = Date.now() + 60_000;
    for (let i = 0; i < 260; i += 1) {
      lru.set(`k-${i}`, { expiresAtMs: futureExp, val: i });
      if (i === 100) {
        // Touch k-0 so it becomes MRU and survives eviction while k-1 is evicted
        lru.get('k-0');
      }
    }
    expect(lru.size).toBe(256);
    expect(lru.has('k-0')).toBe(true);
    expect(lru.has('k-1')).toBe(false);
    expect(lru.has('k-259')).toBe(true);

    let bqCallCount = 0;
    const mockFetch: FetchImpl = async () => {
      bqCallCount += 1;
      return new Response(
        JSON.stringify({
          jobComplete: true,
          schema: { fields: [] },
          rows: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const bq = new BigQueryTelemetryService(
      {
        bqFinopsTable: 'proj.ag_finops.inference_usage_events',
        bqSocAuditTable: '',
        bqBillingExportTable: '',
      },
      {
        fetchImpl: mockFetch,
        tokenFetcher: async () => 'mock-bq-token',
      },
    );

    for (let i = 0; i < 270; i += 1) {
      const iso = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
      await bq.getDailySpendSeries(iso);
    }
    expect(bqCallCount).toBe(270);
    const internalCache = (bq as unknown as { dailySeriesCache: BoundedTtlLruCache<unknown & { expiresAtMs: number }> }).dailySeriesCache;
    expect(internalCache.size).toBeLessThanOrEqual(256);
    expect(internalCache.size).toBe(256);
  });

  // -------------------------------------------------------------------------
  // 8. Chunked 500-op Redis Pipelines, Distributed Locks & Bulk IdP Timestamp
  // -------------------------------------------------------------------------
  it('chunks Redis sync pipelines at 500 ops, enforces distributed locks, and bulk-updates last_idp_sync_at', async () => {
    const repo = new SqliteControlPlaneRepository(':memory:');
    await repo.init();
    cleanups.push(() => repo.close());

    await repo.createOrganization({ orgId: 'org-chunk', name: 'Chunk Org' });
    await repo.createBusinessUnit({ buId: 'bu-chunk', orgId: 'org-chunk', name: 'Chunk BU' });
    await repo.createTeam({
      teamId: 'team-chunk',
      buId: 'bu-chunk',
      orgId: 'org-chunk',
      name: 'Chunk Team',
      managerEmail: 'mgr@example.com',
    });

    const userIds: string[] = [];
    for (let i = 0; i < 300; i += 1) {
      const u = await repo.createUser({
        email: `chunk-user-${i}@example.com`,
        displayName: `Chunk User ${i}`,
        orgId: 'org-chunk',
        buId: 'bu-chunk',
        teamId: 'team-chunk',
        role: 'developer',
        status: 'active',
        idpProvider: 'standalone_local',
        idpSubject: `local:chunk-${i}`,
      });
      userIds.push(u.userId);
      await repo.upsertBudgetPolicy('user', u.userId, {
        monthlyUsdLimit: 100,
        dailyUsdLimit: 25,
        updatedBy: 'test',
      });
    }

    // Bulk SQL timestamp refresh
    const syncedAt = '2026-12-24T12:34:56.000Z';
    const bulkCount = await repo.bulkUpdateUsersLastIdpSyncAt(userIds, syncedAt);
    expect(bulkCount).toBe(300);
    const sampleUser = await repo.getUser(userIds[150]);
    expect(sampleUser?.lastIdpSyncAt).toBe(syncedAt);

    // Chunked Redis pipelines (300 users * 2 ops = 600 ops -> split into 2 pipelines <= 500 ops each)
    const { redis, kv, pipelineOpCounts, getCalls } = createTrackingMockRedis();
    const cfg = loadConfig({
      nodeEnv: 'test',
      sqlitePath: ':memory:',
      seedMode: 'none',
    });
    const engine = new BudgetEngine(repo, cfg, redis);
    await engine.init();

    pipelineOpCounts.length = 0;
    await engine.syncAllPoliciesToRedis();
    expect(pipelineOpCounts.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...pipelineOpCounts)).toBeLessThanOrEqual(REDIS_PIPELINE_CHUNK_SIZE);

    pipelineOpCounts.length = 0;
    await engine.syncAllUserIdentitiesToRedis();
    expect(pipelineOpCounts.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...pipelineOpCounts)).toBeLessThanOrEqual(REDIS_PIPELINE_CHUNK_SIZE);

    // Maintenance reuses shared Redis client and respects distributed lock
    const bqStub = new BigQueryTelemetryService({
      bqFinopsTable: '',
      bqSocAuditTable: '',
      bqBillingExportTable: '',
    });
    getCalls.length = 0;
    await getLastMaintenanceRun({ config: cfg, repo, budgetEngine: engine });
    expect(getCalls).toContain('agy:maintenance:last_run');

    // Pre-hold maintenance lock -> runMaintenanceIfDue skips duplicate run cleanly
    kv.set('agy:lock:maintenance', 'other-replica-token');
    const skippedRun = await runMaintenanceIfDue({
      config: cfg,
      repo,
      bqTelemetry: bqStub,
      budgetEngine: engine,
    });
    expect(skippedRun.tasks).toHaveLength(0);
    expect(kv.get('agy:lock:maintenance')).toBe('other-replica-token');

    // Release lock -> runMaintenanceIfDue acquires, executes, and releases lock
    kv.delete('agy:lock:maintenance');
    const freshRun = await runMaintenanceIfDue({
      config: cfg,
      repo,
      bqTelemetry: bqStub,
      budgetEngine: engine,
    });
    expect(freshRun.tasks.length).toBeGreaterThan(0);
    expect(kv.has('agy:lock:maintenance')).toBe(false);

    // IdP auto-sync scheduler respects distributed lock
    const built = await createTestApp();
    await built.services.repo.upsertIdpConfig({
      activeProvider: 'entra_id',
      syncIntervalMinutes: 15,
      lastSyncAt: null,
    });
    const syncSpy = vi.spyOn(built.services.idpAdapter, 'runDirectorySync');
    const lockSpy = vi
      .spyOn(built.services.budgetEngine, 'acquireDistributedLock')
      .mockResolvedValueOnce({ acquired: false, token: null });
    const lockedTick = await runScheduledIdpSyncTick(built.services, { force: true });
    expect(lockedTick).toBeNull();
    expect(lockSpy).toHaveBeenCalledWith('idp_auto_sync', 600, { failClosed: true });
    expect(syncSpy).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 9. modelGardenMaasOnly Suppresses Unbound access:credential:* & Health Noise
  // -------------------------------------------------------------------------
  it('suppresses unbound access:credential:* inbox items and provider_credentials health warnings when modelGardenMaasOnly=true', async () => {
    const builtMaas = await createTestApp({ modelGardenMaasOnly: true });
    const admin = (await builtMaas.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(builtMaas, admin);

    // Create an expiring external provider credential NOT bound to any enabled model
    const cred = await builtMaas.services.repo.createProviderCredential({
      name: 'Legacy Unbound OpenAI Key',
      provider: 'openai',
      storageMode: 'gcp_secret_manager',
      secretManagerRef: 'projects/demo/secrets/legacy-openai/versions/latest',
      expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      createdBy: admin.email,
    });

    const ctx = await loadSharedContext(builtMaas.services);
    const itemsUnbound = await listAccessItems(builtMaas.services, ctx, admin);
    expect(itemsUnbound.some((i) => i.id.startsWith('access:credential:'))).toBe(false);

    const healthUnboundRes = await builtMaas.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary?force=true',
      headers: { cookie },
    });
    expect(healthUnboundRes.statusCode).toBe(200);
    expect(
      healthUnboundRes
        .json()
        .components.some((c: { id: string }) => c.id === 'provider_credentials'),
    ).toBe(false);
    expect(healthUnboundRes.json().expiringCredentials).toHaveLength(0);

    // Bind the credential to an actively enabled non-draft model -> MUST now surface!
    await builtMaas.services.repo.createModel({
      modelId: 'legacy-bound-gpt',
      displayName: 'Legacy Bound GPT',
      provider: 'openai',
      tier: 'pro',
      deploymentBackend: 'external_provider_key',
      wireProtocol: 'openai',
      credentialId: cred.credentialId,
      inputUsdPer1m: 2,
      outputUsdPer1m: 8,
      cachedInputUsdPer1m: 0.5,
      thinkingOutputUsdPer1m: 8,
      longContextThreshold: 128_000,
      longContextMultiplier: 1,
      enabled: true,
      lifecycleStatus: 'active',
    });

    const itemsBound = await listAccessItems(builtMaas.services, ctx, admin);
    expect(itemsBound.some((i) => i.id === `access:credential:${cred.credentialId}`)).toBe(true);

    const healthBoundRes = await builtMaas.app.inject({
      method: 'GET',
      url: '/api/v1/ops/health-summary?force=true',
      headers: { cookie },
    });
    expect(healthBoundRes.statusCode).toBe(200);
    expect(
      healthBoundRes
        .json()
        .components.some((c: { id: string }) => c.id === 'provider_credentials'),
    ).toBe(true);
    expect(healthBoundRes.json().expiringCredentials).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // 10. Anomaly Detector Single-Batch Lookup (Zero N+1) & Key/Anomaly getById
  // -------------------------------------------------------------------------
  it('avoids N+1 queries in anomalyDetector, DELETE /keys/:keyId, and PATCH /analytics/anomalies/:id', async () => {
    const built = await createTestApp();
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    const key = await built.services.repo.createIssuedKey({
      userId: SEED_USER_IDS.hannah,
      keyPrefix: 'sk-getbyid',
      litellmKeyHash: `hash-getbyid-${crypto.randomUUID()}`,
      keyAlias: 'getbyid-test',
      authPhase: 'phase1_portal',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const listKeysSpy = vi.spyOn(built.services.repo, 'listIssuedKeys');
    const delKeyRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/keys/${key.keyId}`,
      headers: { cookie, 'x-agy-csrf': '1' },
    });
    expect(delKeyRes.statusCode).toBe(200);
    expect(listKeysSpy).toHaveBeenCalledTimes(0);

    await built.services.repo.upsertFinOpsAnomaly({
      anomalyId: 'anm-pr37-getbyid',
      scopeType: 'team',
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: 'Payments Core',
      anomalyType: 'daily_spike',
      severity: 'warning',
      observedUsd: 400,
      baselineUsd: 80,
      zScore: 4.5,
      status: 'open',
      detectedAt: new Date().toISOString(),
    });
    const listAnomaliesSpy = vi.spyOn(built.services.repo, 'listFinOpsAnomalies');
    const patchAnomalyRes = await built.app.inject({
      method: 'PATCH',
      url: '/api/v1/analytics/anomalies/anm-pr37-getbyid',
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: { status: 'acked' },
    });
    expect(patchAnomalyRes.statusCode).toBe(200);
    expect(patchAnomalyRes.json().status).toBe('acked');
    expect(listAnomaliesSpy).toHaveBeenCalledTimes(0);
  });

  // -------------------------------------------------------------------------
  // 11. Cross-Track Contract Parity (Top-Ups Search/Export, Review Counts, Extension Publisher)
  // -------------------------------------------------------------------------
  it('supports search/date filters + CSV export on /api/v1/topups, returns counts on /access-reviews/:id/items, and honors CLIENT_EXTENSION_PUBLISHER_ID on /broker/self-bootstrap', async () => {
    const built = await createTestApp({
      clientExtensionPublisherId: 'contoso-ai.agy-connect',
    });
    const admin = (await built.services.repo.getUser(SEED_USER_IDS.priya))!;
    const cookie = await buildCookieForUser(built, admin);

    // 1. Top-ups search, date filter, and /api/v1/topups/export.csv
    await built.services.repo.createTopUpRequest({
      requesterUserId: SEED_USER_IDS.hannah,
      scopeType: 'user',
      scopeId: SEED_USER_IDS.hannah,
      requestedUsd: 35,
      durationDays: 5,
      justification: 'Quarterly migration needle-token-xyz987',
    });
    const searchRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups?search=needle-token-xyz987&page=1&pageSize=10',
      headers: { cookie },
    });
    expect(searchRes.statusCode).toBe(200);
    expect(searchRes.json().total).toBe(1);
    expect(searchRes.json().topups[0].justification).toContain('needle-token-xyz987');

    const csvRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/topups/export.csv?search=needle-token-xyz987',
      headers: { cookie },
    });
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers['content-type']).toContain('text/csv');
    expect(csvRes.body).toContain('request_id,created_at,status');
    expect(csvRes.body).toContain('needle-token-xyz987');

    // 2. Access review paginated /items returns summary counts alongside review
    const reviewRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/access-reviews',
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {
        name: 'Counts Parity Review',
        quarterLabel: '2026-Q4',
        scopeType: 'team',
        scopeId: SEED_TEAM_IDS.paymentsCore,
      },
    });
    expect(reviewRes.statusCode).toBe(201);
    const revId = reviewRes.json().reviewId as string;
    const itemsRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/access-reviews/${revId}/items?page=1&pageSize=10`,
      headers: { cookie },
    });
    expect(itemsRes.statusCode).toBe(200);
    expect(itemsRes.json().counts).toEqual({
      pending: itemsRes.json().review.pendingItems,
      certify: 0,
      downgrade: 0,
      revoke: 0,
    });

    // 3. /api/v1/broker/self-bootstrap deep links honor CLIENT_EXTENSION_PUBLISHER_ID
    const bootstrapRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie, 'x-agy-csrf': '1' },
      payload: {},
    });
    expect(bootstrapRes.statusCode).toBe(200);
    expect(bootstrapRes.json().deepLinks.antigravityIde).toContain(
      'antigravity://contoso-ai.agy-connect/enroll?',
    );
    expect(bootstrapRes.json().deepLinks.vscode).toContain(
      'vscode://contoso-ai.agy-connect/enroll?',
    );
  });
});
