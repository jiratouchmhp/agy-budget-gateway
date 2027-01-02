import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentHealthCheck, FinOpsEvent, ToolUsageEvent, User } from '@agy/shared';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { resolveReportScope } from '../routes/context.js';
import { didModelArmorWork } from '../routes/models.js';
import { buildApp } from '../server.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';
import { getLocalMidnightIsoInTz } from '../services/budgetEngine.js';

const ADMIN = 'org-admin@corp.example';
const NOW = '2026-12-22T10:00:00.000Z';
const headersFor = (email: string) => ({
  'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
});
const tempDirs: string[] = [];
const makeTempDb = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fixes-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
};

async function start() {
  vi.useFakeTimers({ now: new Date(NOW), toFake: ['Date'] });
  const { app, services } = await buildApp({
    nodeEnv: 'test',
    logLevel: 'silent',
    databaseUrl: '',
    redisUrl: '',
    litellmInternalUrl: '',
    sqlitePath: makeTempDb(),
    authMode: 'gcp_identity',
    trustIapHeaders: true,
    seedMode: 'bootstrap',
    bootstrapAdminEmail: ADMIN,
  });
  const { repo } = services;
  const [org] = await repo.listOrganizations();
  const unit = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Engineering', costCenter: 'CC-1' });
  const team = await repo.createTeam({
    orgId: org.orgId,
    buId: unit.buId,
    name: 'Platform',
    managerEmail: 'lead@corp.example',
  });
  await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit: 1_000 });
  const addPerson = async (name: string, role: User['role'] = 'developer') => {
    const user = await repo.createUser({
      email: `${name.toLowerCase()}@corp.example`,
      displayName: name,
      orgId: org.orgId,
      buId: unit.buId,
      teamId: team.teamId,
      role,
      status: 'active',
    });
    await repo.upsertBudgetPolicy('user', user.userId, { monthlyUsdLimit: 100, dailyUsdLimit: null });
    return user;
  };
  const people = {
    ana: await addPerson('Ana'),
    unitAdmin: await addPerson('Uma', 'bu_admin'),
    manager: await addPerson('Tom', 'team_manager'),
  };
  const post = async (url: string, payload: Record<string, unknown>, email = ADMIN) => {
    const res = await app.inject({ method: 'POST', url, headers: headersFor(email), payload });
    return { status: res.statusCode, body: res.json() };
  };
  const get = async (url: string, email = ADMIN) => {
    const res = await app.inject({ method: 'GET', url, headers: headersFor(email) });
    expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
    return res.json();
  };
  const askFor = (
    requestedUsd: number,
    opts?: { durationDays?: number; targetPeriod?: 'daily' | 'monthly' },
  ) =>
    repo.createTopUpRequest({
      requesterUserId: people.ana.userId,
      scopeType: 'user',
      scopeId: people.ana.userId,
      requestedUsd,
      durationDays: opts?.durationDays ?? 7,
      ...(opts?.targetPeriod ? { targetPeriod: opts.targetPeriod } : {}),
      justification: 'Release week',
    });
  const grantsOf = async (userId: string) =>
    (await repo.getBudgetPolicy('user', userId))!.activeTopupGrants ?? [];
  return { app, services, repo, org, unit, team, ...people, post, get, askFor, grantsOf };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Approving another amount', () => {
  it('is one decision that grants the amount and records both amounts', async () => {
    const o = await start();
    try {
      const request = await o.askFor(350);
      const { status, body } = await o.post(`/api/v1/topups/${request.requestId}/decide`, {
        decision: 'approved',
        approvedUsd: 200,
        decisionNote: 'Enough for this week.',
      });
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.topup).toMatchObject({
        status: 'approved',
        requestedUsd: 350,
        approvedUsd: 200,
        decisionNote: 'Approved $200.00 instead of $350.00. Enough for this week.',
      });
      expect(await o.grantsOf(o.ana.userId)).toMatchObject([
        { requestId: request.requestId, amountUsd: 200 },
      ]);
      const all = await o.repo.listTopUpRequests({});
      expect(all).toHaveLength(1);

      const { events } = await o.repo.listAdminAuditEvents({ limit: 10, offset: 0 });
      const event = events.find((e) => e.action === 'topup.approved')!;
      expect(event.summary).toContain('Approved $200 top-up instead of the $350 asked for');
      expect(JSON.parse(event.afterJson!)).toMatchObject({ requestedUsd: 350, approvedUsd: 200 });

      const again = await o.post(`/api/v1/topups/${request.requestId}/decide`, {
        decision: 'approved',
        approvedUsd: 50,
      });
      expect(again.status).toBe(409);
      expect(await o.grantsOf(o.ana.userId)).toHaveLength(1);
    } finally {
      await o.app.close();
    }
  });

  it('sends a message with both amounts', async () => {
    const o = await start();
    try {
      await o.repo.upsertOpsSettings({ slackWebhookUrl: 'https://hooks.slack.com/services/T0/B0/x' });
      const sent: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        sent.push(String(init?.body));
        return new Response('ok');
      });
      const request = await o.askFor(350);
      await o.post(`/api/v1/topups/${request.requestId}/decide`, { decision: 'approved', approvedUsd: 200 });
      await vi.waitFor(() =>
        expect(sent.join()).toContain(
          '+$200.00 per day (7 days, $200.00 added to monthly ceiling) instead of the $350.00 asked for',
        ),
      );
    } finally {
      await o.app.close();
    }
  });

  it('treats the same amount as a normal approval, and refuses an amount on a decline', async () => {
    const o = await start();
    try {
      const url = `/api/v1/topups/${(await o.askFor(80)).requestId}/decide`;
      expect((await o.post(url, { decision: 'rejected', approvedUsd: 50 })).status).toBe(400);
      expect((await o.post(url, { decision: 'approved', approvedUsd: 0 })).status).toBe(400);
      const { body } = await o.post(url, { decision: 'approved', approvedUsd: 80 });
      expect(body.topup).toMatchObject({ approvedUsd: null, decisionNote: null });
      expect(await o.grantsOf(o.ana.userId)).toMatchObject([{ amountUsd: 80 }]);
    } finally {
      await o.app.close();
    }
  });

  it('keeps to the limits of a normal approval', async () => {
    const o = await start();
    try {
      await o.repo.upsertOpsSettings({ topupBuAdminThresholdUsd: 100, topupOrgAdminThresholdUsd: 300 });
      const url = `/api/v1/topups/${(await o.askFor(90, { targetPeriod: 'monthly' })).requestId}/decide`;
      const more = (approvedUsd: number) => ({ decision: 'approved', approvedUsd });
      expect(await o.post(url, more(101), o.manager.email)).toMatchObject({
        status: 403,
        body: { code: 'TOPUP_THRESHOLD_REQUIRES_BU_ADMIN' },
      });
      expect(await o.post(url, more(301), o.unitAdmin.email)).toMatchObject({
        status: 403,
        body: { code: 'TOPUP_THRESHOLD_REQUIRES_ORG_ADMIN' },
      });
      // A request above the limit cannot be closed by granting a smaller part of it.
      const large = `/api/v1/topups/${(await o.askFor(400, { targetPeriod: 'monthly' })).requestId}/decide`;
      expect((await o.post(large, more(50), o.unitAdmin.email)).status).toBe(403);
      expect(await o.grantsOf(o.ana.userId)).toEqual([]);
      expect((await o.post(url, more(300), o.unitAdmin.email)).status).toBe(200);
      expect(await o.grantsOf(o.ana.userId)).toMatchObject([{ amountUsd: 300 }]);
    } finally {
      await o.app.close();
    }
  });

  it('leaves the request open when the amount cannot be added', async () => {
    const o = await start();
    try {
      const request = await o.askFor(350);
      vi.spyOn(o.repo, 'applyTopUpToPolicy').mockResolvedValue(null);
      const url = `/api/v1/topups/${request.requestId}/decide`;
      expect((await o.post(url, { decision: 'approved', approvedUsd: 200 })).status).toBe(422);
      vi.mocked(o.repo.applyTopUpToPolicy).mockRejectedValue(new Error('disk full'));
      expect((await o.post(url, { decision: 'approved', approvedUsd: 200 })).status).toBe(500);
      expect(await o.repo.getTopUpRequest(request.requestId)).toMatchObject({
        status: 'pending',
        approvedUsd: null,
      });
    } finally {
      await o.app.close();
    }
  });

  it('takes back the granted amount, not the one asked for', async () => {
    const o = await start();
    try {
      const request = await o.askFor(350);
      await o.post(`/api/v1/topups/${request.requestId}/decide`, { decision: 'approved', approvedUsd: 200 });
      const res = await o.app.inject({
        method: 'DELETE',
        url: `/api/v1/topups/${request.requestId}`,
        headers: headersFor(ADMIN),
      });
      expect(res.json()).toMatchObject({ revoked: true, revokedGrantUsd: 200 });
      expect(await o.grantsOf(o.ana.userId)).toEqual([]);
    } finally {
      await o.app.close();
    }
  });

  it('adds the column to a database made by an earlier version', async () => {
    const o = await start();
    const file = makeTempDb();
    const first = new SqliteControlPlaneRepository(file);
    await first.init();
    (first as unknown as { db: { exec(sql: string): void } }).db.exec(
      'ALTER TABLE topup_requests DROP COLUMN approved_usd',
    );
    await first.close();
    const second = new SqliteControlPlaneRepository(file);
    await second.init();
    expect(await second.listTopUpRequests({})).toEqual([]);
    const cols = (second as unknown as { db: { prepare(s: string): { all(): Array<{ name: string }> } } }).db
      .prepare('PRAGMA table_info(topup_requests)')
      .all();
    expect(cols.map((c) => c.name)).toContain('approved_usd');
    await second.close();
    await o.app.close();
  });
});

