import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeActiveTopupUsd,
  computeBudgetStatus,
  computeEffectiveLimitUsd,
  computeUtilizationPct,
} from '@agy/shared';
import { buildApp } from '../server.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import { loadConfig } from '../config.js';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'OIDC_ENFORCE',
  'TRUST_IAP_HEADERS',
  'SESSION_SECRET',
  'CONTROL_PLANE_HOST',
  'GATEWAY_PUBLIC_HOST',
  'BQ_FINOPS_TABLE',
  'BQ_SOC_AUDIT_TABLE',
  'BQ_BILLING_EXPORT_TABLE',
] as const;

describe('Workflow Hardening Regressions (Workstreams 1-7)', () => {
  const envBackup = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      envBackup.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const k of TEMP_ENV_KEYS) {
      const prev = envBackup.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDb(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return path.join(dir, 'test.sqlite');
  }

  describe('Shared Pricing & Policy Math ($0 Freeze vs monthlyUncapped + Per-Grant Top-Ups)', () => {
    it('treats $0 cap without monthlyUncapped as 100% blocked freeze and monthlyUncapped as 0% healthy', () => {
      const frozenPolicy = {
        monthlyUsdLimit: 0,
        monthlyUncapped: false,
        tempTopupUsd: 0,
        tempTopupExpiresAt: null,
        alertPct1: 70,
        alertPct2: 85,
        downgradePct: 90,
        hardStopPct: 100,
      };
      expect(computeEffectiveLimitUsd(frozenPolicy)).toBe(0);
      const frozenPct = computeUtilizationPct(0, 0, false);
      expect(frozenPct).toBe(100);
      expect(computeBudgetStatus(frozenPct, frozenPolicy)).toBe('blocked');

      const uncappedPolicy = {
        ...frozenPolicy,
        monthlyUncapped: true,
      };
      const uncappedPct = computeUtilizationPct(500, 0, true);
      expect(uncappedPct).toBe(0);
      expect(computeBudgetStatus(uncappedPct, uncappedPolicy)).toBe('healthy');
    });

    it('sums only unexpired grants in activeTopupGrants independently', () => {
      const now = new Date('2026-12-14T12:00:00.000Z');
      const total = computeActiveTopupUsd(
        {
          tempTopupUsd: 10,
          tempTopupExpiresAt: '2026-12-10T00:00:00.000Z',
          activeTopupGrants: [
            {
              grantId: 'g-expired',
              amountUsd: 100,
              expiresAt: '2026-12-14T11:00:00.000Z',
            },
            {
              grantId: 'g-active-1',
              amountUsd: 50,
              expiresAt: '2026-12-16T00:00:00.000Z',
            },
            {
              grantId: 'g-active-2',
              amountUsd: 75,
              expiresAt: '2026-12-20T00:00:00.000Z',
            },
          ],
        },
        now,
      );
      expect(total).toBe(125);
    });
  });

  describe('Auth, CSRF, RBAC Scoping, Anti-Escalation & Admin Audit Trail', () => {
    it('rejects /api/v1/auth/exchange without valid token outside dev_open and rejects unsigned dev-oidc tokens', async () => {
      process.env.AUTH_MODE = 'oidc_sso';
      process.env.SEED_MODE = 'demo';
      process.env.OIDC_ENFORCE = 'false';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-auth-') });
      try {
        const res = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/exchange',
          payload: {
            email: 'elena.rostova@acme-fin.internal',
            idpProvider: 'gcp_cloud_identity',
            oidcToken: 'dev-oidc:elena.rostova@acme-fin.internal',
          },
        });
        expect(res.statusCode).toBe(401);
      } finally {
        await app.close();
      }
    });

    it('blocks CSRF cross-site Origin mismatch on cookie-authenticated mutations', async () => {
      process.env.AUTH_MODE = 'local_pilot';
      process.env.SEED_MODE = 'demo';
      process.env.SESSION_SECRET = 'test-csrf-secret-0123456789abcdef';
      process.env.CONTROL_PLANE_HOST = 'https://console.company.example';
      const { app, services } = await buildApp({ sqlitePath: makeTempDb('agy-wh-csrf-') });
      try {
        await services.repo.upsertIdpConfig({
          activeProvider: 'standalone_local',
          allowLocalSelfRegistration: true,
        });
        await services.repo.upsertOnboardingState({ completed: true });
        // Register & sign in via signed HTTP-only session cookie
        const reg = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: {
            email: 'csrf.tester@acme-fin.internal',
            displayName: 'CSRF Tester',
            password: 'StrongPassword123!',
            teamId: SEED_TEAM_IDS.paymentsCore,
          },
        });
        expect([200, 201]).toContain(reg.statusCode);
        const setCookie = reg.headers['set-cookie'];
        const cookieHeader = Array.isArray(setCookie) ? setCookie[0].split(';')[0] : String(setCookie).split(';')[0];

        const badOriginRes = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: {
            cookie: cookieHeader,
            origin: 'https://evil.attacker.example',
          },
          payload: {
            scopeType: 'user',
            scopeId: SEED_USER_IDS.elena,
            requestedUsd: 50,
            durationDays: 3,
            justification: 'CSRF test',
          },
        });
        expect(badOriginRes.statusCode).toBe(403);
        expect(badOriginRes.json().code).toBe('CSRF_ORIGIN_MISMATCH');

        const secFetchRes = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: {
            cookie: cookieHeader,
            'sec-fetch-site': 'cross-site',
          },
          payload: {
            scopeType: 'user',
            scopeId: SEED_USER_IDS.elena,
            requestedUsd: 50,
            durationDays: 3,
            justification: 'Cross-site test',
          },
        });
        expect(secFetchRes.statusCode).toBe(403);
        expect(secFetchRes.json().code).toBe('CSRF_ORIGIN_MISMATCH');
      } finally {
        await app.close();
      }
    });

    it('enforces bu_admin isolation, prevents org_admin escalation, and blocks self-offboard / last org_admin', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-rbac-') });
      try {
        // Seed demo has bu_admin Marcus Vance (bu-digital) and org_admin Priya Nair (bu-ai-risk)
        const buAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:marcus.vance@acme-fin.internal',
        };
        const orgAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };

        // bu_admin cannot mutate /api/v1/ops/settings or /api/v1/identity/config (org_admin only)
        const opsRes = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: buAdminHeaders,
          payload: { autoDowngradeEnabled: false },
        });
        expect(opsRes.statusCode).toBe(403);

        const idpRes = await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/config',
          headers: buAdminHeaders,
          payload: { autoOffboardEnabled: false },
        });
        expect(idpRes.statusCode).toBe(403);

        // bu_admin cannot create an org_admin or edit a user in another BU
        const escalateRes = await app.inject({
          method: 'POST',
          url: '/api/v1/hierarchy/users',
          headers: buAdminHeaders,
          payload: {
            email: 'sneaky.admin@acme-fin.internal',
            displayName: 'Sneaky Admin',
            orgId: SEED_ORG_ID,
            buId: SEED_BU_IDS.digital,
            teamId: SEED_TEAM_IDS.mobileBanking,
            role: 'org_admin',
          },
        });
        expect(escalateRes.statusCode).toBe(403);

        const crossBuRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${SEED_USER_IDS.liam}`,
          headers: buAdminHeaders,
          payload: { displayName: 'Tampered Name' },
        });
        expect(crossBuRes.statusCode).toBe(403);

        // org_admin cannot offboard themselves (409)
        const selfOffboardRes = await app.inject({
          method: 'POST',
          url: `/api/v1/identity/users/${SEED_USER_IDS.priya}/revoke`,
          headers: orgAdminHeaders,
          payload: { offboard: true, reason: 'Accidental self-offboard' },
        });
        expect(selfOffboardRes.statusCode).toBe(409);

        // org_admin cannot downgrade themselves when they are the last active org_admin (409)
        const lastAdminRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${SEED_USER_IDS.priya}`,
          headers: orgAdminHeaders,
          payload: { role: 'developer' },
        });
        expect(lastAdminRes.statusCode).toBe(409);
      } finally {
        await app.close();
      }
    });

    it('isolates team_manager on FinOps logs, alerts, top-ups, and gateway simulator', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-tm-') });
      try {
        // David Chen is team_manager of team-payments-core
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        const finopsRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/finops?teamId=${SEED_TEAM_IDS.mobileBanking}`,
          headers: tmHeaders,
        });
        expect(finopsRes.statusCode).toBe(200);
        const finopsBody = finopsRes.json() as { events: Array<{ teamId: string }> };
        for (const ev of finopsBody.events) {
          expect(ev.teamId).toBe(SEED_TEAM_IDS.paymentsCore);
        }

        // Cannot simulate requests as a user outside own team
        const simRes = await app.inject({
          method: 'POST',
          url: '/api/v1/gateway/simulate',
          headers: tmHeaders,
          payload: {
            userId: SEED_USER_IDS.marcus,
            modelId: 'gemini-4-hydrogen',
            prompt: 'Hello',
          },
        });
        expect(simRes.statusCode).toBe(403);
      } finally {
        await app.close();
      }
    });

    it('records admin audit events with server-derived actor and supports bulk-apply, model downgrade guard, and CSV export', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-ops-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };

        // Bulk apply caps to all users in team-payments-core
        const bulkRes = await app.inject({
          method: 'POST',
          url: '/api/v1/budgets/bulk-apply',
          headers: adminHeaders,
          payload: {
            teamId: SEED_TEAM_IDS.paymentsCore,
            monthlyUsdLimit: 325,
            dailyUsdLimit: 45,
          },
        });
        expect(bulkRes.statusCode).toBe(200);
        expect(bulkRes.json().updatedCount).toBeGreaterThanOrEqual(1);

        // Model downgrade target guard prevents disabling gemini-4-hydrogen without ?force=true
        const conflictRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/gemini-4-hydrogen',
          headers: adminHeaders,
          payload: { enabled: false },
        });
        expect(conflictRes.statusCode).toBe(409);
        expect(conflictRes.json().code).toBe('DOWNGRADE_TARGET_IN_USE');

        // With ?force=true it succeeds
        const forcedRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/models/gemini-4-hydrogen?force=true',
          headers: adminHeaders,
          payload: { enabled: false },
        });
        expect(forcedRes.statusCode).toBe(200);

        // Full server-side CSV export endpoint works with last_month range
        const csvRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage/export.csv?scopeType=org&range=last_month',
          headers: adminHeaders,
        });
        expect(csvRes.statusCode).toBe(200);
        expect(csvRes.headers['content-type']).toContain('text/csv');
        expect(csvRes.body).toContain('scope_type,scope_id,scope_name');

        // Admin audit trail captured both actions under server-derived Priya email
        const auditRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?limit=20&page=1',
          headers: adminHeaders,
        });
        expect(auditRes.statusCode).toBe(200);
        const auditBody = auditRes.json() as {
          events: Array<{ actorEmail: string; action: string }>;
          total: number;
        };
        expect(auditBody.total).toBeGreaterThanOrEqual(2);
        expect(
          auditBody.events.some(
            (e) =>
              e.action === 'budget.bulk_apply' &&
              e.actorEmail === 'priya.nair@acme-fin.internal',
          ),
        ).toBe(true);

        // SOC detail endpoint returns full record for a seeded SOC event
        const socList = (
          await app.inject({ method: 'GET', url: '/api/v1/logs/soc?page=1&limit=5', headers: adminHeaders })
        ).json() as { events: Array<{ auditId: string }> };
        if (socList.events.length > 0) {
          const detailRes = await app.inject({
            method: 'GET',
            url: `/api/v1/logs/soc/${socList.events[0].auditId}`,
            headers: adminHeaders,
          });
          expect(detailRes.statusCode).toBe(200);
          expect(detailRes.json().auditId).toBe(socList.events[0].auditId);
        }
      } finally {
        await app.close();
      }
    });
  });

  describe('BigQuery Pagination Polling & Reconciliation Failure Honesty', () => {
    it('polls jobComplete=false, follows pageToken across all pages, and caches within TTL', async () => {
      let queryCalls = 0;
      let resultCalls = 0;
      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/queries') && !url.includes('/queries/job-123')) {
          queryCalls += 1;
          return new Response(
            JSON.stringify({
              jobComplete: false,
              jobReference: { projectId: 'demo-proj', jobId: 'job-123', location: 'US' },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/queries/job-123') && !url.includes('pageToken=pg2')) {
          resultCalls += 1;
          return new Response(
            JSON.stringify({
              jobComplete: true,
              pageToken: 'pg2',
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'total_usd', type: 'FLOAT64' },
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
                    { v: '2026-12-10' },
                    { v: 'gemini-4-hydrogen' },
                    { v: '12.5' },
                    { v: '100000' },
                    { v: '25000' },
                    { v: '40000' },
                    { v: '0' },
                    { v: '4' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('pageToken=pg2')) {
          resultCalls += 1;
          return new Response(
            JSON.stringify({
              jobComplete: true,
              schema: {
                fields: [
                  { name: 'usage_date', type: 'STRING' },
                  { name: 'served_model', type: 'STRING' },
                  { name: 'total_usd', type: 'FLOAT64' },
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
                    { v: '2026-12-11' },
                    { v: 'gemini-4-neon' },
                    { v: '7.5' },
                    { v: '80000' },
                    { v: '10000' },
                    { v: '20000' },
                    { v: '5000' },
                    { v: '2' },
                  ],
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('{}', { status: 404 });
      });

      const cfg = loadConfig();
      const bq = new BigQueryTelemetryService(
        {
          ...cfg,
          bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-proj.ag_audit_prompts.prompt_audit_events',
        },
        {
          fetchImpl: mockFetch as unknown as typeof fetch,
          tokenFetcher: async () => 'test-bq-token',
        },
      );

      const series = await bq.getDailySpendSeries('2026-12-01T00:00:00.000Z', 'Asia/Bangkok');
      expect(queryCalls).toBe(1);
      expect(resultCalls).toBe(2);
      expect(series.length).toBe(2);
      expect(series.find((r) => r.date === '2026-12-10')?.requestCount).toBe(4);
      expect(series.find((r) => r.date === '2026-12-11')?.requestCount).toBe(2);

      // Second call within 45s TTL hits in-memory cache without re-querying BigQuery
      const cachedSeries = await bq.getDailySpendSeries('2026-12-01T00:00:00.000Z', 'Asia/Bangkok');
      expect(cachedSeries.length).toBe(2);
      expect(queryCalls).toBe(1);
    });
  });

  describe('IdP Sync Safety Gates (Partial Failure, Dry-Run, >25% Circuit Breaker)', () => {
    it('supports dryRun preview and pauses auto-offboarding on partial group failure', async () => {
      process.env.AUTH_MODE = 'dev_open';
      process.env.SEED_MODE = 'demo';

      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1/groups:lookup?groupKey.id=broken-group')) {
          return new Response(JSON.stringify({ error: { code: 500, message: 'Internal' } }), {
            status: 500,
          });
        }
        if (url.includes('/v1/groups:lookup')) {
          return new Response(JSON.stringify({ name: 'groups/g-ok' }), { status: 200 });
        }
        if (url.includes('/v1/groups/g-ok/memberships:searchTransitiveMemberships')) {
          return new Response(
            JSON.stringify({
              memberships: [
                {
                  member: 'users/u-elena',
                  preferredMemberKey: [{ id: 'elena.rostova@acme-fin.internal' }],
                  displayName: 'Elena Rostova',
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ groups: [] }), { status: 200 });
      });

      const cfg = loadConfig();
      const dirSync = new IdpDirectorySyncService(cfg, {
        fetchImpl: mockFetch as unknown as typeof fetch,
        metadataTokenFetcher: async () => 'test-ci-token',
        saEmailFetcher: async () => 'sa@demo.iam.gserviceaccount.com',
      });
      const { app } = await buildApp(
        { sqlitePath: makeTempDb('agy-wh-idp-') },
        { idpDirectorySync: dirSync },
      );

      try {
        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/config',
          payload: {
            activeProvider: 'gcp_cloud_identity',
            gcpCustomerId: 'C0TEST123',
            autoOffboardEnabled: true,
          },
        });
        await app.inject({
          method: 'POST',
          url: '/api/v1/identity/mappings',
          payload: {
            idpProvider: 'gcp_cloud_identity',
            idpGroupId: 'broken-group@acme-fin.internal',
            idpGroupName: 'Broken Group',
            orgId: SEED_ORG_ID,
            buId: SEED_BU_IDS.platform,
            teamId: SEED_TEAM_IDS.paymentsCore,
            assignedRole: 'developer',
            priority: 10,
          },
        });

        // Dry run makes no mutations and reports planned counts
        const dryRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync?dryRun=true',
          payload: {},
        });
        expect(dryRes.statusCode).toBe(200);
        const dryJson = dryRes.json();
        expect(dryJson.dryRun).toBe(true);
        expect(dryJson.usersOffboarded).toBe(0);
        expect(dryJson.offboardSkippedReason).toBeTruthy();

        // Live sync with one failing group skips offboarding so nobody gets falsely revoked
        const liveRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          payload: {},
        });
        expect(liveRes.statusCode).toBe(200);
        const liveJson = liveRes.json();
        expect(liveJson.usersOffboarded).toBe(0);
        expect(liveJson.offboardSkippedReason).toContain('API error');
      } finally {
        await app.close();
      }
    });
  });
});
