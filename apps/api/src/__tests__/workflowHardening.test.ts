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
import { CloudTraceClient } from '../services/cloudTraceClient.js';
import { IdpDirectorySyncService } from '../services/idpDirectorySync.js';
import { loadConfig } from '../config.js';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';

const TEMP_ENV_KEYS = [
  'AUTH_MODE',
  'SEED_MODE',
  'OIDC_ENFORCE',
  'OIDC_SERVICE_ACCOUNT_ROLES',
  'OIDC_ALLOWED_SERVICE_ACCOUNTS',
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
              requestId: 'g-expired',
              amountUsd: 100,
              expiresAt: '2026-12-14T11:00:00.000Z',
            },
            {
              requestId: 'g-active-1',
              amountUsd: 50,
              expiresAt: '2026-12-16T00:00:00.000Z',
            },
            {
              requestId: 'g-active-2',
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
      const { app } = await buildApp({
        sqlitePath: makeTempDb('agy-wh-tm-'),
        enableGatewaySimulator: true,
      });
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

  describe('Consolidated ROI Dashboard & Platform Gap Closures', () => {
    it('returns ROI, adoption, guardrails, breadcrumbs, previousPeriod, and respects seatBenchmarkUsdPerUser=0', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-roi-dash-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        // Org-level unified analytics response
        const orgRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=14d',
          headers: adminHeaders,
        });
        expect(orgRes.statusCode).toBe(200);
        const orgBody = orgRes.json();
        expect(orgBody.timezone).toBeTruthy();
        expect(orgBody.scope.scopeType).toBe('org');
        expect(Array.isArray(orgBody.scope.breadcrumbs)).toBe(true);
        expect(orgBody.scope.breadcrumbs.length).toBeGreaterThanOrEqual(1);
        expect(orgBody.roi).toBeTruthy();
        expect(orgBody.roi.seatBenchmarkUsdPerUser).toBe(30);
        // The built-in seat price is not the customer's price, so nothing is compared with it
        expect(orgBody.roi.equivalentSeatCostUsd).toBeNull();
        expect(orgBody.roi.paygVsSeatsSavingsUsd).toBeNull();
        expect(typeof orgBody.roi.idleProvisionedUsersCount).toBe('number');
        expect(orgBody.roi.idleSeatWasteAvoidedUsd).toBeNull();

        // Once an admin confirms a price, it is compared for active people only
        const confirmSeatPrice = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: { seatBenchmarkUsdPerUser: 30, seatPriceConfirmed: true },
        });
        expect(confirmSeatPrice.statusCode).toBe(200);
        const seatBody = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/analytics/usage?scopeType=org&range=14d',
            headers: adminHeaders,
          })
        ).json();
        expect(seatBody.roi.equivalentSeatCostUsd).toBeCloseTo(
          (seatBody.adoption.activeUsersCount * 30 * 14) / 30,
          2,
        );
        expect(seatBody.roi.paygVsSeatsSavingsUsd).toBeCloseTo(
          seatBody.roi.equivalentSeatCostUsd - seatBody.summary.totalUsd,
          2,
        );
        expect(typeof seatBody.roi.idleSeatWasteAvoidedUsd).toBe('number');
        expect(typeof orgBody.roi.totalOptimizationSavingsUsd).toBe('number');
        expect(typeof orgBody.roi.effectiveDiscountPct).toBe('number');
        expect(orgBody.adoption.provisionedUsersCount).toBeGreaterThan(0);
        expect(orgBody.adoption.activeUsersCount).toBeLessThanOrEqual(
          orgBody.adoption.provisionedUsersCount,
        );
        expect(orgBody.adoption.adoptionRatePct).toBeLessThanOrEqual(100);
        expect(Array.isArray(orgBody.adoption.funnel)).toBe(true);
        expect(Array.isArray(orgBody.adoption.spendDistribution)).toBe(true);
        expect(orgBody.guardrails).toBeTruthy();
        expect(orgBody.previousPeriod).toBeTruthy();
        expect(Array.isArray(orgBody.byChildScope)).toBe(true);
        if (orgBody.byChildScope.length > 0) {
          expect(typeof orgBody.byChildScope[0].provisionedUsersCount).toBe('number');
          expect(typeof orgBody.byChildScope[0].adoptionRatePct).toBe('number');
          expect(orgBody.byChildScope[0].adoptionRatePct).toBeLessThanOrEqual(100);
        }

        // Offboarding a user who already has spend must never push adoptionRatePct > 100%
        const offRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${SEED_USER_IDS.noah}`,
          headers: adminHeaders,
          payload: { status: 'offboarded' },
        });
        expect(offRes.statusCode).toBe(200);
        const postOffOrg = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/analytics/usage?scopeType=org&range=14d',
            headers: adminHeaders,
          })
        ).json();
        expect(postOffOrg.adoption.adoptionRatePct).toBeLessThanOrEqual(100);
        expect(postOffOrg.adoption.activeUsersCount).toBeLessThanOrEqual(
          postOffOrg.adoption.provisionedUsersCount,
        );

        // Team manager default request clamps to own team and includes role-safe breadcrumb
        const tmRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?range=14d',
          headers: tmHeaders,
        });
        expect(tmRes.statusCode).toBe(200);
        const tmBody = tmRes.json();
        expect(tmBody.scope.scopeType).toBe('team');
        expect(tmBody.scope.scopeId).toBe(SEED_TEAM_IDS.paymentsCore);
        expect(tmBody.scope.breadcrumbs.every((b: { scopeType: string }) => b.scopeType !== 'org' && b.scopeType !== 'bu')).toBe(true);

        // Team manager explicitly asking for org still receives 403
        const tmForbidden = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=14d',
          headers: tmHeaders,
        });
        expect(tmForbidden.statusCode).toBe(403);

        // Disabling seat benchmark via Ops Settings sets seat comparison values to null
        const disableBench = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: { seatBenchmarkUsdPerUser: 0 },
        });
        expect(disableBench.statusCode).toBe(200);
        expect(disableBench.json().seatBenchmarkUsdPerUser).toBe(0);

        const noBenchRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=14d',
          headers: adminHeaders,
        });
        expect(noBenchRes.statusCode).toBe(200);
        expect(noBenchRes.json().roi.seatBenchmarkUsdPerUser).toBe(0);
        expect(noBenchRes.json().roi.equivalentSeatCostUsd).toBeNull();
        expect(noBenchRes.json().roi.paygVsSeatsSavingsUsd).toBeNull();

        // Enriched usage CSV export includes adoption and PAYG vs Seats columns
        const usageCsv = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage/export.csv?scopeType=org&range=mtd',
          headers: adminHeaders,
        });
        expect(usageCsv.statusCode).toBe(200);
        expect(usageCsv.body).toContain('provisioned_users,active_users,adoption_pct');
        expect(usageCsv.body).toContain('payg_vs_seats_usd');
      } finally {
        await app.close();
      }
    });

    it('guards /api/v1/ops/test-webhook against SSRF and unconfigured channels', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-roi-webhook-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
        };

        // Developer blocked by RBAC
        const devBlocked = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-webhook',
          headers: devHeaders,
          payload: { channel: 'slack' },
        });
        expect(devBlocked.statusCode).toBe(403);

        // Unconfigured channel returns 400 WEBHOOK_NOT_CONFIGURED
        const missing = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-webhook',
          headers: adminHeaders,
          payload: { channel: 'slack' },
        });
        expect(missing.statusCode).toBe(400);
        expect(missing.json().code).toBe('WEBHOOK_NOT_CONFIGURED');

        // Metadata / private / non-HTTPS URLs rejected
        const ssrfMetadata = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-webhook',
          headers: adminHeaders,
          payload: {
            channel: 'slack',
            webhookUrl: 'http://169.254.169.254/latest/meta-data',
          },
        });
        expect(ssrfMetadata.statusCode).toBe(400);

        const ssrfLocalHttps = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/test-webhook',
          headers: adminHeaders,
          payload: {
            channel: 'teams',
            webhookUrl: 'https://127.0.0.1/webhook',
          },
        });
        expect(ssrfLocalHttps.statusCode).toBe(400);
        expect(ssrfLocalHttps.json().code).toBe('UNSAFE_WEBHOOK_URL');
      } finally {
        await app.close();
      }
    });

    it('supports role-scoped People CSV export, bulk alert ack-all with audit, and live top-up utilization context', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-roi-gaps-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
        };

        // People CSV export RBAC: developer -> 403, org_admin & team_manager -> 200 text/csv
        const devCsv = await app.inject({
          method: 'GET',
          url: '/api/v1/users/export.csv',
          headers: devHeaders,
        });
        expect(devCsv.statusCode).toBe(403);

        const adminCsv = await app.inject({
          method: 'GET',
          url: '/api/v1/users/export.csv',
          headers: adminHeaders,
        });
        expect(adminCsv.statusCode).toBe(200);
        expect(adminCsv.headers['content-type']).toContain('text/csv');
        expect(adminCsv.body).toContain('user_id,display_name,email,role,account_status');

        const tmCsv = await app.inject({
          method: 'GET',
          url: '/api/v1/users/export.csv',
          headers: tmHeaders,
        });
        expect(tmCsv.statusCode).toBe(200);
        // David Chen (team-payments-core) sees Hannah (same team), not Marcus (another BU/team)
        expect(tmCsv.body).toContain('hannah.brooks@acme-fin.internal');
        expect(tmCsv.body).not.toContain('marcus.vance@acme-fin.internal');

        // Pending top-ups include live scopeMonthlySpendUsd, scopeEffectiveLimitUsd, scopeUtilizationPct
        const createTopup = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: devHeaders,
          payload: {
            scopeType: 'user',
            scopeId: SEED_USER_IDS.hannah,
            requestedUsd: 50,
            durationDays: 5,
            justification: 'Sprint migration',
          },
        });
        expect(createTopup.statusCode).toBe(201);

        const topupsRes = await app.inject({
          method: 'GET',
          url: '/api/v1/topups?status=pending',
          headers: adminHeaders,
        });
        expect(topupsRes.statusCode).toBe(200);
        const pendingList = topupsRes.json().topups as Array<{
          scopeId: string;
          scopeMonthlySpendUsd?: number;
          scopeEffectiveLimitUsd?: number;
          scopeUtilizationPct?: number;
        }>;
        const hannahReq = pendingList.find((r) => r.scopeId === SEED_USER_IDS.hannah);
        expect(hannahReq).toBeTruthy();
        expect(typeof hannahReq?.scopeMonthlySpendUsd).toBe('number');
        expect(typeof hannahReq?.scopeEffectiveLimitUsd).toBe('number');
        expect(typeof hannahReq?.scopeUtilizationPct).toBe('number');

        // Bulk alert acknowledge works and records alerts.ack_all audit entry when alerts exist
        const alertsBefore = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/logs/alerts?acknowledged=false',
            headers: adminHeaders,
          })
        ).json() as { alerts: Array<{ alertId: string }> };

        const ackAllRes = await app.inject({
          method: 'POST',
          url: '/api/v1/logs/alerts/ack-all',
          headers: adminHeaders,
          payload: {},
        });
        expect(ackAllRes.statusCode).toBe(200);
        expect(ackAllRes.json().acknowledgedCount).toBeGreaterThanOrEqual(alertsBefore.alerts.length);

        const alertsAfter = (
          await app.inject({
            method: 'GET',
            url: '/api/v1/logs/alerts?acknowledged=false',
            headers: adminHeaders,
          })
        ).json() as { alerts: Array<{ alertId: string }> };
        expect(alertsAfter.alerts.length).toBe(0);

        if (alertsBefore.alerts.length > 0) {
          const auditAfter = (
            await app.inject({
              method: 'GET',
              url: '/api/v1/logs/admin?action=alerts.ack_all&limit=5',
              headers: adminHeaders,
            })
          ).json() as { events: Array<{ action: string; actorEmail: string }> };
          expect(
            auditAfter.events.some(
              (e) => e.action === 'alerts.ack_all' && e.actorEmail === 'priya.nair@acme-fin.internal',
            ),
          ).toBe(true);
        }
      } finally {
        await app.close();
      }
    });
  });

  describe('Enterprise Managed Ops & End-to-End Cloud Trace Hardening', () => {
    it('fetches live Cloud Trace spans, falls back to bigquery_measured and bigquery_estimated, includes cloudLoggingUrl, and enforces RBAC', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';

      const liveTraceId = '667be54623c79266a02dfbd46d690894';
      const measuredTraceId = '11111111111111111111111111111111';
      const legacyTraceId = '22222222222222222222222222222222';

      const mockTraceFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes(`/traces/${liveTraceId}`)) {
          return new Response(
            JSON.stringify({
              projectId: 'demo-proj',
              traceId: liveTraceId,
              spans: [
                {
                  spanId: '100',
                  name: 'litellm_request',
                  startTime: '2026-12-15T05:00:00.000000000Z',
                  endTime: '2026-12-15T05:00:01.200000000Z',
                  labels: { '/http/status_code': '200' },
                },
                {
                  spanId: '101',
                  parentSpanId: '100',
                  name: 'agy.model_armor.prompt',
                  startTime: '2026-12-15T05:00:00.010000000Z',
                  endTime: '2026-12-15T05:00:00.834000000Z',
                  labels: { 'agy.model_armor.verdict': 'MASKED', 'agy.model_armor.findings': 'US_SSN' },
                },
                {
                  spanId: '102',
                  parentSpanId: '100',
                  name: 'agy.budget.check',
                  startTime: '2026-12-15T05:00:00.835000000Z',
                  endTime: '2026-12-15T05:00:00.836500000Z',
                  labels: { 'agy.budget.action': 'DOWNGRADE' },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ error: { code: 404, message: 'Not Found' } }), {
          status: 404,
        });
      });

      const makeBqRow = (tid: string, buId: string, teamId: string, withMeasured: boolean) => ({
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
            { name: 'auth_method', type: 'STRING' },
            { name: 'requested_model', type: 'STRING' },
            { name: 'served_model', type: 'STRING' },
            { name: 'budget_action', type: 'STRING' },
            { name: 'triggered_scope', type: 'STRING' },
            { name: 'input_tokens', type: 'INT64' },
            { name: 'cached_input_tokens', type: 'INT64' },
            { name: 'output_tokens', type: 'INT64' },
            { name: 'thinking_tokens', type: 'INT64' },
            { name: 'estimated_usd', type: 'FLOAT64' },
            { name: 'latency_ms', type: 'INT64' },
            { name: 'ttft_ms', type: 'INT64' },
            { name: 'budget_check_ms', type: 'INT64' },
            { name: 'model_armor_ms', type: 'INT64' },
            { name: 'http_status', type: 'INT64' },
            { name: 'error_code', type: 'STRING' },
          ],
        },
        rows: [
          {
            f: [
              { v: '2026-12-15T05:00:00.000Z' },
              { v: `req-${tid.slice(0, 8)}` },
              { v: tid },
              { v: SEED_ORG_ID },
              { v: buId },
              { v: teamId },
              { v: SEED_USER_IDS.elena },
              { v: 'elena.rostova@acme-fin.internal' },
              { v: 'agy-cli' },
              { v: 'mtls_cert' },
              { v: 'gemini-4-neon' },
              { v: 'gemini-4-hydrogen' },
              { v: 'DOWNGRADE' },
              { v: 'user_daily' },
              { v: '1200' },
              { v: '200' },
              { v: '300' },
              { v: '100' },
              { v: '0.012' },
              { v: '1200' },
              { v: withMeasured ? '410' : null },
              { v: withMeasured ? '4' : null },
              { v: withMeasured ? '320' : null },
              { v: '200' },
              { v: null },
            ],
          },
        ],
      });

      const mockBqFetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          query?: string;
          queryParameters?: Array<{ name: string; parameterValue: { value: string } }>;
        };
        const tid = body.queryParameters?.find((p) => p.name === 'traceId')?.parameterValue?.value ?? '';
        if (body.query?.includes('prompt_audit_events')) {
          return new Response(JSON.stringify({ jobComplete: true, rows: [] }), { status: 200 });
        }
        if (tid === liveTraceId) {
          return new Response(
            JSON.stringify(makeBqRow(liveTraceId, SEED_BU_IDS.platform, SEED_TEAM_IDS.paymentsCore, true)),
            { status: 200 },
          );
        }
        if (tid === measuredTraceId) {
          return new Response(
            JSON.stringify(makeBqRow(measuredTraceId, SEED_BU_IDS.platform, SEED_TEAM_IDS.paymentsCore, true)),
            { status: 200 },
          );
        }
        if (tid === legacyTraceId) {
          return new Response(
            JSON.stringify(makeBqRow(legacyTraceId, SEED_BU_IDS.platform, SEED_TEAM_IDS.paymentsCore, false)),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ jobComplete: true, rows: [] }), { status: 200 });
      });

      const cfg = loadConfig();
      const bqTelemetry = new BigQueryTelemetryService(
        {
          ...cfg,
          bqFinopsTable: 'demo-proj.ag_finops.inference_usage_events',
          bqSocAuditTable: 'demo-proj.ag_audit_prompts.prompt_audit_events',
        },
        {
          fetchImpl: mockBqFetch as unknown as typeof fetch,
          tokenFetcher: async () => 'bq-tok',
        },
      );
      const cloudTraceClient = new CloudTraceClient({
        fetchImpl: mockTraceFetch as unknown as typeof fetch,
        tokenFetcher: async () => 'trace-tok',
      });

      const { app } = await buildApp(
        { sqlitePath: makeTempDb('agy-wh-trace-') },
        { bqTelemetry, cloudTraceClient },
      );

      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const otherBuHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:marcus.vance@acme-fin.internal',
        };

        // 1. Live Cloud Trace spans returned with exact Model Armor 824ms and Cloud Logging deep link
        const liveRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/traces/${liveTraceId}`,
          headers: adminHeaders,
        });
        expect(liveRes.statusCode).toBe(200);
        const liveBody = liveRes.json();
        expect(liveBody.source).toBe('cloud_trace');
        expect(liveBody.spans.length).toBe(3);
        const maSpan = liveBody.spans.find((s: { name: string }) => s.name === 'agy.model_armor.prompt');
        expect(maSpan.durationMs).toBe(824);
        expect(maSpan.status).toBe('warning');
        expect(liveBody.cloudLoggingUrl).toContain(encodeURIComponent(`trace="projects/demo-proj/traces/${liveTraceId}"`));

        // 2. RBAC enforced BEFORE Cloud Trace lookup for cross-BU admin (403)
        const forbiddenRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/traces/${liveTraceId}`,
          headers: otherBuHeaders,
        });
        expect(forbiddenRes.statusCode).toBe(403);

        // 3. Measured BigQuery fallback when Cloud Trace returns 404
        const measuredRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/traces/${measuredTraceId}`,
          headers: adminHeaders,
        });
        expect(measuredRes.statusCode).toBe(200);
        expect(measuredRes.json().source).toBe('bigquery_measured');
        expect(
          measuredRes.json().spans.find((s: { name: string }) => s.name === 'agy.model_armor.scan')?.durationMs,
        ).toBe(320);

        // 4. Legacy pre-migration BigQuery rows explicitly labeled bigquery_estimated
        const legacyRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/traces/${legacyTraceId}`,
          headers: adminHeaders,
        });
        expect(legacyRes.statusCode).toBe(200);
        expect(legacyRes.json().source).toBe('bigquery_estimated');
      } finally {
        await app.close();
      }
    });

    it('enforces per-scope allowedModelIds intersection in MDM config, exports FinOps CSV with status filter, serves System Health, and governs Active Keys', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-enterprise-ops-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const buAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:marcus.vance@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        // 1. Configure org allowlist (3 Gemini 4 models) and BU allowlist (only hydrogen + neon) -> strict intersection
        const orgPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/org/${SEED_ORG_ID}`,
          headers: adminHeaders,
          payload: {
            monthlyUsdLimit: 25000,
            allowedModelIds: ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon'],
          },
        });
        expect(orgPut.statusCode).toBe(200);
        expect(orgPut.json().allowedModelIds).toEqual([
          'gemini-4-hydrogen',
          'gemini-4-neon',
          'gemini-4-carbon',
        ]);

        const buPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/bu/${SEED_BU_IDS.platform}`,
          headers: adminHeaders,
          payload: {
            monthlyUsdLimit: 12000,
            allowedModelIds: ['gemini-4-hydrogen', 'gemini-4-neon', 'claude-sonnet-5-5'],
          },
        });
        expect(buPut.statusCode).toBe(200);

        const mdmRes = await app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-config/mtls?os=macos&buId=${SEED_BU_IDS.platform}&routeWebFetch=false`,
          headers: adminHeaders,
        });
        expect(mdmRes.statusCode).toBe(200);
        const mdmBody = mdmRes.json() as {
          gateway: { routeWebFetch: boolean; customHeaders: Record<string, string> };
          models: { list: Array<{ modelId: string }> };
        };
        const mdmModelIds = mdmBody.models.list.map((m) => m.modelId).sort();
        expect(mdmModelIds).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
        expect(mdmBody.gateway.routeWebFetch).toBe(false);
        expect(mdmBody.gateway.customHeaders['X-Enterprise-Scope']).toBe(
          `bu:${SEED_BU_IDS.platform}`,
        );

        // 2. Server-side FinOps CSV export + httpStatusClass filter
        const csvRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/finops/export.csv?httpStatusClass=2xx',
          headers: adminHeaders,
        });
        expect(csvRes.statusCode).toBe(200);
        expect(csvRes.headers['content-type']).toContain('text/csv');
        expect(csvRes.body).toContain('event_ts,request_id,trace_id');
        expect(csvRes.body).toContain('ttft_ms,budget_check_ms,model_armor_ms,http_status,error_code');

        // 3. SRE System Health summary endpoint
        const healthRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/health-summary',
          headers: adminHeaders,
        });
        expect(healthRes.statusCode).toBe(200);
        const healthBody = healthRes.json();
        expect(['healthy', 'degraded', 'down']).toContain(healthBody.overallStatus);
        expect(Array.isArray(healthBody.components)).toBe(true);
        expect(healthBody.components.some((c: { id: string }) => c.id === 'postgres')).toBe(true);
        expect(typeof healthBody.slo24h.totalRequests).toBe('number');

        // 4. Org-wide Active Keys inventory (RBAC-scoped) + single-key revocation + audit log
        // Explicitly enable legacy static keys to test key inventory & revocation governance
        const enableKeysRes = await app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: { allowPhase1StaticKeys: true },
        });
        expect(enableKeysRes.statusCode).toBe(200);
        const issueRes = await app.inject({
          method: 'POST',
          url: '/api/v1/portal/keys/issue',
          headers: {
            'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
          },
          payload: { userId: SEED_USER_IDS.hannah, alias: 'hannah-test-laptop', durationDays: 5 },
        });
        expect(issueRes.statusCode).toBe(201);
        const issuedKeyId = issueRes.json().keyId as string;

        const keysAdmin = await app.inject({
          method: 'GET',
          url: '/api/v1/keys?status=expiring_soon',
          headers: adminHeaders,
        });
        expect(keysAdmin.statusCode).toBe(200);
        expect(
          keysAdmin.json().items.some((k: { keyId: string }) => k.keyId === issuedKeyId),
        ).toBe(true);

        // Cross-BU bu_admin (Marcus in bu-digital) cannot see or revoke Elena's key (bu-platform)
        const keysOtherBu = await app.inject({
          method: 'GET',
          url: '/api/v1/keys?status=all',
          headers: buAdminHeaders,
        });
        expect(keysOtherBu.statusCode).toBe(200);
        expect(
          keysOtherBu.json().items.some((k: { keyId: string }) => k.keyId === issuedKeyId),
        ).toBe(false);

        const crossBuRevoke = await app.inject({
          method: 'DELETE',
          url: `/api/v1/keys/${issuedKeyId}`,
          headers: buAdminHeaders,
        });
        expect(crossBuRevoke.statusCode).toBe(403);

        // Elena's team_manager (David Chen in team-payments-core) CAN revoke her key
        const tmRevoke = await app.inject({
          method: 'DELETE',
          url: `/api/v1/keys/${issuedKeyId}?reason=lost_laptop_test`,
          headers: tmHeaders,
        });
        expect(tmRevoke.statusCode).toBe(200);
        expect(tmRevoke.json().revoked).toBe(true);

        const auditRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=key.revoke&limit=10',
          headers: adminHeaders,
        });
        expect(auditRes.statusCode).toBe(200);
        expect(
          auditRes.json().events.some(
            (e: { targetId: string; actorEmail: string }) =>
              e.targetId === issuedKeyId && e.actorEmail === 'david.chen@acme-fin.internal',
          ),
        ).toBe(true);
      } finally {
        await app.close();
      }
    });

    it('serves FinOps Efficiency, Cost-Center BvA Chargeback, FOCUS 1.2 CSV, Digest & Developer Coaching with RBAC isolation', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-finops-product-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        // 1. Efficiency endpoint returns KPIs, Pareto concentration, What-If baseline & blocks developer role
        const effAdmin = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/efficiency?range=30d',
          headers: adminHeaders,
        });
        expect(effAdmin.statusCode).toBe(200);
        const eff = effAdmin.json();
        expect(typeof eff.kpis.blendedUsdPer1mTokens).toBe('number');
        expect(typeof eff.kpis.thinkingCostSharePct).toBe('number');
        expect(typeof eff.kpis.missedCacheOpportunityUsd).toBe('number');
        expect(Array.isArray(eff.modelEfficiency)).toBe(true);
        expect(Array.isArray(eff.unitEconomicsDaily)).toBe(true);
        expect(Array.isArray(eff.concentration.paretoCurve)).toBe(true);
        expect(eff.whatIfBaseline).toBeTruthy();
        expect(Array.isArray(eff.whatIfBaseline.models)).toBe(true);

        const effDev = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/efficiency?range=30d',
          headers: devHeaders,
        });
        expect(effDev.statusCode).toBe(403);

        // Team manager is automatically clamped to own team
        const effTm = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/efficiency?range=30d',
          headers: tmHeaders,
        });
        expect(effTm.statusCode).toBe(200);
        expect(effTm.json().scope.scopeType).toBe('team');
        expect(effTm.json().scope.clamped).toBe(true);

        // 2. Cost-Center Chargeback & FOCUS 1.2 CSV export
        const cbRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/chargeback?range=mtd',
          headers: adminHeaders,
        });
        expect(cbRes.statusCode).toBe(200);
        const cb = cbRes.json();
        expect(Array.isArray(cb.costCenterRows)).toBe(true);
        expect(cb.costCenterRows.length).toBeGreaterThan(0);
        expect(typeof cb.summary.totalEffectiveBudgetUsd).toBe('number');

        const focusRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/focus/export.csv?range=30d',
          headers: adminHeaders,
        });
        expect(focusRes.statusCode).toBe(200);
        expect(focusRes.headers['content-type']).toContain('text/csv');
        const focusLines = focusRes.body.trim().split('\n');
        expect(focusLines[0]).toContain('BillingPeriodStart,BillingPeriodEnd');
        expect(focusLines[0]).toContain('SkuPriceId,PricingCategory,PricingUnit');
        expect(focusLines[0]).toContain('ListCost,EffectiveCost,BilledCost');

        // 3. Digest preview & RBAC on digest send (team_manager blocked with 403; unconfigured webhook returns 400)
        const digestPrev = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/digest/preview?range=7d',
          headers: adminHeaders,
        });
        expect(digestPrev.statusCode).toBe(200);
        expect(typeof digestPrev.json().projectedEomUsd).toBe('number');

        const digestTmSend = await app.inject({
          method: 'POST',
          url: '/api/v1/analytics/digest/send',
          headers: tmHeaders,
          payload: { target: 'all', range: '7d' },
        });
        expect(digestTmSend.statusCode).toBe(403);

        // 4. Configurable FinOps thresholds persist in ops_settings
        const updateOps = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: {
            cacheTargetPct: 75,
            runawayHourlyUsdThreshold: 20,
            runawayHourlyReqThreshold: 40,
          },
        });
        expect(updateOps.statusCode).toBe(200);
        expect(updateOps.json().cacheTargetPct).toBe(75);
        expect(updateOps.json().runawayHourlyUsdThreshold).toBe(20);
        expect(updateOps.json().runawayHourlyReqThreshold).toBe(40);

        // 5. Developer Portal returns effectiveAllowedModels & personal coaching summary
        const portalRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: devHeaders,
        });
        expect(portalRes.statusCode).toBe(200);
        const portal = portalRes.json();
        expect(Array.isArray(portal.effectiveAllowedModels)).toBe(true);
        expect(portal.effectiveAllowedModels.length).toBeGreaterThan(0);
        expect(portal.coaching).toBeTruthy();
        expect(Array.isArray(portal.coaching.dailyBurn14d)).toBe(true);
        expect(portal.coaching.dailyBurn14d.length).toBe(14);
      } finally {
        await app.close();
      }
    });

    it('serves dual-layer tool analytics, coalesced tool logs, correlated trace tool spans, portal topTools & strict RBAC', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app, services } = await buildApp({ sqlitePath: makeTempDb('agy-wh-tools-telemetry-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        const users = await services.repo.listUsers();
        const devUser = users.find((u) => u.email === 'hannah.brooks@acme-fin.internal')!;
        const tmUser = users.find((u) => u.email === 'david.chen@acme-fin.internal')!;
        const nowIso = new Date().toISOString();
        const traceId = 'c'.repeat(32);

        // Insert overlapping Layer 1 (gateway_wire) + Layer 2 (client_otlp) rows with same toolCallId
        await services.repo.insertToolUsageEvent({
          eventId: 'wire-prop-1',
          eventTs: nowIso,
          telemetrySource: 'gateway_wire',
          eventKind: 'tool_execution',
          requestId: 'req-tool-1',
          traceId,
          conversationId: null,
          trajectoryId: null,
          executionId: null,
          toolCallId: 'call-dedup-1',
          orgId: devUser.orgId,
          buId: devUser.buId,
          teamId: devUser.teamId,
          userId: devUser.userId,
          userEmail: devUser.email,
          clientSurface: 'agy-cli',
          clientVersion: null,
          authMethod: 'virtual_key',
          servedModel: 'gemini-4-neon',
          toolName: 'mcp__github__list_prs',
          toolCategory: 'mcp',
          mcpServer: 'github',
          stepType: null,
          status: 'PROPOSED',
          errorCode: null,
          durationMs: null,
          argBytes: 120,
          resultBytes: null,
          resultEstTokens: null,
          declaredToolCount: 12,
          toolSchemaEstTokens: 2400,
          attributedUsd: 0.04,
          generatorInvocations: null,
          programmingLanguage: null,
          terminationReason: null,
        });
        await services.repo.insertToolUsageEvent({
          eventId: 'otlp-exec-1',
          eventTs: nowIso,
          telemetrySource: 'client_otlp',
          eventKind: 'tool_execution',
          requestId: null,
          traceId,
          conversationId: 'conv-1',
          trajectoryId: 'traj-1',
          executionId: 'exec-1',
          toolCallId: 'call-dedup-1',
          orgId: devUser.orgId,
          buId: devUser.buId,
          teamId: devUser.teamId,
          userId: devUser.userId,
          userEmail: devUser.email,
          clientSurface: 'agy-cli',
          clientVersion: '1.5.31',
          authMethod: 'virtual_key',
          servedModel: null,
          toolName: 'mcp__github__list_prs',
          toolCategory: 'mcp',
          mcpServer: 'github',
          stepType: 'CORTEX_STEP_TYPE_MCP_TOOL',
          status: 'DONE',
          errorCode: null,
          durationMs: 420,
          argBytes: null,
          resultBytes: null,
          resultEstTokens: null,
          declaredToolCount: null,
          toolSchemaEstTokens: null,
          attributedUsd: null,
          generatorInvocations: null,
          programmingLanguage: null,
          terminationReason: null,
        });
        await services.repo.insertToolUsageEvent({
          eventId: 'otlp-tm-1',
          eventTs: nowIso,
          telemetrySource: 'client_otlp',
          eventKind: 'tool_execution',
          requestId: null,
          traceId: 'd'.repeat(32),
          conversationId: 'conv-2',
          trajectoryId: 'traj-2',
          executionId: 'exec-2',
          toolCallId: 'call-tm-1',
          orgId: tmUser.orgId,
          buId: tmUser.buId,
          teamId: tmUser.teamId,
          userId: tmUser.userId,
          userEmail: tmUser.email,
          clientSurface: 'agy-cli',
          clientVersion: '1.5.31',
          authMethod: 'mtls_cert',
          servedModel: 'gemini-4-hydrogen',
          toolName: 'run_command',
          toolCategory: 'terminal',
          mcpServer: null,
          stepType: 'CORTEX_STEP_TYPE_RUN_COMMAND',
          status: 'DONE',
          errorCode: null,
          durationMs: 185,
          argBytes: null,
          resultBytes: null,
          resultEstTokens: null,
          declaredToolCount: null,
          toolSchemaEstTokens: null,
          attributedUsd: 0.01,
          generatorInvocations: null,
          programmingLanguage: null,
          terminationReason: null,
        });

        // 1. Admin sees coalesced count = 2 (not 3!) with 1 deduplicated pair
        const toolsAdmin = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/tools?range=14d',
          headers: adminHeaders,
        });
        expect(toolsAdmin.statusCode).toBe(200);
        const ta = toolsAdmin.json();
        expect(ta.summary.totalInvocations).toBe(2);
        expect(ta.coverage.deduplicatedCount).toBe(1);
        expect(ta.coverage.gatewayWireActive).toBe(true);
        expect(ta.coverage.clientOtlpActive).toBe(true);
        expect(ta.mcpServers.length).toBe(1);
        expect(ta.mcpServers[0].mcpServer).toBe('github');

        // 2. Developer blocked (403) on org analytics/logs; team_manager clamped to own team
        const toolsDev = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/tools?range=14d',
          headers: devHeaders,
        });
        expect(toolsDev.statusCode).toBe(403);

        const toolsTm = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/tools?range=14d',
          headers: tmHeaders,
        });
        expect(toolsTm.statusCode).toBe(200);
        expect(toolsTm.json().scope.scopeType).toBe('team');
        expect(toolsTm.json().scope.scopeId).toBe(tmUser.teamId);

        // 3. CSV export & paginated /api/v1/logs/tools
        const csvRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/tools/export.csv?range=14d',
          headers: adminHeaders,
        });
        expect(csvRes.statusCode).toBe(200);
        expect(csvRes.headers['content-type']).toContain('text/csv');
        expect(csvRes.body).toContain('mcp__github__list_prs');

        const logsRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/tools?toolCategory=mcp',
          headers: adminHeaders,
        });
        expect(logsRes.statusCode).toBe(200);
        expect(logsRes.json().items.length).toBe(2);

        // 4. Trace waterfall correlates execute_tool span by traceId
        const traceRes = await app.inject({
          method: 'GET',
          url: `/api/v1/logs/traces/${traceId}`,
          headers: adminHeaders,
        });
        expect(traceRes.statusCode).toBe(200);
        expect(traceRes.json().spans.some((s: { name: string }) => s.name === 'execute_tool mcp__github__list_prs')).toBe(true);

        // 5. Developer Portal coaching includes personal topTools
        const portalRes = await app.inject({
          method: 'GET',
          url: '/api/v1/portal/me',
          headers: devHeaders,
        });
        expect(portalRes.statusCode).toBe(200);
        expect(portalRes.json().coaching.topTools[0].toolName).toBe('mcp__github__list_prs');
        expect(portalRes.json().coaching.topTools[0].invocations).toBe(1);
      } finally {
        await app.close();
      }
    });
  });

  describe('Phase 2A & 2B Enterprise Hardening Regressions (ACC-01, BUD-01/06, DASH-01/05, GW-01/04, LIVE-02/05/06/07, OBS-05, SEC-07, 6B, 6C)', () => {
    it('preserves admin-initiated suspension across live IdP directory sync (ACC-01)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';

      const mockFetch = vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/v1/groups:lookup')) {
          return new Response(JSON.stringify({ name: 'groups/g-payments' }), { status: 200 });
        }
        if (url.includes('/v1/groups/g-payments/memberships:searchTransitiveMemberships')) {
          return new Response(
            JSON.stringify({
              memberships: [
                {
                  member: 'users/u-hannah',
                  preferredMemberKey: [{ id: 'hannah.brooks@acme-fin.internal' }],
                  displayName: 'Hannah Brooks',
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
      const { app, services } = await buildApp(
        { sqlitePath: makeTempDb('agy-wh-acc01-') },
        { idpDirectorySync: dirSync },
      );

      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };

        await app.inject({
          method: 'PUT',
          url: '/api/v1/identity/config',
          headers: adminHeaders,
          payload: {
            activeProvider: 'gcp_cloud_identity',
            gcpCustomerId: 'C0TESTACC01',
            autoOffboardEnabled: false,
          },
        });
        await app.inject({
          method: 'POST',
          url: '/api/v1/identity/mappings',
          headers: adminHeaders,
          payload: {
            idpProvider: 'gcp_cloud_identity',
            idpGroupId: 'payments-devs@acme-fin.internal',
            idpGroupName: 'Payments Devs',
            orgId: SEED_ORG_ID,
            buId: SEED_BU_IDS.platform,
            teamId: SEED_TEAM_IDS.paymentsCore,
            assignedRole: 'developer',
            priority: 10,
          },
        });

        // Admin suspends Hannah -> statusSource='admin'
        const suspendRes = await app.inject({
          method: 'PATCH',
          url: `/api/v1/hierarchy/users/${SEED_USER_IDS.hannah}`,
          headers: adminHeaders,
          payload: { status: 'suspended' },
        });
        expect(suspendRes.statusCode).toBe(200);
        expect(suspendRes.json().status).toBe('suspended');
        expect(suspendRes.json().statusSource).toBe('admin');

        // IdP directory sync sees Hannah as active in the mapped group, yet MUST preserve admin suspension!
        const drySync = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync?dryRun=true',
          headers: adminHeaders,
          payload: {},
        });
        expect(drySync.statusCode).toBe(200);
        expect(
          drySync.json().plannedActions?.some(
            (a: { email: string; action: string }) =>
              a.email === 'hannah.brooks@acme-fin.internal' && a.action === 'skip_admin_suspended',
          ),
        ).toBe(true);

        const liveSync = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: adminHeaders,
          payload: {},
        });
        expect(liveSync.statusCode).toBe(200);

        const afterSyncUser = await services.repo.getUser(SEED_USER_IDS.hannah);
        expect(afterSyncUser?.status).toBe('suspended');
        expect(afterSyncUser?.statusSource).toBe('admin');
      } finally {
        await app.close();
      }
    });

    it('enforces Segregation of Duties (BUD-01/SEC-05), strips top-ups on PUT /budgets, and supports 3-state bulk-apply + dry-run (BUD-06)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app, services } = await buildApp({ sqlitePath: makeTempDb('agy-wh-bud01-') });
      try {
        const orgAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const buAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:marcus.vance@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        // 1. team_manager cannot edit own personal cap or own team envelope (403 SELF_CAP_EDIT_FORBIDDEN)
        const tmSelfUserPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/user/${SEED_USER_IDS.david}`,
          headers: tmHeaders,
          payload: { monthlyUsdLimit: 9999 },
        });
        expect(tmSelfUserPut.statusCode).toBe(403);
        expect(tmSelfUserPut.json().code).toBe('SELF_CAP_EDIT_FORBIDDEN');

        const tmSelfTeamPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/team/${SEED_TEAM_IDS.paymentsCore}`,
          headers: tmHeaders,
          payload: { monthlyUsdLimit: 9999 },
        });
        expect(tmSelfTeamPut.statusCode).toBe(403);
        expect(tmSelfTeamPut.json().code).toBe('SELF_CAP_EDIT_FORBIDDEN');

        // bu_admin cannot edit own BU envelope (403 SELF_CAP_EDIT_FORBIDDEN)
        const buSelfEnvPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/bu/${SEED_BU_IDS.digital}`,
          headers: buAdminHeaders,
          payload: { monthlyUsdLimit: 99999 },
        });
        expect(buSelfEnvPut.statusCode).toBe(403);
        expect(buSelfEnvPut.json().code).toBe('SELF_CAP_EDIT_FORBIDDEN');

        // 2. Direct PUT /budgets strips tempTopupUsd and tempTopupExpiresAt (cannot forge top-ups!)
        const spoofTopupPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/user/${SEED_USER_IDS.hannah}`,
          headers: tmHeaders,
          payload: {
            monthlyUsdLimit: 450,
            dailyUsdLimit: 55,
            tempTopupUsd: 5000,
            tempTopupExpiresAt: '2030-01-01T00:00:00.000Z',
          },
        });
        expect(spoofTopupPut.statusCode).toBe(200);
        expect(spoofTopupPut.json().monthlyUsdLimit).toBe(450);
        expect(spoofTopupPut.json().tempTopupUsd).toBe(0);
        expect(spoofTopupPut.json().tempTopupExpiresAt).toBeNull();

        // 3. team_manager requesting a team top-up gets requesterUserId locked to self & CANNOT self-approve (403 SELF_APPROVAL_FORBIDDEN)
        const existingPendingPayments = await services.repo.findPendingTopUpRequest(
          'team',
          SEED_TEAM_IDS.paymentsCore,
        );
        if (existingPendingPayments) {
          await services.repo.cancelOrRevokeTopUpRequest(
            existingPendingPayments.requestId,
            'test-cleanup@enterprise.local',
          );
        }
        const tmTopupReq = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: tmHeaders,
          payload: {
            requesterUserId: SEED_USER_IDS.hannah, // spoof attempt must be ignored for non-org_admin
            scopeType: 'team',
            scopeId: SEED_TEAM_IDS.paymentsCore,
            requestedUsd: 300,
            durationDays: 7,
            justification: 'Sprint load test surge',
          },
        });
        expect(tmTopupReq.statusCode).toBe(201);
        expect(tmTopupReq.json().requesterUserId).toBe(SEED_USER_IDS.david);
        const tmReqId = tmTopupReq.json().requestId as string;

        const tmSelfApprove = await app.inject({
          method: 'POST',
          url: `/api/v1/topups/${tmReqId}/decide`,
          headers: tmHeaders,
          payload: { decision: 'approved' },
        });
        expect(tmSelfApprove.statusCode).toBe(403);
        expect(tmSelfApprove.json().code).toBe('SELF_APPROVAL_FORBIDDEN');

        // bu_admin cannot approve own BU top-up request (403 SELF_APPROVAL_FORBIDDEN)
        const buTopupReq = await app.inject({
          method: 'POST',
          url: '/api/v1/topups',
          headers: orgAdminHeaders,
          payload: {
            requesterUserId: SEED_USER_IDS.maya,
            scopeType: 'bu',
            scopeId: SEED_BU_IDS.digital,
            requestedUsd: 1000,
            durationDays: 14,
            justification: 'Q4 product launch',
          },
        });
        expect(buTopupReq.statusCode).toBe(201);
        const buReqId = buTopupReq.json().requestId as string;

        const buSelfApprove = await app.inject({
          method: 'POST',
          url: `/api/v1/topups/${buReqId}/decide`,
          headers: buAdminHeaders,
          payload: { decision: 'approved' },
        });
        expect(buSelfApprove.statusCode).toBe(403);
        expect(buSelfApprove.json().code).toBe('SELF_APPROVAL_FORBIDDEN');

        // 4. BUD-06: 3-state dailyCapMode ('keep' | 'set' | 'remove') + dryRun preview without mutating DB
        const dryRes = await app.inject({
          method: 'POST',
          url: '/api/v1/budgets/bulk-apply',
          headers: orgAdminHeaders,
          payload: {
            teamId: SEED_TEAM_IDS.paymentsCore,
            monthlyUsdLimit: 600,
            dailyCapMode: 'keep',
            dryRun: true,
          },
        });
        expect(dryRes.statusCode).toBe(200);
        expect(dryRes.json().dryRun).toBe(true);
        expect(dryRes.json().updatedCount).toBe(0);
        expect(dryRes.json().affectedCount).toBeGreaterThanOrEqual(2);
        expect(typeof dryRes.json().customCapsOverriddenCount).toBe('number');
        expect(Array.isArray(dryRes.json().sampleUsers)).toBe(true);
        // Verify dryRun did NOT mutate Hannah's $450 monthly cap
        const hannahAfterDry = await services.repo.getBudgetPolicy('user', SEED_USER_IDS.hannah);
        expect(hannahAfterDry?.monthlyUsdLimit).toBe(450);
        expect(hannahAfterDry?.dailyUsdLimit).toBe(55);

        // dailyCapMode='keep' preserves Hannah's $55 daily cap while updating monthly to $600
        const keepRes = await app.inject({
          method: 'POST',
          url: '/api/v1/budgets/bulk-apply',
          headers: orgAdminHeaders,
          payload: {
            teamId: SEED_TEAM_IDS.paymentsCore,
            monthlyUsdLimit: 600,
            dailyCapMode: 'keep',
          },
        });
        expect(keepRes.statusCode).toBe(200);
        const hannahAfterKeep = await services.repo.getBudgetPolicy('user', SEED_USER_IDS.hannah);
        expect(hannahAfterKeep?.monthlyUsdLimit).toBe(600);
        expect(hannahAfterKeep?.dailyUsdLimit).toBe(55);

        // dailyCapMode='set' updates daily cap explicitly
        const setRes = await app.inject({
          method: 'POST',
          url: '/api/v1/budgets/bulk-apply',
          headers: orgAdminHeaders,
          payload: {
            teamId: SEED_TEAM_IDS.paymentsCore,
            monthlyUsdLimit: 600,
            dailyCapMode: 'set',
            dailyUsdLimit: 80,
          },
        });
        expect(setRes.statusCode).toBe(200);
        expect((await services.repo.getBudgetPolicy('user', SEED_USER_IDS.hannah))?.dailyUsdLimit).toBe(80);

        // dailyCapMode='remove' clears daily cap to null
        const removeRes = await app.inject({
          method: 'POST',
          url: '/api/v1/budgets/bulk-apply',
          headers: orgAdminHeaders,
          payload: {
            teamId: SEED_TEAM_IDS.paymentsCore,
            monthlyUsdLimit: 600,
            dailyCapMode: 'remove',
          },
        });
        expect(removeRes.statusCode).toBe(200);
        expect((await services.repo.getBudgetPolicy('user', SEED_USER_IDS.hannah))?.dailyUsdLimit).toBeNull();
      } finally {
        await app.close();
      }
    });

    it('clamps team_manager chargeback, FOCUS 1.2 CSV, and digest strictly to own team with zero cross-team emails (DASH-01)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-dash01-') });
      try {
        // David Chen manages team-payments-core inside bu-platform; sibling team-cloud-infra has Elena & Alex
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };

        const cbRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/chargeback?range=30d',
          headers: tmHeaders,
        });
        expect(cbRes.statusCode).toBe(200);
        const cb = cbRes.json();
        expect(cb.scope.scopeType).toBe('team');
        expect(cb.scope.scopeId).toBe(SEED_TEAM_IDS.paymentsCore);
        const previewJson = JSON.stringify(cb.focusPreview);
        expect(previewJson).not.toContain('elena.rostova@acme-fin.internal');
        expect(previewJson).not.toContain('alex.rivera@acme-fin.internal');
        expect(previewJson).not.toContain('marcus.vance@acme-fin.internal');

        const focusRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/focus/export.csv?range=30d',
          headers: tmHeaders,
        });
        expect(focusRes.statusCode).toBe(200);
        expect(focusRes.body).not.toContain('elena.rostova@acme-fin.internal');
        expect(focusRes.body).not.toContain('alex.rivera@acme-fin.internal');
        expect(focusRes.body).not.toContain('team-cloud-infra');

        const digestRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/digest/preview?range=7d',
          headers: tmHeaders,
        });
        expect(digestRes.statusCode).toBe(200);
        expect(digestRes.json().scopeName).not.toContain('Platform');
      } finally {
        await app.close();
      }
    });

    it('enforces optimistic concurrency lock on ops settings (GW-01), browser security headers (LIVE-06), and directory_sync SA role isolation (LIVE-07)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      process.env.OIDC_SERVICE_ACCOUNT_ROLES =
        'sync-bot@demo.iam.gserviceaccount.com=directory_sync';
      const { app } = await buildApp({ sqlitePath: makeTempDb('agy-wh-gw01-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const syncSaHeaders = {
          'x-goog-authenticated-user-email':
            'accounts.google.com:sync-bot@demo.iam.gserviceaccount.com',
        };

        // LIVE-06: Security headers present on responses
        const initialRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
        });
        expect(initialRes.statusCode).toBe(200);
        expect(initialRes.headers['x-frame-options']).toBe('DENY');
        expect(initialRes.headers['x-content-type-options']).toBe('nosniff');
        expect(String(initialRes.headers['content-security-policy'] ?? '')).toContain("default-src 'self'");
        expect(String(initialRes.headers['cache-control'] ?? '')).toContain('no-store');

        const initialUpdatedAt = initialRes.json().updatedAt as string;

        // First update with matching expectedUpdatedAt succeeds
        const firstUpdate = await app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: {
            expectedUpdatedAt: initialUpdatedAt,
            cacheTargetPct: 72,
          },
        });
        expect(firstUpdate.statusCode).toBe(200);
        const newUpdatedAt = firstUpdate.json().updatedAt as string;

        // GW-01: Concurrent stale expectedUpdatedAt fails with 409 STALE_SETTINGS
        const staleUpdate = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: {
            expectedUpdatedAt: '2020-01-01T00:00:00.000Z',
            cacheTargetPct: 60,
          },
        });
        expect(staleUpdate.statusCode).toBe(409);
        expect(staleUpdate.json().code).toBe('STALE_SETTINGS');
        expect(staleUpdate.json().currentUpdatedAt).toBe(newUpdatedAt);

        // LIVE-07: directory_sync SA can invoke POST /api/v1/identity/sync & GET /api/v1/health,
        // but is strictly denied (403 FORBIDDEN_ROLE) on admin settings and SOC logs!
        const saSyncRes = await app.inject({
          method: 'POST',
          url: '/api/v1/identity/sync',
          headers: syncSaHeaders,
          payload: {},
        });
        expect(saSyncRes.statusCode).toBe(200);

        const saSettingsDenied = await app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: syncSaHeaders,
          payload: { cacheTargetPct: 50 },
        });
        expect(saSettingsDenied.statusCode).toBe(403);
        expect(saSettingsDenied.json().code).toBe('FORBIDDEN_ROLE');

        const saSocDenied = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/soc',
          headers: syncSaHeaders,
        });
        expect(saSocDenied.statusCode).toBe(403);
        expect(saSocDenied.json().code).toBe('FORBIDDEN_ROLE');
      } finally {
        await app.close();
      }
    });

    it('computes accurate 24h availability excluding 429 blocks (LIVE-05), flags degraded IdP health (LIVE-02), audits simulate/SOC/exports (GW-04, SEC-07), and isolates bu_admin audit logs (OBS-05)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'bootstrap';
      const { app, services } = await buildApp({
        sqlitePath: makeTempDb('agy-wh-live05-'),
        bootstrapAdminEmail: 'org-admin@corp.local',
        enableGatewaySimulator: true,
      });
      try {
        const users = await services.repo.listUsers({ status: 'active' });
        const admin = users.find((u) => u.role === 'org_admin')!;
        const orgs = await services.repo.listOrganizations();
        const bus = await services.repo.listBusinessUnits();
        const teams = await services.repo.listTeams();

        const otherBu = await services.repo.createBusinessUnit({
          orgId: orgs[0].orgId,
          name: 'Digital Channels',
          costCenter: 'CC-DIG-01',
        });
        const otherTeam = await services.repo.createTeam({
          orgId: orgs[0].orgId,
          buId: otherBu.buId,
          name: 'Mobile Apps',
          managerEmail: 'mobile-lead@corp.local',
        });
        const buAdmin = await services.repo.createUser({
          email: 'buadmin.dig@corp.local',
          displayName: 'Digital BU Admin',
          orgId: orgs[0].orgId,
          buId: otherBu.buId,
          teamId: otherTeam.teamId,
          role: 'bu_admin',
          status: 'active',
        });
        const targetDev = await services.repo.createUser({
          email: 'dev.primary@corp.local',
          displayName: 'Primary Dev',
          orgId: orgs[0].orgId,
          buId: bus[0].buId,
          teamId: teams[0].teamId,
          role: 'developer',
          status: 'active',
        });
        await services.repo.upsertBudgetPolicy('user', targetDev.userId, {
          monthlyUsdLimit: 200,
          dailyUsdLimit: 50,
          updatedBy: admin.email,
        });

        const adminHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${admin.email}`,
        };
        const buAdminHeaders = {
          'x-goog-authenticated-user-email': `accounts.google.com:${buAdmin.email}`,
        };

        // Insert 8 HTTP 200 events + 2 HTTP 429 budget-block events within the last 24h (0 HTTP 5xx)
        const nowIso = new Date().toISOString();
        for (let i = 0; i < 10; i += 1) {
          const isBlock = i >= 8;
          await services.repo.insertFinOpsEvent({
            eventId: `evt-slo-${i}`,
            requestId: `req-slo-${i}`,
            traceId: `tr-slo-${i}`,
            eventTs: nowIso,
            orgId: orgs[0].orgId,
            buId: bus[0].buId,
            teamId: teams[0].teamId,
            userId: targetDev.userId,
            userEmail: targetDev.email,
            clientSurface: 'antigravity-ide',
            requestedModel: 'gemini-4-hydrogen',
            servedModel: 'gemini-4-hydrogen',
            provider: 'google',
            budgetAction: isBlock ? 'BLOCK' : 'ALLOW',
            triggeredScope: isBlock ? 'user_monthly' : null,
            wasDowngraded: false,
            inputTokens: isBlock ? 0 : 1000,
            cachedInputTokens: 0,
            outputTokens: isBlock ? 0 : 200,
            thinkingTokens: 0,
            costMicroUsd: isBlock ? 0 : 1000,
            estimatedUsd: isBlock ? 0 : 0.001,
            cacheSavingsUsd: 0,
            latencyMs: 120,
            httpStatus: isBlock ? 429 : 200,
          });
        }

        // LIVE-05: 429 budget blocks MUST NOT penalize Gateway 24h availability (100% availability, 80% 2xx share, 2 governance blocks)
        const health1 = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/health-summary',
          headers: adminHeaders,
        });
        expect(health1.statusCode).toBe(200);
        const slo1 = health1.json().slo24h;
        expect(slo1.totalRequests).toBe(10);
        expect(slo1.budgetBlock429Count).toBe(2);
        expect(slo1.error5xxCount).toBe(0);
        expect(slo1.availabilityPct).toBe(100);
        expect(slo1.successRatePct).toBe(100);
        expect(slo1.governanceBlocksCount).toBe(2);
        expect(slo1.success2xxSharePct).toBe(80);

        // Inserting 1 HTTP 500 error drops availabilityPct below 100 while preserving 429 exclusion
        await services.repo.insertFinOpsEvent({
          eventId: 'evt-slo-500',
          requestId: 'req-slo-500',
          traceId: 'tr-slo-500',
          eventTs: nowIso,
          orgId: orgs[0].orgId,
          buId: bus[0].buId,
          teamId: teams[0].teamId,
          userId: targetDev.userId,
          userEmail: targetDev.email,
          clientSurface: 'antigravity-ide',
          requestedModel: 'gemini-4-hydrogen',
          servedModel: 'gemini-4-hydrogen',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 0,
          cachedInputTokens: 0,
          outputTokens: 0,
          thinkingTokens: 0,
          costMicroUsd: 0,
          estimatedUsd: 0,
          cacheSavingsUsd: 0,
          latencyMs: 300,
          httpStatus: 500,
        });
        const healthWith500 = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/health-summary',
          headers: adminHeaders,
        });
        expect(healthWith500.json().slo24h.error5xxCount).toBe(1);
        expect(healthWith500.json().slo24h.availabilityPct).toBeCloseTo(90.91, 1);

        // LIVE-02: Mark idp_sync degraded when lastSyncMode === 'jit_claims_only'
        await services.repo.upsertIdpConfig({
          activeProvider: 'gcp_cloud_identity',
          lastSyncMode: 'jit_claims_only',
          lastSyncGroupsDiscovered: 0,
        });
        const health2 = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/health-summary',
          headers: adminHeaders,
        });
        const idpComp = health2
          .json()
          .components.find((c: { id: string }) => c.id === 'idp_sync');
        expect(idpComp?.status).toBe('degraded');

        // GW-04: Executing /api/v1/gateway/simulate billed to another user writes gateway.simulate_as_user audit
        const simRes = await app.inject({
          method: 'POST',
          url: '/api/v1/gateway/simulate',
          headers: adminHeaders,
          payload: {
            userId: targetDev.userId,
            modelId: 'gemini-4-hydrogen',
            prompt: 'Audit check prompt',
          },
        });
        expect(simRes.statusCode).toBe(200);

        // SEC-07: Full-body SOC query and CSV export record soc.view and logs.export audits
        const socRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/soc?includeFullBody=true',
          headers: adminHeaders,
        });
        expect(socRes.statusCode).toBe(200);

        const csvRes = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/finops/export.csv',
          headers: adminHeaders,
        });
        expect(csvRes.statusCode).toBe(200);

        const simAudits = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=gateway.simulate_as_user',
          headers: adminHeaders,
        });
        expect(simAudits.statusCode).toBe(200);
        expect(simAudits.json().events.some((e: { targetId: string }) => e.targetId === targetDev.userId)).toBe(true);

        const socAudits = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=soc.view',
          headers: adminHeaders,
        });
        expect(socAudits.json().events.length).toBeGreaterThanOrEqual(1);

        const exportAudits = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=logs.export',
          headers: adminHeaders,
        });
        expect(exportAudits.json().events.length).toBeGreaterThanOrEqual(1);

        // OBS-05: bu_admin audit log query strictly excludes targets outside their own BU
        const buAdminAudits = await app.inject({
          method: 'GET',
          url: '/api/v1/logs/admin?action=gateway.simulate_as_user',
          headers: buAdminHeaders,
        });
        expect(buAdminAudits.statusCode).toBe(200);
        expect(
          buAdminAudits.json().events.some((e: { targetId: string }) => e.targetId === targetDev.userId),
        ).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('serves Org-Wide Top Spenders + formula-safe CSV (6B), uncapped scope flags (DASH-05), and Tenant Config Export/Import round-trip (6C)', async () => {
      process.env.AUTH_MODE = 'gcp_identity';
      process.env.TRUST_IAP_HEADERS = 'true';
      process.env.SEED_MODE = 'demo';
      const { app, services } = await buildApp({ sqlitePath: makeTempDb('agy-wh-6bc-') });
      try {
        const adminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:priya.nair@acme-fin.internal',
        };
        const buAdminHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:marcus.vance@acme-fin.internal',
        };
        const tmHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:david.chen@acme-fin.internal',
        };
        const devHeaders = {
          'x-goog-authenticated-user-email': 'accounts.google.com:hannah.brooks@acme-fin.internal',
        };

        // DASH-05: Uncapped org policy reports monthlyUncapped=true / uncapped=true and 0% utilization
        const uncappedPut = await app.inject({
          method: 'PUT',
          url: `/api/v1/budgets/org/${SEED_ORG_ID}`,
          headers: adminHeaders,
          payload: { monthlyUsdLimit: 0, monthlyUncapped: true },
        });
        expect(uncappedPut.statusCode).toBe(200);

        const usageRes = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/usage?scopeType=org&range=mtd',
          headers: adminHeaders,
        });
        expect(usageRes.statusCode).toBe(200);
        expect(usageRes.json().scope.monthlyUncapped).toBe(true);
        expect(usageRes.json().scope.uncapped).toBe(true);
        expect(usageRes.json().scope.utilizationPct).toBe(0);
        expect(usageRes.json().summary.uncapped).toBe(true);

        const ovRes = await app.inject({
          method: 'GET',
          url: '/api/v1/overview?range=mtd',
          headers: adminHeaders,
        });
        expect(ovRes.statusCode).toBe(200);
        expect(ovRes.json().kpis.orgMonthlyUncapped).toBe(true);
        expect(ovRes.json().kpis.uncapped).toBe(true);
        expect(ovRes.json().kpis.orgUtilizationPct).toBe(0);

        // Workstream 6B: Org-Wide Top Spenders endpoint + RBAC + formula-safe CSV export
        await services.repo.updateUser(SEED_USER_IDS.hannah, { displayName: '=CMD|Hannah' });

        const topAdmin = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/top-spenders?range=30d&page=1&pageSize=5',
          headers: adminHeaders,
        });
        expect(topAdmin.statusCode).toBe(200);
        const topBody = topAdmin.json();
        expect(topBody.items.length).toBeGreaterThan(0);
        expect(topBody.items.length).toBeLessThanOrEqual(5);
        expect(topBody.total).toBeGreaterThanOrEqual(topBody.items.length);
        const first = topBody.items[0];
        expect(first.userId).toBeTruthy();
        expect(first.userEmail).toBe(first.email);
        expect(typeof first.spendUsd).toBe('number');
        expect(typeof first.monthlyLimitUsd).toBe('number');
        expect(typeof first.utilizationPct).toBe('number');
        expect(typeof first.cacheHitRatePct).toBe('number');

        const topTm = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/top-spenders?range=30d',
          headers: tmHeaders,
        });
        expect(topTm.statusCode).toBe(200);
        expect(topTm.json().scope.scopeType).toBe('team');
        expect(
          topTm.json().items.every((u: { teamId: string }) => u.teamId === SEED_TEAM_IDS.paymentsCore),
        ).toBe(true);

        const topDev = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/top-spenders?range=30d',
          headers: devHeaders,
        });
        expect(topDev.statusCode).toBe(403);

        const topCsv = await app.inject({
          method: 'GET',
          url: '/api/v1/analytics/top-spenders/export.csv?range=30d',
          headers: adminHeaders,
        });
        expect(topCsv.statusCode).toBe(200);
        expect(topCsv.headers['content-type']).toContain('text/csv');
        expect(topCsv.body).toContain("'=CMD|Hannah");

        // Workstream 6C: Tenant Config Export (sanitized — omits webhook secrets) & Idempotent Import round-trip
        await app.inject({
          method: 'PATCH',
          url: '/api/v1/ops/settings',
          headers: adminHeaders,
          payload: { slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/SECRET123' },
        });

        const buExportDenied = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/export-config',
          headers: buAdminHeaders,
        });
        expect(buExportDenied.statusCode).toBe(403);

        const exportRes = await app.inject({
          method: 'GET',
          url: '/api/v1/ops/export-config',
          headers: adminHeaders,
        });
        expect(exportRes.statusCode).toBe(200);
        const exported = exportRes.json();
        expect(exported.schemaVersion).toBe('1.0');
        expect(exported.organizations.length).toBeGreaterThanOrEqual(1);
        expect(exported.models.length).toBeGreaterThanOrEqual(1);
        expect(exported.opsSettings.slackWebhookUrl).toBeUndefined();
        expect(JSON.stringify(exported)).not.toContain('SECRET123');

        // Dry-run import with a new team reports creates without mutating DB
        const modifiedConfig = {
          ...exported,
          teams: [
            ...exported.teams,
            {
              teamId: 'team-imported-cohort',
              buId: SEED_BU_IDS.platform,
              orgId: SEED_ORG_ID,
              name: 'Imported Cohort Team',
              managerEmail: 'imported-lead@acme-fin.internal',
              active: true,
              expiresAt: null,
            },
          ],
          budgetPolicies: [
            ...exported.budgetPolicies,
            {
              scopeType: 'team',
              scopeId: 'team-imported-cohort',
              monthlyUsdLimit: 1800,
              dailyUsdLimit: null,
            },
          ],
        };

        const dryImport = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/import-config?dryRun=true',
          headers: adminHeaders,
          payload: { config: modifiedConfig },
        });
        expect(dryImport.statusCode).toBe(200);
        expect(dryImport.json().dryRun).toBe(true);
        expect(dryImport.json().diff.creates).toContain('team:team-imported-cohort');
        expect(await services.repo.getTeam('team-imported-cohort')).toBeNull();

        // Live import creates team & policy cleanly; second import is idempotent
        const liveImport = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/import-config',
          headers: adminHeaders,
          payload: { dryRun: false, config: modifiedConfig },
        });
        expect(liveImport.statusCode).toBe(200);
        expect(liveImport.json().dryRun).toBe(false);
        const importedTeam = await services.repo.getTeam('team-imported-cohort');
        expect(importedTeam?.name).toBe('Imported Cohort Team');
        const importedPolicy = await services.repo.getBudgetPolicy('team', 'team-imported-cohort');
        expect(importedPolicy?.monthlyUsdLimit).toBe(1800);

        const repeatImport = await app.inject({
          method: 'POST',
          url: '/api/v1/ops/import-config',
          headers: adminHeaders,
          payload: { dryRun: false, config: modifiedConfig },
        });
        expect(repeatImport.statusCode).toBe(200);
        expect(repeatImport.json().diff.creates).not.toContain('team:team-imported-cohort');
        expect(repeatImport.json().diff.updates).toContain('team:team-imported-cohort');
      } finally {
        await app.close();
      }
    });
  });
});