describe('Emergency budget', () => {
  it('has the same limit for a unit admin as an approval, checked on the server', async () => {
    const o = await start();
    try {
      await o.repo.upsertOpsSettings({ topupBuAdminThresholdUsd: 100, topupOrgAdminThresholdUsd: 300 });
      const give = (amountUsd: number, email?: string) =>
        o.post(
          '/api/v1/topups/emergency',
          { scopeType: 'user', scopeId: o.ana.userId, amountUsd, reason: 'Incident' },
          email,
        );
      expect(await give(301, o.unitAdmin.email)).toMatchObject({
        status: 403,
        body: { code: 'APPROVAL_LIMIT_EXCEEDED' },
      });
      expect(await o.grantsOf(o.ana.userId)).toEqual([]);
      expect((await give(300, o.unitAdmin.email)).status).toBe(201);
      expect((await give(5_000)).status).toBe(201);
      expect((await give(10, o.manager.email)).status).toBe(201);
      expect(await give(101, o.manager.email)).toMatchObject({
        status: 403,
        body: { code: 'APPROVAL_LIMIT_EXCEEDED' },
      });
    } finally {
      await o.app.close();
    }
  });
});

describe('A past month', () => {
  it('leaves out the long prompts and busy hours of the current month', async () => {
    const o = await start();
    try {
      let n = 0;
      const add = (eventTs: string, inputTokens: number, estimatedUsd: number) =>
        o.repo.insertFinOpsEvent({
          eventId: `e${(n += 1)}`,
          requestId: `r${n}`,
          traceId: `t${n}`,
          eventTs,
          orgId: o.org.orgId,
          buId: o.unit.buId,
          teamId: o.team.teamId,
          userId: o.ana.userId,
          userEmail: o.ana.email,
          clientSurface: 'vscode',
          requestedModel: 'gpt-6.2-sol',
          servedModel: 'gpt-6.2-sol',
          provider: 'openai',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens,
          cachedInputTokens: 0,
          outputTokens: 100,
          thinkingTokens: 0,
          costMicroUsd: Math.round(estimatedUsd * 1e6),
          estimatedUsd,
          cacheSavingsUsd: 0,
          latencyMs: 900,
          httpStatus: 200,
        } as FinOpsEvent);
      await add('2026-11-10T09:00:00.000Z', 5_000, 20);
      const month = 'month=2026-11';
      const read = async () => ({
        home: (await o.get(`/api/v1/home?${month}`)).savings,
        efficiency: await o.get(`/api/v1/analytics/efficiency?${month}`),
        hours: (await o.get(`/api/v1/analytics/usage?${month}`)).hourlySeries,
      });
      const before = await read();
      for (let i = 0; i < 8; i += 1) await add(`2026-12-20T09:0${i}:00.000Z`, 900_000, 40);
      const after = await read();
      expect(after.home).toEqual(before.home);
      expect(after.hours).toEqual(before.hours);
      expect({ ...after.efficiency, generatedAt: null }).toEqual({ ...before.efficiency, generatedAt: null });
      const current = await o.get('/api/v1/home');
      expect(JSON.stringify(current.savings)).toContain('Shorten long prompts');
    } finally {
      await o.app.close();
    }
  });

  it('is sent to BigQuery with its end date', async () => {
    const queries: Array<{ query: string; queryParameters: Array<{ name: string }> }> = [];
    const bigQuery = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.usage.requests', bqSocAuditTable: '', bqBillingExportTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async (_url, init) => {
          queries.push(JSON.parse(String(init?.body)));
          return Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
        },
      },
    );
    const filter = { sinceIso: '2026-11-01T00:00:00.000Z', untilIso: '2026-12-01T00:00:00.000Z' };
    await bigQuery.getEfficiencyAndFrictionSignals(filter);
    await bigQuery.getRunawayBurstOutliers(filter, { minHourlyUsd: 1, minHourlyRequests: 1 });
    await bigQuery.getHourlyDemandSeries(filter, 'UTC');
    await bigQuery.getUsageAnalyticsBuckets(filter, 'UTC');
    expect(queries).toHaveLength(4);
    for (const q of queries) {
      expect(q.query).toContain('event_ts < @untilTs');
      expect(q.queryParameters.map((p) => p.name)).toContain('untilTs');
    }
  });
});

