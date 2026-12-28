import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FinOpsEvent, User } from '@agy/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { POSTGRES_DEEP_DIVE_DIALECT, type DeepDiveDbAdapter } from '../db/deepDiveQueries.js';
import { readModelEfforts, runDaySpend, runModelEfforts, runScopeMonths, runSessionLengths } from '../db/pathQueries.js';
import { buildApp, type BuiltApp } from '../server.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';

const ADMIN = 'org-admin@example.com';
const as = (email: string) => ({ 'x-goog-authenticated-user-email': `accounts.google.com:${email}` });
let built: BuiltApp | null = null;
let dir = '';

afterEach(async () => {
  vi.useRealTimers();
  await built?.app.close();
  built = null;
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
const event = (person: User, over: Partial<FinOpsEvent>): FinOpsEvent => {
  seq += 1;
  const estimatedUsd = over.estimatedUsd ?? 1;
  return {
    eventId: `e-${seq}`,
    requestId: `r-${seq}`,
    traceId: `t-${seq}`,
    eventTs: '2026-12-20T10:00:00.000Z',
    orgId: person.orgId,
    buId: person.buId,
    teamId: person.teamId,
    userId: person.userId,
    userEmail: person.email,
    clientSurface: 'antigravity',
    requestedModel: 'gemini-4-neon',
    servedModel: 'gemini-4-neon',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 900,
    cachedInputTokens: 0,
    outputTokens: 100,
    thinkingTokens: 0,
    costMicroUsd: Math.round(estimatedUsd * 1e6),
    estimatedUsd,
    cacheSavingsUsd: 0,
    latencyMs: 1000,
    httpStatus: 200,
    authMethod: 'virtual_key',
    errorCode: null,
    conversationId: null,
    ...over,
  } as FinOpsEvent;
};

async function setup() {
  vi.useFakeTimers({ now: new Date('2026-12-22T12:00:00.000Z'), toFake: ['Date'] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-paths-'));
  built = await buildApp({
    nodeEnv: 'test',
    logLevel: 'silent',
    databaseUrl: '',
    redisUrl: '',
    litellmInternalUrl: '',
    sqlitePath: path.join(dir, 'db.sqlite'),
    authMode: 'gcp_identity',
    trustIapHeaders: true,
    seedMode: 'bootstrap',
    bootstrapAdminEmail: ADMIN,
    brokerRelaySecret: 'test-relay-secret',
  });
  const { repo } = built.services;
  await repo.upsertOpsSettings({ defaultResetTimezone: 'UTC', billingCycleStartDay: 1 });
  const [org] = await repo.listOrganizations();
  const team = async (unit: string, name: string) => {
    const bu = await repo.createBusinessUnit({ orgId: org.orgId, name: unit });
    const t = await repo.createTeam({ orgId: org.orgId, buId: bu.buId, name, managerEmail: 'lead@example.com' });
    const person = (email: string, role: User['role']) =>
      repo.createUser({ email, displayName: email, orgId: org.orgId, buId: bu.buId, teamId: t.teamId, role, status: 'active' });
    return { bu, t, person };
  };
  const a = await team('Engineering', 'Platform');
  const b = await team('Research', 'Vision');
  const ann = await a.person('ann@example.com', 'developer');
  const amy = await a.person('amy@example.com', 'bu_admin');
  const bob = await b.person('bob@example.com', 'developer');
  const add = (person: User, over: Partial<FinOpsEvent>) => repo.insertFinOpsEvent(event(person, over));
  const get = async (url: string, email = ADMIN) => {
    const res = await built!.app.inject({ method: 'GET', url: `/api/v1/analytics/${url}`, headers: as(email) });
    return { status: res.statusCode, body: res.json() };
  };
  return { org, a, b, ann, amy, bob, add, get };
}

describe('grouped reads for line charts', () => {
  it('groups answered requests by model and effort', async () => {
    const { ann, bob, add, get } = await setup();
    for (const [ms, usd] of [[1000, 1], [3000, 2], [9000, 6]]) await add(ann, { effort: 'low', latencyMs: ms, estimatedUsd: usd });
    await add(ann, { effort: 'high', servedModel: 'gemini-4-neon-high', latencyMs: 20_000, estimatedUsd: 8 });
    await add(ann, { effort: 'high', latencyMs: 5, httpStatus: 429, budgetAction: 'BLOCK', estimatedUsd: 0 });
    await add(ann, { effort: 'low', clientSurface: 'ops-eval-runner', estimatedUsd: 500 });
    await add(bob, { latencyMs: 700 });

    const all = await get('deep-dive/model-efforts?range=30d');
    expect(all.status).toBe(200);
    const row = (effort: string | null) => all.body.rows.find((r: { effort: string | null }) => r.effort === effort);
    expect(row('low')).toMatchObject({ modelId: 'gemini-4-neon', requestCount: 3, avgCostUsd: 3, avgTokens: 1000, typicalMs: 3000 });
    expect(row('high')).toMatchObject({ modelId: 'gemini-4-neon', requestCount: 1, typicalMs: 20_000 });
    expect(row(null)).toMatchObject({ requestCount: 1, typicalMs: 700 });

    // A unit admin only sees their own unit, and a developer sees nothing.
    const unit = await get('deep-dive/model-efforts?range=30d', 'amy@example.com');
    expect(unit.body.rows.map((r: { effort: string | null }) => r.effort).sort()).toEqual(['high', 'low']);
    expect((await get('deep-dive/model-efforts', 'ann@example.com')).status).toBe(403);
  });

  it('averages every session by its length and its main model', async () => {
    const { ann, add, get } = await setup();
    for (let s = 0; s < 120; s += 1) await add(ann, { conversationId: `one-${s}`, estimatedUsd: 0.5 });
    for (let turn = 0; turn < 3; turn += 1) {
      await add(ann, { conversationId: 'long', estimatedUsd: 2, servedModel: turn === 0 ? 'claude-x' : 'gemini-4-neon' });
    }
    await add(ann, { estimatedUsd: 99 });
    const { body } = await get('deep-dive/session-lengths?range=30d');
    expect(body.buckets).toHaveLength(6);
    expect(body.rows).toEqual([
      expect.objectContaining({ modelId: 'gemini-4-neon', bucket: 0, sessions: 120, totalTurns: 120, totalUsd: 60 }),
      expect.objectContaining({ modelId: 'gemini-4-neon', bucket: 1, sessions: 1, totalTurns: 3, totalUsd: 6 }),
    ]);
  });

  it('counts people and spend per team and month, inside the scope', async () => {
    const { a, ann, amy, bob, add, get } = await setup();
    await add(ann, { eventTs: '2026-10-31T23:59:00.000Z', estimatedUsd: 5 });
    await add(ann, { eventTs: '2026-11-01T00:00:00.000Z', estimatedUsd: 7 });
    await add(amy, { eventTs: '2026-11-10T00:00:00.000Z', estimatedUsd: 3 });
    await add(ann, { eventTs: '2026-11-11T00:00:00.000Z', estimatedUsd: 2 });
    await add(bob, { estimatedUsd: 1 });
    const { body } = await get('deep-dive/team-months');
    expect(body.months).toEqual(['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
    expect(body).toMatchObject({ level: 'team', total: 2 });
    expect(body.items[0]).toEqual({
      scopeId: a.t.teamId,
      scopeName: 'Platform',
      months: [
        { month: '2026-10', activeUsers: 1, totalUsd: 5 },
        { month: '2026-11', activeUsers: 2, totalUsd: 12 },
      ],
    });
    expect((await get('deep-dive/team-months?level=bu')).body.items.map((i: { scopeName: string }) => i.scopeName)).toEqual(['Engineering', 'Research']);
    expect((await get('deep-dive/team-months?level=bu', 'amy@example.com')).body).toMatchObject({ level: 'team', total: 1 });
  });

  it('adds up the current month and only earlier months with spend', async () => {
    const { ann, add, get } = await setup();
    await add(ann, { eventTs: '2026-11-30T12:00:00.000Z', estimatedUsd: 4 });
    await add(ann, { eventTs: '2026-12-01T12:00:00.000Z', estimatedUsd: 1 });
    await add(ann, { eventTs: '2026-12-22T09:00:00.000Z', estimatedUsd: 2 });
    const { body } = await get('deep-dive/month-pace');
    expect(body.currentMonth).toBe('2026-12');
    expect(body.months.map((m: { month: string; runningUsd: number[] }) => [m.month, m.runningUsd.length, m.runningUsd[0], m.runningUsd.at(-1)])).toEqual([
      ['2026-11', 30, 0, 4],
      ['2026-12', 22, 1, 3],
    ]);
  });

  it('sends model shares of the period before with the efficiency report', async () => {
    const { ann, add, get } = await setup();
    await add(ann, { eventTs: '2026-11-05T12:00:00.000Z' });
    await add(ann, { eventTs: '2026-12-05T12:00:00.000Z' });
    const { status, body } = await get('efficiency?range=mtd');
    expect(status).toBe(200);
    expect(body.previousPeriod).toEqual({ from: '2026-11-01', to: '2026-11-22' });
    expect(body.previousModelShares).toEqual([expect.objectContaining({ modelId: 'gemini-4-neon', requestCount: 1, requestSharePct: 100 })]);
  });
});

describe('PostgreSQL text', () => {
  it('has a typed value for every placeholder', async () => {
    const seen: Array<{ sql: string; params: ReadonlyArray<string | number> }> = [];
    const adapter = {
      dialect: POSTGRES_DEEP_DIVE_DIALECT,
      query: async (sql: string, params: ReadonlyArray<string | number>) => {
        seen.push({ sql, params });
        return [];
      },
    } as unknown as DeepDiveDbAdapter;
    const filter = { sinceIso: '2026-11-01T00:00:00.000Z', untilIso: '2026-12-01T00:00:00.000Z', buId: 'bu-1' };
    const months = [{ month: '2026-11', startIso: filter.sinceIso }, { month: '2026-12', startIso: filter.untilIso }];
    await runModelEfforts(adapter, filter);
    await runSessionLengths(adapter, filter);
    await runScopeMonths(adapter, filter, 'team', months);
    await runDaySpend(adapter, filter, 'Asia/Bangkok');
    expect(seen).toHaveLength(4);
    for (const { sql, params } of seen) {
      expect(new Set(sql.match(/\$\d+/g))).toEqual(new Set(params.map((_, i) => `$${i + 1}`)));
      expect(sql).not.toContain('{{');
      expect(sql).not.toContain('?');
    }
    expect(seen[2].sql).toMatch(/event_ts >= \$1::timestamptz THEN '2026-12'/);
  });

  it('puts two spellings of a model together', () => {
    const row = (model_key: string, req_cnt: number, avg_usd: number, typical_ms: number) => ({ model_key, effort_key: 'low', req_cnt, avg_usd, avg_tokens: 1, typical_ms });
    expect(readModelEfforts([row('gemini/abc', 1, 4, 9), row('abc', 3, 0, 5)])).toEqual([
      { modelId: 'abc', effort: 'low', requestCount: 4, avgCostUsd: 1, avgTokens: 1, typicalMs: 5 },
    ]);
  });
});

describe('BigQuery', () => {
  function service(hasEffort: boolean) {
    const queries: string[] = [];
    const bq = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.finops.events', bqSocAuditTable: '', bqBillingExportTable: '', bqToolUsageTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async (_url, init) => {
          const { query } = JSON.parse(String(init?.body)) as { query: string };
          queries.push(query);
          if (!hasEffort && !query.includes('CAST(NULL AS STRING) AS effort')) {
            return Response.json({ error: { message: 'Unrecognized name: effort at [3:9]' } }, { status: 400 });
          }
          const row = { model_key: 'm', effort_key: hasEffort ? 'low' : null, req_cnt: '7', avg_usd: '0.5', avg_tokens: '10', typical_ms: '900' };
          const names = Object.keys(row) as Array<keyof typeof row>;
          return Response.json({
            jobComplete: true,
            schema: { fields: names.map((name) => ({ name, type: 'STRING' })) },
            rows: [{ f: names.map((n) => ({ v: row[n] })) }],
          });
        },
      },
    );
    return { bq, queries };
  }
  const filter = { sinceIso: '2026-12-01T00:00:00.000Z', teamId: 'team-1' };

  it('reads one group per model when the effort column is missing, and keeps the answer', async () => {
    const { bq, queries } = service(false);
    const rows = await bq.getModelEfforts(filter);
    expect(rows).toEqual([{ modelId: 'm', effort: null, requestCount: 7, avgCostUsd: 0.5, avgTokens: 10, typicalMs: 900 }]);
    expect(queries).toHaveLength(2);
    await bq.getModelEfforts(filter);
    expect(queries).toHaveLength(2);
    expect((await service(true).bq.getModelEfforts(filter))[0].effort).toBe('low');
  });

  it('keeps the scope and leaves out evaluation traffic in every query', async () => {
    const { bq, queries } = service(true);
    await bq.getModelEfforts(filter);
    await bq.getSessionLengths(filter);
    await bq.getScopeMonths(filter, 'team', [{ month: '2026-12', startIso: filter.sinceIso }]);
    await bq.getDaySpend(filter, 'UTC');
    expect(queries).toHaveLength(4);
    for (const q of queries) {
      expect(q).toContain('`demo.finops.events`');
      expect(q).toContain('team_id = @teamId');
      expect(q).toContain("'ops-eval-runner'");
    }
    expect(queries[2]).toContain("TIMESTAMP '2026-12-01T00:00:00.000Z'");
  });
});