describe('The Model Armor check in System health', () => {
  const read = async (status: number, body = '{}') => {
    vi.stubEnv('MODEL_ARMOR_ENABLED', 'true');
    vi.stubEnv('MODEL_ARMOR_TEMPLATE_ID', 'projects/demo/locations/us-central1/templates/t');
    vi.stubEnv('MODEL_ARMOR_LOCATION', 'us-central1');
    vi.stubEnv('MODEL_ARMOR_HEALTH_ACCESS_TOKEN', 'token');
    const o = await start();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(body, { status }));
    try {
      const summary = await o.get('/api/v1/ops/health-summary?force=true');
      const check = summary.components.find((c: ComponentHealthCheck) => c.id === 'model_armor');
      return { check: check as ComponentHealthCheck, overall: summary.overallStatus as string };
    } finally {
      await o.app.close();
    }
  };

  it('needs access after a 403, which is not a fault of protection', async () => {
    const ok = await read(200);
    expect(ok.check.status).toBe('healthy');
    vi.restoreAllMocks();
    const refused = await read(403);
    expect(refused.check).toMatchObject({
      status: 'needs_access',
      missingRole: { role: 'roles/modelarmor.viewer', name: 'Model Armor Viewer' },
      detail:
        'The console may not read the status of Model Armor. Give its service account the role Model Armor Viewer.',
    });
    expect(refused.overall).toBe(ok.overall);
  });

  it('stays degraded for real faults', async () => {
    for (const [status, body] of [
      [404, '{}'],
      [500, '{}'],
      [403, '{"error":{"details":[{"reason":"SERVICE_DISABLED"}]}}'],
    ] as const) {
      const { check, overall } = await read(status, body);
      expect([status, check.status, overall]).toEqual([status, 'degraded', 'degraded']);
      vi.restoreAllMocks();
    }
  });

  it("goes by the gateway's own checks to say whether protection worked", () => {
    const slo = { successCount: 7, modelArmorChecksCount: 7, modelArmorFailuresCount: 0 };
    expect(didModelArmorWork(slo)).toBe(true);
    expect(didModelArmorWork({ ...slo, modelArmorFailuresCount: 1 })).toBe(false);
    expect(didModelArmorWork({ ...slo, modelArmorChecksCount: 0 })).toBe(false);
    expect(didModelArmorWork({ successCount: 0, modelArmorChecksCount: 0 })).toBeNull();
    expect(didModelArmorWork({ successCount: 7 })).toBeNull();
  });
});

describe('Kinds of tools written in older ways', () => {
  it('are stored records of the same kind, and are found by it', async () => {
    const o = await start();
    try {
      const none = Object.fromEntries(
        [
          'requestId traceId conversationId trajectoryId executionId toolCallId clientVersion',
          'authMethod servedModel mcpServer stepType errorCode durationMs argBytes resultBytes',
          'resultEstTokens declaredToolCount toolSchemaEstTokens attributedUsd',
          'generatorInvocations programmingLanguage terminationReason',
        ]
          .flatMap((names) => names.split(' '))
          .map((name) => [name, null]),
      );
      for (const [i, toolCategory] of ['shell', 'terminal', 'web', 'browser'].entries()) {
        await o.repo.insertToolUsageEvent({
          eventId: `tool-${i}`,
          eventTs: NOW,
          telemetrySource: 'client_otlp',
          eventKind: 'tool_execution',
          orgId: o.org.orgId,
          buId: o.unit.buId,
          teamId: o.team.teamId,
          userId: o.ana.userId,
          userEmail: o.ana.email,
          clientSurface: 'vscode-ext',
          toolName: `tool_${i}`,
          toolCategory,
          status: 'DONE',
          ...none,
        } as unknown as ToolUsageEvent);
      }
      const { categoryMix } = await o.get('/api/v1/analytics/tools');
      const { events } = await o.repo.listToolUsageEvents({ toolCategory: 'terminal' });
      expect(events.map((e) => e.toolCategory)).toEqual(['terminal', 'terminal']);
      expect(
        categoryMix.map((c: { category: string; label: string; invocations: number }) => [
          c.category,
          c.label,
          c.invocations,
        ]),
      ).toEqual(
        expect.arrayContaining([
          ['terminal', 'Terminal', 2],
          ['web_browser', 'Web and browser', 2],
        ]),
      );
    } finally {
      await o.app.close();
    }
  });
});

describe('Who sees which part of the organization', () => {
  const person = { userId: 'me', teamId: 'my-team', buId: 'my-unit' };
  const directory = {
    teamBuId: (id: string) => ({ 'my-team': 'my-unit', sister: 'my-unit', far: 'far-unit' })[id],
    person: (id: string) =>
      ({
        mate: { teamId: 'my-team', buId: 'my-unit' },
        cousin: { teamId: 'sister', buId: 'my-unit' },
        stranger: { teamId: 'far', buId: 'far-unit' },
      })[id],
    defaultScopeId: (type: string) => `first-${type}`,
  };
  const ask = (
    role: User['role'] | null,
    scope: string,
    widerThanTeam: 'deny' | 'narrow' = 'deny',
  ): string => {
    const [scopeType, scopeId] = scope.split(':');
    const r = resolveReportScope(
      {
        scopeType: (scopeType || undefined) as 'org' | undefined,
        scopeId: scopeId || undefined,
      },
      role ? { ...person, role } : undefined,
      directory,
      { widerThanTeam },
    );
    return r.allowed ? `${r.scopeType}:${r.scopeId}${r.narrowed ? ' (narrowed)' : ''}` : r.code;
  };
  const TEAM = 'FORBIDDEN_TEAM_SCOPE';
  const UNIT = 'FORBIDDEN_BU_SCOPE';
  const SELF = 'FORBIDDEN_USER_SCOPE';

  // role, what is asked for, the usage report, Home and top spenders
  it.each([
    ['org_admin', '', 'org:first-org', 'org:first-org'],
    ['org_admin', 'bu', 'bu:first-bu', 'bu:first-bu'],
    ['org_admin', 'team:far', 'team:far', 'team:far'],
    ['finops_viewer', 'user:stranger', 'user:stranger', 'user:stranger'],
    ['security_auditor', 'org', 'org:first-org', 'org:first-org'],
    [null, 'bu:far-unit', 'bu:far-unit', 'bu:far-unit'],
    ['bu_admin', '', 'bu:my-unit', 'bu:my-unit (narrowed)'],
    ['bu_admin', 'org', 'bu:my-unit (narrowed)', 'bu:my-unit (narrowed)'],
    ['bu_admin', 'bu', 'bu:my-unit', 'bu:my-unit'],
    ['bu_admin', 'bu:my-unit', 'bu:my-unit', 'bu:my-unit'],
    ['bu_admin', 'bu:far-unit', UNIT, UNIT],
    ['bu_admin', ':far-unit', UNIT, 'bu:my-unit (narrowed)'],
    ['bu_admin', 'team:sister', 'team:sister', 'team:sister'],
    ['bu_admin', 'team:far', UNIT, UNIT],
    ['bu_admin', 'team:unknown', UNIT, UNIT],
    ['bu_admin', 'user:cousin', 'user:cousin', 'user:cousin'],
    ['bu_admin', 'user:stranger', UNIT, UNIT],
    ['team_manager', '', 'team:my-team', 'team:my-team (narrowed)'],
    ['team_manager', 'org', TEAM, 'team:my-team (narrowed)'],
    ['team_manager', 'bu:my-unit', TEAM, 'team:my-team (narrowed)'],
    ['team_manager', 'team', 'team:my-team', 'team:my-team'],
    ['team_manager', 'team:my-team', 'team:my-team', 'team:my-team'],
    ['team_manager', 'team:sister', TEAM, TEAM],
    ['team_manager', 'user:mate', 'user:mate', 'user:mate'],
    ['team_manager', 'user:cousin', TEAM, TEAM],
    ['team_manager', 'user:unknown', TEAM, TEAM],
    ['developer', '', 'user:me', 'user:me'],
    ['developer', 'user:me', 'user:me', 'user:me'],
    ['developer', 'user:mate', SELF, SELF],
    ['developer', 'org', SELF, SELF],
  ] as const)('%s asks for "%s"', (role, scope, usage, home) => {
    expect([ask(role, scope), ask(role, scope, 'narrow')]).toEqual([usage, home]);
  });
});

describe('Round 2 RBAC, hierarchy redaction, past-month reach, and DST precision', () => {
  it('restricts GET /api/v1/analytics/anomalies?evaluate=true to org_admin only', async () => {
    const o = await start();
    try {
      const auditor = await o.repo.createUser({
        email: 'auditor@corp.example',
        displayName: 'Audrey',
        orgId: o.org.orgId,
        buId: o.unit.buId,
        teamId: o.team.teamId,
        role: 'security_auditor',
        status: 'active',
      });
      const evalBu = await o.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/anomalies?evaluate=true',
        headers: headersFor(o.unitAdmin.email),
      });
      expect(evalBu.statusCode).toBe(403);
      const evalAuditor = await o.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/anomalies?evaluate=true',
        headers: headersFor(auditor.email),
      });
      expect(evalAuditor.statusCode).toBe(403);
      const evalOrg = await o.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/anomalies?evaluate=true',
        headers: headersFor(ADMIN),
      });
      expect(evalOrg.statusCode).toBe(200);
    } finally {
      await o.app.close();
    }
  });

  it('redacts ancestor spend metrics in GET /api/v1/hierarchy for bu_admin and team_manager', async () => {
    const o = await start();
    try {
      const otherBu = await o.repo.createBusinessUnit({ orgId: o.org.orgId, name: 'Other BU', costCenter: 'CC-2' });
      const otherTeam = await o.repo.createTeam({
        orgId: o.org.orgId,
        buId: otherBu.buId,
        name: 'Other Team',
        managerEmail: 'other-lead@corp.example',
      });
      const siblingTeam = await o.repo.createTeam({
        orgId: o.org.orgId,
        buId: o.unit.buId,
        name: 'Sibling Team',
        managerEmail: 'sib-lead@corp.example',
      });
      const otherUser = await o.repo.createUser({
        email: 'other@corp.example',
        displayName: 'Other',
        orgId: o.org.orgId,
        buId: otherBu.buId,
        teamId: otherTeam.teamId,
        role: 'developer',
        status: 'active',
      });
      const siblingUser = await o.repo.createUser({
        email: 'sib@corp.example',
        displayName: 'Sibling',
        orgId: o.org.orgId,
        buId: o.unit.buId,
        teamId: siblingTeam.teamId,
        role: 'developer',
        status: 'active',
      });
      const insertSpend = async (id: string, user: User, usd: number) =>
        o.repo.insertFinOpsEvent({
          eventId: id,
          requestId: id,
          traceId: id,
          eventTs: NOW,
          orgId: o.org.orgId,
          buId: user.buId,
          teamId: user.teamId,
          userId: user.userId,
          userEmail: user.email,
          clientSurface: 'vscode',
          requestedModel: 'gemini-3-flash',
          servedModel: 'gemini-3-flash',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 1000,
          cachedInputTokens: 0,
          outputTokens: 500,
          thinkingTokens: 0,
          costMicroUsd: Math.round(usd * 1e6),
          estimatedUsd: usd,
          cacheSavingsUsd: 0,
          latencyMs: 500,
          httpStatus: 200,
        } as FinOpsEvent);
      await insertSpend('sp-1', o.ana, 25);
      await insertSpend('sp-2', siblingUser, 75);
      await insertSpend('sp-3', otherUser, 400);

      const adminTree = await o.get('/api/v1/hierarchy', ADMIN);
      expect(adminTree.organizations[0].monthlySpendUsd).toBeCloseTo(500, 2);

      const buTree = await o.get('/api/v1/hierarchy', o.unitAdmin.email);
      expect(buTree.organizations[0].monthlySpendUsd).toBe(0);
      expect(buTree.organizations[0].requestCount).toBe(0);
      expect(buTree.organizations[0].businessUnits).toHaveLength(1);
      expect(buTree.organizations[0].businessUnits[0].monthlySpendUsd).toBeCloseTo(100, 2);

      const tmTree = await o.get('/api/v1/hierarchy', o.manager.email);
      expect(tmTree.organizations[0].monthlySpendUsd).toBe(0);
      expect(tmTree.organizations[0].businessUnits[0].monthlySpendUsd).toBe(0);
      expect(tmTree.organizations[0].businessUnits[0].teams).toHaveLength(1);
      expect(tmTree.organizations[0].businessUnits[0].teams[0].monthlySpendUsd).toBeCloseTo(25, 2);
    } finally {
      await o.app.close();
    }
  });

  it('omits live 7d/28d active user counts on past-month usage analytics', async () => {
    const o = await start();
    try {
      const insertAt = (id: string, eventTs: string) =>
        o.repo.insertFinOpsEvent({
          eventId: id,
          requestId: id,
          traceId: id,
          eventTs,
          orgId: o.org.orgId,
          buId: o.unit.buId,
          teamId: o.team.teamId,
          userId: o.ana.userId,
          userEmail: o.ana.email,
          clientSurface: 'vscode',
          requestedModel: 'gemini-3-flash',
          servedModel: 'gemini-3-flash',
          provider: 'google',
          budgetAction: 'ALLOW',
          triggeredScope: null,
          wasDowngraded: false,
          inputTokens: 1000,
          cachedInputTokens: 0,
          outputTokens: 500,
          thinkingTokens: 0,
          costMicroUsd: 5_000_000,
          estimatedUsd: 5,
          cacheSavingsUsd: 0,
          latencyMs: 500,
          httpStatus: 200,
        } as FinOpsEvent);
      await insertAt('nov-1', '2026-11-10T10:00:00.000Z');
      await insertAt('dec-1', '2026-12-20T10:00:00.000Z');

      const past = await o.get('/api/v1/analytics/usage?month=2026-11');
      expect(past.adoption?.activeUsers7dCount).toBeUndefined();
      expect(past.adoption?.activeUsers28dCount).toBeUndefined();

      const current = await o.get('/api/v1/analytics/usage?range=mtd');
      expect(current.adoption?.activeUsers7dCount).toBe(1);
      expect(current.adoption?.activeUsers28dCount).toBe(1);
    } finally {
      await o.app.close();
    }
  });

  it('uses compact BigQuery aggregate queries for /home and omits hourly group-by when disabled', async () => {
    const queries: Array<{ query: string; queryParameters: Array<{ name: string }> }> = [];
    const bigQuery = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.usage.requests', bqSocAuditTable: '', bqBillingExportTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async (_url, init) => {
          queries.push(JSON.parse(String(init?.body)));
          return Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
        },
      },
    );
    await bigQuery.getHomeSummaryAggregates({
      filter: { sinceIso: '2026-10-01T00:00:00.000Z', untilIso: '2026-12-01T00:00:00.000Z' },
      timeZone: 'UTC',
      childScopeType: 'bu',
      rangeStartDate: '2026-11-01',
      rangeEndDate: '2026-11-30',
      previousStartDate: '2026-10-01',
      previousEndDate: '2026-10-31',
      userSinceIso: '2026-11-01T00:00:00.000Z',
      sevenDaysAgoDate: '2026-11-24',
      isPastMonth: true,
    });
    expect(queries).toHaveLength(4);
    for (const q of queries) {
      expect(q.query).toContain('event_ts < @untilTs');
    }
    expect(queries[0].query.split('WHERE')[0]).not.toContain('client_surface');
    expect(queries[0].query.split('WHERE')[0]).not.toContain('user_id');

    queries.length = 0;
    await bigQuery.getDirectVertexPaygBuckets({
      sinceIso: '2026-12-01T00:00:00.000Z',
      timeZone: 'UTC',
      includeHourly: false,
      vertexDirectTable: 'demo.vertex.req_resp',
      users: [],
      primaryOrgId: 'org-1',
      catalogById: new Map(),
    });
    expect(queries).toHaveLength(1);
    expect(queries[0].query).toContain('0 AS hr');
    expect(queries[0].query).not.toContain('EXTRACT(HOUR');
  });

  it('computes exact local midnight across DST spring-forward and fall-back transitions', () => {
    // America/New_York: EST (-05:00) on 2026-03-08 00:00 -> 05:00Z; EDT (-04:00) on 2026-03-09 00:00 -> 04:00Z
    expect(getLocalMidnightIsoInTz('2026-03-08', 'America/New_York')).toBe('2026-03-08T05:00:00.000Z');
    expect(getLocalMidnightIsoInTz('2026-03-09', 'America/New_York')).toBe('2026-03-09T04:00:00.000Z');
    // America/New_York: EDT (-04:00) on 2026-11-01 00:00 -> 04:00Z; EST (-05:00) on 2026-11-02 00:00 -> 05:00Z
    expect(getLocalMidnightIsoInTz('2026-11-01', 'America/New_York')).toBe('2026-11-01T04:00:00.000Z');
    expect(getLocalMidnightIsoInTz('2026-11-02', 'America/New_York')).toBe('2026-11-02T05:00:00.000Z');
  });
});
