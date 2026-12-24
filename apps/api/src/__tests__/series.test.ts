import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  SERIES_KINDS,
  type FinOpsEvent,
  type SeriesResponse,
  type SocAuditEvent,
  type UpdateOpsSettingsInput,
  type User,
} from '@agy/shared';
import { PgControlPlaneRepository } from '../db/pgRepository.js';
import { SqliteControlPlaneRepository, type ControlPlaneRepository } from '../db/repository.js';
import { buildSpendBins } from '../routes/series.js';
import { buildApp } from '../server.js';
import { BigQueryTelemetryService } from '../services/bigqueryTelemetry.js';

const ADMIN = 'org-admin@corp.example';
const headersFor = (email: string) => ({
  'x-goog-authenticated-user-email': `accounts.google.com:${email}`,
});
/** Tuesday 22 December 2026, late morning. */
const NOW = '2026-12-22T10:00:00.000Z';
const URL_BASE = '/api/v1/analytics/series?include=';

const tempDirs: string[] = [];
function makeTempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-series-'));
  tempDirs.push(dir);
  return path.join(dir, 'control-plane.db');
}
const sum = (values: Iterable<number>): number => {
  let total = 0;
  for (const v of values) total += v;
  return total;
};

let eventNumber = 0;
function usageEvent(details: Partial<FinOpsEvent>): FinOpsEvent {
  eventNumber += 1;
  const estimatedUsd = details.estimatedUsd ?? 0;
  return {
    eventId: `event-${eventNumber}`,
    requestId: `request-${eventNumber}`,
    traceId: `trace-${eventNumber}`,
    eventTs: NOW,
    orgId: 'org',
    buId: 'unit',
    teamId: 'team',
    userId: 'person',
    userEmail: 'person@corp.example',
    clientSurface: 'antigravity',
    requestedModel: 'gemini-4-hydrogen',
    servedModel: 'gemini-4-hydrogen',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 1_000,
    cachedInputTokens: 0,
    outputTokens: 500,
    thinkingTokens: 100,
    costMicroUsd: Math.round(estimatedUsd * 1_000_000),
    cacheSavingsUsd: 0,
    latencyMs: 900,
    httpStatus: 200,
    ...details,
    estimatedUsd,
  };
}

function finding(details: Partial<SocAuditEvent>): SocAuditEvent {
  eventNumber += 1;
  return {
    auditId: `audit-${eventNumber}`,
    requestId: `request-${eventNumber}`,
    traceId: `trace-${eventNumber}`,
    eventTs: NOW,
    userEmail: 'person@corp.example',
    buId: 'unit',
    teamId: 'team',
    servedModel: 'gemini-4-hydrogen',
    modelArmorVerdict: 'MASKED',
    detectedFindings: ['US_SSN'],
    redactedPromptJson: '"a very private prompt"',
    redactedResponseText: 'a very private answer',
    clientIpHash: null,
    ...details,
  } as SocAuditEvent;
}

async function startOrganization(options: { settings?: UpdateOpsSettingsInput; now?: string } = {}) {
  vi.useFakeTimers({ now: new Date(options.now ?? NOW), toFake: ['Date'] });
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
  if (options.settings) await repo.upsertOpsSettings(options.settings);
  const [org] = await repo.listOrganizations();
  const addTeam = async (unitName: string, name: string, cap: number) => {
    const known = (await repo.listBusinessUnits()).find((u) => u.name === unitName);
    const unit =
      known ??
      (await repo.createBusinessUnit({ orgId: org.orgId, name: unitName, costCenter: 'CC-1' }));
    if (!known) await repo.upsertBudgetPolicy('bu', unit.buId, { monthlyUsdLimit: 50_000 });
    const team = await repo.createTeam({
      orgId: org.orgId,
      buId: unit.buId,
      name,
      managerEmail: 'lead@corp.example',
    });
    await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit: cap });
    return team;
  };
  const addPerson = (
    team: { buId: string; teamId: string },
    name: string,
    role: User['role'] = 'developer',
  ) =>
    repo.createUser({
      email: `${name.toLowerCase()}@corp.example`,
      displayName: name,
      orgId: org.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role,
      status: 'active',
    });
  const placeOf = (p: User) => ({
    orgId: p.orgId,
    buId: p.buId,
    teamId: p.teamId,
    userId: p.userId,
    userEmail: p.email,
  });
  const spend = (p: User, eventTs: string, estimatedUsd: number, more: Partial<FinOpsEvent> = {}) =>
    repo.insertFinOpsEvent(usageEvent({ ...placeOf(p), eventTs, estimatedUsd, ...more }));
  const call = async (url: string, email = ADMIN) => {
    const res = await app.inject({ method: 'GET', url, headers: headersFor(email) });
    return { status: res.statusCode, body: res.json(), text: res.body };
  };
  const series = async (include: string, email = ADMIN): Promise<SeriesResponse> => {
    const res = await call(URL_BASE + include, email);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    expect(res.body.unavailable).toEqual([]);
    return res.body;
  };
  return { app, services, repo, org, addTeam, addPerson, placeOf, spend, call, series };
}

/** Two units with three teams, one person for each role, and spend on both sides of midnight. */
async function startCompany(options: Parameters<typeof startOrganization>[0] = {}) {
  const o = await startOrganization(options);
  const platform = await o.addTeam('Engineering', 'Platform', 100);
  const mobile = await o.addTeam('Engineering', 'Mobile', 10_000);
  const vision = await o.addTeam('Research', 'Vision', 10_000);
  const people = {
    ana: await o.addPerson(platform, 'Ana'),
    ben: await o.addPerson(mobile, 'Ben'),
    cleo: await o.addPerson(vision, 'Cleo'),
    unitAdmin: await o.addPerson(platform, 'Uma', 'bu_admin'),
    manager: await o.addPerson(platform, 'Tom', 'team_manager'),
    finance: await o.addPerson(vision, 'Fay', 'finops_viewer'),
    auditor: await o.addPerson(vision, 'Sam', 'security_auditor'),
  };
  const { ana, ben, cleo } = people;
  await o.spend(ana, '2026-11-14T23:30:00.000Z', 1.5);
  await o.spend(ana, '2026-11-15T01:00:00.000Z', 2.25);
  await o.spend(ana, '2026-11-30T19:30:00.000Z', 3.125);
  await o.spend(cleo, '2026-12-01T03:00:00.000Z', 4.75, { servedModel: 'claude-sonnet-5-5' });
  for (let day = 10; day <= 21; day += 1) {
    await o.spend(ana, `2026-12-${day}T09:00:00.000Z`, 5.000001);
    await o.spend(ben, `2026-12-${day}T23:30:00.000Z`, 1.1);
  }
  await o.spend(ana, '2026-12-22T03:00:00.000Z', 6.4);
  // A refused call costs nothing, although it has tokens. A check of a new model is not usage.
  await o.spend(ana, NOW, 0, { budgetAction: 'BLOCK', httpStatus: 429, inputTokens: 900_000 });
  await o.spend(ana, NOW, 0.5, { servedModel: '__agy_probe_ab', requestedModel: '__agy_probe_ab' });
  await o.spend(ana, NOW, 0.5, { clientSurface: 'ops-model-preflight' });
  return { ...o, platform, mobile, vision, ...people };
}

const totalsOf = (s: SeriesResponse) => {
  const rows = (type: 'bu' | 'team') => s.spendByChild!.filter((r) => r.scopeType === type);
  return {
    units: sum(rows('bu').map((r) => r.totalUsd)),
    'days of units': sum(rows('bu').flatMap((r) => r.values)),
    teams: sum(rows('team').map((r) => r.totalUsd)),
    'days of teams': sum(rows('team').flatMap((r) => r.values)),
    vendors: sum(s.vendorsByChild!.map((r) => r.totalUsd)),
    models: sum(s.spendByModel!.map((r) => r.totalUsd)),
    'days of models': sum(s.spendByModel!.flatMap((r) => r.values)),
    apps: sum(s.spendByApp!.map((r) => r.totalUsd)),
    people: s.peopleSpread!.totalUsd,
    'prompt lengths': sum(s.promptLengths!.buckets.map((b) => b.costUsd)),
  };
};
const MONEY = 'spend_by_child,vendors_by_child,spend_by_model,spend_by_app,people_spread,prompt_lengths';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('Chart totals', () => {
  it.each([
    ['UTC', 1],
    ['Asia/Bangkok', 1],
    ['America/New_York', 15],
    ['Asia/Kolkata', 15],
  ])('equal the usage report with days in %s and a month from day %i', async (timeZone, startDay) => {
    const o = await startCompany({
      settings: { defaultResetTimezone: timeZone, billingCycleStartDay: startDay },
    });
    try {
      for (const period of ['range=mtd', 'range=last_month', 'month=2026-11', 'range=30d']) {
        const usage = (await o.call(`/api/v1/analytics/usage?${period}`)).body;
        const s = await o.series(`${MONEY},outcomes_by_day,week_hours&${period}`);
        expect(s.days).toEqual(usage.dailySeries.map((d: { date: string }) => d.date));
        expect(s.timezone).toBe(timeZone);
        for (const [name, usd] of Object.entries(totalsOf(s))) {
          expect(usd, `${name}, ${period}`).toBeCloseTo(usage.summary.totalUsd, 5);
        }
        const days = s.days.map((_, i) =>
          sum(s.spendByChild!.filter((r) => r.scopeType === 'bu').map((r) => r.values[i])),
        );
        usage.dailySeries.forEach((d: { totalUsd: number }, i: number) =>
          expect(days[i], `${s.days[i]}, ${period}`).toBeCloseTo(d.totalUsd, 5),
        );
        const { answered, cheaper, stopped, protected: safe, failed, other } = s.outcomesByDay!;
        expect(sum([answered, cheaper, stopped, safe, failed, other].flat())).toBe(
          usage.summary.requestCount,
        );
        expect(sum(s.weekHours!.grid.flat())).toBe(usage.summary.requestCount);
      }
    } finally {
      await o.app.close();
    }
  });

  it('give each app one row, however clients spell its name', async () => {
    const o = await startCompany();
    try {
      await o.spend(o.ana, NOW, 2, { clientSurface: 'vscode' });
      await o.spend(o.ana, NOW, 3, { clientSurface: 'vscode-ext' });
      await o.spend(o.ana, '2026-12-20T09:00:00.000Z', 1, { clientSurface: 'jetbrains' });
      const { body: usage } = await o.call('/api/v1/analytics/usage?range=mtd&clientSurface=vscode');
      expect(usage.summary).toMatchObject({ totalUsd: 5, requestCount: 2 });
      const { spendByApp, days } = await o.series('spend_by_app');
      const own = spendByApp!.filter((r) => r.id !== 'antigravity');
      expect(own.map((r) => [r.id, r.totalUsd])).toEqual([
        ['vscode', 5],
        ['jetbrains', 1],
      ]);
      expect(own[1].values[days.indexOf('2026-12-20')]).toBe(1);
    } finally {
      await o.app.close();
    }
  });

  it('follow a billing month that starts on the 15th', async () => {
    const o = await startCompany({ settings: { billingCycleStartDay: 15 } });
    try {
      const s = await o.series('spend_by_child');
      expect(s.days[0]).toBe('2026-12-15');
      expect(s.days.at(-1)).toBe('2026-12-22');
      expect(s.billingMonth).toBe('2026-12');
      const before = await o.series('spend_by_child&range=last_month');
      expect(before.days[0]).toBe('2026-11-15');
      expect(before.days.at(-1)).toBe('2026-12-14');
      expect(before.billingMonth).toBe('2026-11');
    } finally {
      await o.app.close();
    }
  });

  it('give each person the same total as the usage report, in the order asked for', async () => {
    const o = await startCompany();
    try {
      const s = await o.series(
        `spend_by_person&userIds=${o.ben.userId},${o.ana.userId},${o.finance.userId}`,
      );
      expect(s.spendByPerson!.map((r) => r.userId)).toEqual([
        o.ben.userId,
        o.ana.userId,
        o.finance.userId,
      ]);
      for (const row of s.spendByPerson!) {
        const usage = await o.call(
          `/api/v1/analytics/usage?scopeType=user&scopeId=${row.userId}`,
        );
        expect(row.totalUsd).toBeCloseTo(usage.body.summary.totalUsd, 6);
        expect(sum(row.values)).toBeCloseTo(row.totalUsd, 5);
      }
    } finally {
      await o.app.close();
    }
  });
});

describe('Spend of units and teams', () => {
  it('has the same forecast as the usage report, and no forecast for a finished month', async () => {
    const o = await startCompany();
    try {
      const s = await o.series('spend_by_child');
      const rowOf = (id: string) => s.spendByChild!.find((r) => r.scopeId === id)!;
      const platform = rowOf(o.platform.teamId);
      const { forecast } = (
        await o.call(`/api/v1/analytics/usage?scopeType=team&scopeId=${o.platform.teamId}`)
      ).body;
      expect(platform).toMatchObject({
        parentId: o.platform.buId,
        capUsd: 100,
        projectedEndUsd: forecast.projectedEomUsd,
        cheaperFrom: forecast.projectedDowngradeDate,
        stopsOn: forecast.projectedHardStopDate,
      });
      expect(platform.stopsOn).toMatch(/^2026-12-/);
      expect(rowOf(o.mobile.teamId).stopsOn).toBeNull();
      // One day of spend is too little to say anything.
      expect(rowOf(o.vision.teamId).projectedEndUsd).toBeNull();

      for (const row of (await o.series('spend_by_child&month=2026-11')).spendByChild!) {
        expect(row).toMatchObject({ projectedEndUsd: null, cheaperFrom: null, stopsOn: null });
      }
    } finally {
      await o.app.close();
    }
  });

  it('gives no date for a cap that only watches, and keeps spend of a removed team', async () => {
    const o = await startCompany();
    try {
      await o.repo.upsertBudgetPolicy('team', o.platform.teamId, {
        monthlyUsdLimit: 100,
        enforcementMode: 'shadow',
      });
      await o.spend(o.ana, NOW, 7, { buId: 'gone-unit', teamId: 'gone-team' });
      const s = await o.series('spend_by_child,vendors_by_child');
      const rowOf = (id: string) => s.spendByChild!.find((r) => r.scopeId === id)!;
      expect(rowOf(o.platform.teamId)).toMatchObject({ cheaperFrom: null, stopsOn: null });
      expect(rowOf('gone-team')).toMatchObject({
        scopeName: 'Removed team',
        parentId: 'gone-unit',
        totalUsd: 7,
      });
      expect(rowOf('gone-unit').scopeName).toBe('Removed unit');
      expect(s.vendorsByChild!.find((r) => r.scopeId === 'gone-unit')!.scopeName).toBe('Removed unit');
    } finally {
      await o.app.close();
    }
  });
});

describe('Who may read what', () => {
  const statusOf = async (
    o: Awaited<ReturnType<typeof startCompany>>,
    include: string,
    email: string,
  ) => {
    const { status, body } = await o.call(URL_BASE + include, email);
    return status === 200 ? `${body.scope.scopeType}:${body.scope.scopeId}` : body.code;
  };

  it('follows the usage report for every role', async () => {
    const o = await startCompany();
    try {
      const own = { unit: `bu:${o.platform.buId}`, team: `team:${o.platform.teamId}` };
      const org = `org:${o.org.orgId}`;
      const other = `&scopeType=bu&scopeId=${o.vision.buId}`;
      const otherTeam = `&scopeType=team&scopeId=${o.vision.teamId}`;
      const { ana, unitAdmin, manager, finance, auditor } = o;
      expect(await statusOf(o, 'spend_by_child', ana.email)).toBe('FORBIDDEN_ROLE');
      expect(await statusOf(o, 'spend_by_child', ADMIN)).toBe(org);
      expect(await statusOf(o, 'spend_by_child', finance.email)).toBe(org);
      expect(await statusOf(o, 'spend_by_child', auditor.email)).toBe(org);
      expect(await statusOf(o, `spend_by_child${other}`, finance.email)).toBe(`bu:${o.vision.buId}`);

      expect(await statusOf(o, 'spend_by_child', unitAdmin.email)).toBe(own.unit);
      expect(await statusOf(o, 'spend_by_child&scopeType=org', unitAdmin.email)).toBe(own.unit);
      expect(await statusOf(o, `spend_by_child${other}`, unitAdmin.email)).toBe('FORBIDDEN_BU_SCOPE');
      expect(await statusOf(o, `spend_by_child${otherTeam}`, unitAdmin.email)).toBe('FORBIDDEN_BU_SCOPE');
      expect(await statusOf(o, `findings_by_day${other}`, unitAdmin.email)).toBe('FORBIDDEN_BU_SCOPE');

      expect(await statusOf(o, 'spend_by_child', manager.email)).toBe(own.team);
      expect(await statusOf(o, 'spend_by_child&scopeType=org', manager.email)).toBe('FORBIDDEN_TEAM_SCOPE');
      expect(await statusOf(o, `spend_by_child${otherTeam}`, manager.email)).toBe('FORBIDDEN_TEAM_SCOPE');

      const ask = (p: User) => `spend_by_person&userIds=${p.userId}`;
      expect(await statusOf(o, ask(o.cleo), unitAdmin.email)).toBe('FORBIDDEN_BU_SCOPE');
      expect(await statusOf(o, ask(o.ben), unitAdmin.email)).toBe(own.unit);
      expect(await statusOf(o, ask(o.ben), manager.email)).toBe('FORBIDDEN_TEAM_SCOPE');
      expect(await statusOf(o, 'spend_by_person&userIds=nobody', manager.email)).toBe('FORBIDDEN_TEAM_SCOPE');
      expect(await statusOf(o, ask(o.ana), manager.email)).toBe(own.team);
    } finally {
      await o.app.close();
    }
  });

  it('gives the audit lists the same records as the charts, with names', async () => {
    const o = await startCompany();
    try {
      const { repo, ana, cleo, unitAdmin } = o;
      const place = (p: User) => ({ userEmail: p.email, buId: p.buId, teamId: p.teamId });
      await repo.insertSocAuditEvent(finding({ ...place(ana), auditId: 'f-open', requestId: 'f-1' }));
      await repo.insertSocAuditEvent(finding({ ...place(cleo), auditId: 'f-done', requestId: 'f-2' }));
      await repo.upsertSocTriage('f-done', { triageStatus: 'resolved', updatedBy: ADMIN });
      const ids = async (status: string) =>
        (await o.call(`/api/v1/logs/soc?triageStatus=${status}`)).body.events.map((e: { auditId: string }) => e.auditId);
      expect(await ids('open')).toEqual(['f-open']);
      expect(await ids('resolved')).toEqual(['f-done']);
      expect(await ids('investigating')).toEqual([]);
      const [open] = (await o.call('/api/v1/logs/soc?triageStatus=open')).body.events;
      expect(open.userName).toBe(ana.displayName);

      // Only the target tells that this change belongs to the unit.
      const change = (action: string, targetType: string, targetId: string) =>
        repo.insertAdminAuditEvent({ actorEmail: unitAdmin.email.toUpperCase(), actorRole: 'bu_admin', action, targetType, targetId, summary: action });
      await change('budget.update', 'team', ana.teamId);
      await change('soc.view', 'user', ana.userId);
      await change('model.create', 'model', 'some-model');

      for (const unit of ['', `&scopeType=bu&scopeId=${ana.buId}`]) {
        const { activityByDay } = await o.series(`activity_by_day&range=7d${unit}`);
        const { changes, changeKinds, changePeople } = activityByDay!;
        const listed = async (kind = '') =>
          (await o.call(`/api/v1/logs/admin?limit=200${unit ? `&buId=${ana.buId}` : ''}${kind && `&kind=${kind}`}`)).body;
        expect(sum(changes!)).toBe((await listed()).total);
        expect(sum(changeKinds!.flatMap((k) => k.values))).toBe(sum(changes!));
        for (const k of changeKinds!) expect(sum(k.values)).toBe((await listed(k.kind)).total);
        expect(changePeople!.top.find((p) => p.email === unitAdmin.email.toLowerCase())).toMatchObject({
          displayName: unitAdmin.displayName,
          count: unit ? 2 : 3,
        });
      }
      const [latest] = (await o.call('/api/v1/logs/admin?kind=models')).body.events;
      expect(latest).toMatchObject({ action: 'model.create', actorName: unitAdmin.displayName });
      expect((await o.call('/api/v1/logs/admin?kind=nonsense')).status).toBe(400);
    } finally {
      await o.app.close();
    }
  });

  it('shows findings, records and access only to the roles and units they belong to', async () => {
    const o = await startCompany();
    try {
      const { repo, ana, cleo } = o;
      const place = (p: User) => ({ userEmail: p.email, buId: p.buId, teamId: p.teamId });
      await repo.insertSocAuditEvent(finding({ ...place(ana), detectedFindings: ['CREDIT_CARD', 'US_SSN'] }));
      await repo.insertSocAuditEvent(finding({ ...place(ana), modelArmorVerdict: 'PASS', detectedFindings: [] }));
      await repo.insertSocAuditEvent(
        finding({ ...place(cleo), modelArmorVerdict: 'BLOCKED', detectedFindings: ['PI_AND_JAILBREAK'] }),
      );
      await repo.createTopUpRequest({
        requesterUserId: cleo.userId,
        scopeType: 'user',
        scopeId: cleo.userId,
        requestedUsd: 10,
        durationDays: 7,
        justification: 'a very private reason',
        createdAt: NOW,
      });

      const all = await o.call(`${URL_BASE}findings_by_day,activity_by_day`);
      expect(all.body.findingsByDay).toMatchObject({ hiddenCount: 1, blockedCount: 1 });
      expect(all.body.findingsByDay.types).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'PROMPT_INJECTION', blocked: true }),
          expect.objectContaining({ code: 'CREDIT_CARD', blocked: false }),
        ]),
      );
      expect(all.body.activityByDay.security.at(-1)).toBe(2);
      expect(all.body.activityByDay.requests.at(-1)).toBe(1);
      expect(all.text).not.toContain('very private');

      const unit = await o.series('findings_by_day,activity_by_day', o.unitAdmin.email);
      expect(unit.findingsByDay).toMatchObject({ hiddenCount: 1, blockedCount: 0 });
      expect(sum(unit.activityByDay!.requests!)).toBe(0);

      expect((await o.call(`${URL_BASE}findings_by_day`, o.finance.email)).status).toBe(403);
      expect((await o.call(`${URL_BASE}findings_by_day`, o.manager.email)).status).toBe(403);
      expect((await o.series('activity_by_day', o.finance.email)).activityByDay).toMatchObject({
        security: null,
        changes: null,
        requests: expect.any(Array),
      });
      expect((await o.series('activity_by_day', o.auditor.email)).activityByDay).toMatchObject({
        security: expect.any(Array),
        changes: expect.any(Array),
        requests: null,
      });

      const access = (await o.series('access_summary', o.unitAdmin.email)).accessSummary!;
      const countOf = (role: string) => access.roles.find((r) => r.role === role)!.count;
      expect([countOf('bu_admin'), countOf('team_manager'), countOf('developer')]).toEqual([1, 1, 2]);
      expect(countOf('finops_viewer')).toBe(0);
      expect(access.roles.find((r) => r.role === 'developer')!.people).toEqual([]);
      expect((await o.series('access_summary', o.auditor.email)).accessSummary).toMatchObject({
        devicesAndKeysVisible: false,
        keysByWeek: [],
      });
    } finally {
      await o.app.close();
    }
  });

  it('gives groups of dots that find the same people in the list', async () => {
    const o = await startCompany();
    try {
      const { bins, activeCount } = (await o.series('people_spread')).peopleSpread!;
      const people = async (q: string, email?: string) => (await o.call(`/api/v1/users?pageSize=100&${q}`, email)).body;
      for (const [i, bin] of bins.entries()) {
        const to = i === bins.length - 1 ? '' : `&maxSpendUsd=${bin.toUsd}`;
        expect((await people(`minSpendUsd=${bin.fromUsd}${to}`)).total, `${bin.fromUsd} to ${bin.toUsd}`).toBe(bin.count);
      }
      expect((await people('minSpendUsd=0.0000001')).total).toBe(activeCount);
      expect((await people('minSpendUsd=&maxSpendUsd=')).total).toBe((await people('')).total);
      // The range narrows what a role already sees. It never widens it.
      const own = await people('minSpendUsd=0.0000001', o.unitAdmin.email);
      expect(own.items.every((u: { buId: string }) => u.buId === o.platform.buId)).toBe(true);
      expect((await o.call('/api/v1/users?minSpendUsd=-1')).status).toBe(400);
      expect((await o.call('/api/v1/users?maxSpendUsd=lots')).status).toBe(400);
    } finally {
      await o.app.close();
    }
  });

  it('breaks laptops down and shows a unit admin the spend of its own workloads', async () => {
    const o = await startCompany();
    try {
      const { repo, platform, vision, ana, cleo, unitAdmin, manager } = o;
      const addDevice = (p: User, n: number, os: string, clientVersion: string, daysAgo: number) =>
        repo.createEnrolledDevice({
          userId: p.userId,
          deviceName: `Laptop ${n}`,
          os,
          arch: 'arm64',
          clientVersion,
          publicJwkJson: '{}',
          jwkThumbprint: `thumb-${n}`,
          refreshTokenHash: `hash-${n}`,
          refreshExpiresAt: '2027-01-30T00:00:00.000Z',
          lastSeenAt: new Date(Date.parse(NOW) - daysAgo * 86_400_000).toISOString(),
        });
      await addDevice(ana, 1, 'macOS', '1.1.0', 0.1);
      await addDevice(ana, 2, 'linux', '1.0.0', 3);
      await addDevice(cleo, 3, 'macos', '1.1.0', 40);

      const all = (await o.series('access_summary')).accessSummary!;
      expect(all.devicesByOs).toEqual([{ os: 'macos', count: 2 }, { os: 'linux', count: 1 }]);
      expect(all.devicesByVersion).toEqual([{ version: '1.1.0', count: 2 }, { version: '1.0.0', count: 1 }]);
      expect(all.devicesByLastSeen.map((d) => d.count)).toEqual([1, 1, 0, 1]);
      const own = (await o.series('access_summary', unitAdmin.email)).accessSummary!;
      expect(own.devicesByLastSeen.map((d) => d.count)).toEqual([1, 1, 0, 0]);

      const addWorkload = (team: { buId: string; teamId: string }, name: string) =>
        repo.createServiceAccount({
          name,
          orgId: o.org.orgId,
          buId: team.buId,
          teamId: team.teamId,
          wifIssuer: 'https://issuer.example',
          wifSubjectPattern: `repo:${name}`,
          monthlyUsdLimit: 50,
        });
      const build = await addWorkload(platform, 'build');
      const other = await addWorkload(vision, 'other');
      await repo.insertFinOpsEvent(
        usageEvent({ ...o.placeOf(ana), userId: `sa:${build.saId}`, eventTs: '2026-12-20T09:00:00.000Z', estimatedUsd: 7.5 }),
      );
      const ask = (id: string) => `spend_by_person&userIds=sa:${id}`;
      expect((await o.series(ask(build.saId), unitAdmin.email)).spendByPerson![0].totalUsd).toBeCloseTo(7.5, 6);
      expect(await statusOf(o, ask(other.saId), unitAdmin.email)).toBe('FORBIDDEN_BU_SCOPE');
      expect(await statusOf(o, ask(build.saId), manager.email)).toBe('FORBIDDEN_TEAM_SCOPE');
    } finally {
      await o.app.close();
    }
  });

  it('checks the address', async () => {
    const o = await startCompany();
    try {
      const statuses: Record<string, number> = {};
      const people = Array.from({ length: 101 }, (_, i) => `p${i}`).join(',');
      for (const q of [
        '',
        'nonsense',
        'spend_by_person',
        `spend_by_person&userIds=${people}`,
        'spend_by_child&month=2026-13',
        'spend_by_child&range=forever',
        'spend_by_child&scopeType=team&scopeId=nope',
      ]) {
        statuses[q.slice(0, 48)] = (await o.call(URL_BASE + q)).status;
      }
      expect(Object.values(statuses)).toEqual([400, 400, 400, 400, 400, 400, 404]);
      expect((await o.call('/api/v1/analytics/series')).status).toBe(400);
    } finally {
      await o.app.close();
    }
  });
});

describe('Requests', () => {
  it('are counted once, by the reason that decided them', async () => {
    const o = await startCompany();
    try {
      const at = '2026-12-05T12:00:00.000Z';
      const add = (d: Partial<FinOpsEvent>, latencyMs: number) => o.spend(o.ana, at, 0, { ...d, latencyMs });
      await add({}, 100);
      await add({ budgetAction: 'DOWNGRADE' }, 200);
      await add({ budgetAction: 'DOWNGRADE', httpStatus: 500 }, 300);
      await add({ budgetAction: 'BLOCK', httpStatus: 503 }, 400);
      await add({ budgetAction: 'BLOCK', httpStatus: 400 }, 0);
      await add({ budgetAction: 'BLOCK', httpStatus: 429 }, 0);
      await add({ budgetAction: 'BLOCK', httpStatus: 403 }, 0);
      const limits = 'request_limits' as FinOpsEvent['triggeredScope'];
      await add({ budgetAction: 'BLOCK', httpStatus: 400, triggeredScope: limits }, 0);
      await add({ httpStatus: 499 }, 1_000);
      const s = (await o.series('outcomes_by_day')).outcomesByDay!;
      const i = s.keys.indexOf('2026-12-05');
      const { answered, cheaper, stopped, failed, other } = s;
      expect([answered[i], cheaper[i], stopped[i], s.protected[i], failed[i], other[i]]).toEqual([
        1, 1, 3, 1, 2, 1,
      ]);
      expect([s.p50Ms[i], s.p95Ms[i]]).toEqual([200, 1_000]);
      expect(s.p50Ms[i + 1]).toBeNull();
    } finally {
      await o.app.close();
    }
  });

  it('of the last 24 hours start on the local hour and cover exactly 24 hours', async () => {
    const o = await startCompany({
      now: '2026-12-22T10:20:00.000Z',
      settings: { defaultResetTimezone: 'Asia/Kolkata' },
    });
    try {
      await o.spend(o.ana, '2026-12-21T10:19:00.000Z', 1);
      await o.spend(o.ana, '2026-12-21T10:21:00.000Z', 1);
      const s = (await o.series('outcomes_by_hour&month=2026-11')).outcomesByHour!;
      // 15:50 in India, so the hours start at half past in UTC.
      expect(s.keys[0]).toBe('2026-12-21T09:30:00.000Z');
      expect(s.keys.at(-1)).toBe('2026-12-22T09:30:00.000Z');
      expect(s.keys).toHaveLength(25);
      expect(s.answered[0]).toBe(1);
      expect(sum(s.answered)).toBe(3);
    } finally {
      await o.app.close();
    }
  });

  it('are placed on the local weekday and hour', async () => {
    const o = await startOrganization({ settings: { defaultResetTimezone: 'Asia/Bangkok' } });
    try {
      const ana = await o.addPerson(await o.addTeam('Engineering', 'Platform', 100), 'Ana');
      // Sunday 20:00 UTC is Monday 03:00 in Bangkok.
      await o.spend(ana, '2026-12-20T20:00:00.000Z', 1);
      const { grid } = (await o.series('week_hours')).weekHours!;
      expect(grid[0][3]).toBe(1);
      expect(sum(grid.flat())).toBe(1);
    } finally {
      await o.app.close();
    }
  });
});

describe('An installation without data', () => {
  it('returns zeros and empty lists, never made-up figures', async () => {
    const o = await startOrganization();
    try {
      const kinds = SERIES_KINDS.filter((k) => k !== 'spend_by_person');
      const s = await o.series(kinds.join(','));
      expect(s.days).toHaveLength(22);
      expect(sum(s.spendByChild!.map((r) => r.totalUsd))).toBe(0);
      expect(s.spendByChild!.every((r) => r.projectedEndUsd === null)).toBe(true);
      expect(s.vendorsByChild).toEqual([]);
      expect(s.spendByModel).toEqual([]);
      expect(s.spendByApp).toEqual([]);
      expect(s.peopleSpread).toEqual({ bins: [], top: [], activeCount: 0, medianUsd: 0, totalUsd: 0 });
      expect(s.findingsByDay).toMatchObject({ types: [], hiddenCount: 0, blockedCount: 0 });
      expect(s.outcomesByDay!.p50Ms.every((ms) => ms === null)).toBe(true);
      expect((await o.series('spend_by_child&month=2027-03')).days).toEqual([]);
    } finally {
      await o.app.close();
    }
  });

  it('still returns the other breakdowns when one cannot be read', async () => {
    const o = await startCompany();
    try {
      vi.spyOn(o.repo, 'getWeekHours').mockRejectedValue(new Error('no such column'));
      const { status, body } = await o.call(`${URL_BASE}week_hours,people_spread`);
      expect(status).toBe(200);
      expect(body.unavailable).toEqual(['week_hours']);
      expect(body.weekHours).toBeUndefined();
      expect(body.peopleSpread.activeCount).toBe(3);
    } finally {
      await o.app.close();
    }
  });
});

describe('Spend bins', () => {
  it('hold every person once, in steps of the same ratio', () => {
    for (const spends of [[0.03], [1, 10, 100, 1000], [0.0001, 2500], [1.258925, 1.2589254]]) {
      const bins = buildSpendBins(spends);
      expect(sum(bins.map((b) => b.count))).toBe(spends.length);
      expect(bins.length).toBeLessThanOrEqual(48);
      const ratio = bins[0].toUsd / bins[0].fromUsd;
      bins.forEach((b, i) => {
        expect(b.toUsd / b.fromUsd).toBeCloseTo(ratio, 3);
        if (i > 0) expect(b.fromUsd).toBe(bins[i - 1].toUsd);
      });
      expect(bins[0].fromUsd).toBeLessThanOrEqual(Math.min(...spends) * 1.00001);
    }
    expect(buildSpendBins([0, 0])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The other databases
// ---------------------------------------------------------------------------

const PERIOD = { sinceIso: '2026-12-01T00:00:00.000Z', untilIso: '2026-12-23T00:00:00.000Z' };

/** Every chart query once, against any source. */
async function askEverything(
  source: Pick<
    ControlPlaneRepository,
    'getSpendGroups' | 'getOutcomeGroups' | 'getWeekHours' | 'getFindingGroups'
  >,
  timeZone: string,
) {
  const filter = { ...PERIOD, orgId: 'org', userIds: ['ana', 'ben'] };
  const byText = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
  return {
    spend: byText(await source.getSpendGroups(filter, ['day', 'bu', 'team', 'user', 'model'], timeZone)),
    total: byText(await source.getSpendGroups({ ...PERIOD, buId: 'unit', teamId: 'team' }, [], timeZone)),
    days: byText(await source.getOutcomeGroups(PERIOD, { by: 'day' }, timeZone)),
    hours: byText(
      await source.getOutcomeGroups(PERIOD, { by: 'hour', firstHourMs: Date.parse('2026-11-30T23:30:00.000Z') }),
    ),
    week: byText(await source.getWeekHours(PERIOD, timeZone)),
    findings: byText(
      (
        await source.getFindingGroups(
          { ...PERIOD, buId: 'unit', teamId: 'team', userEmail: 'Person@corp.example' },
          timeZone,
        )
      ).map((r) => ({ ...r, findings: r.findings.replace(/\s/g, '') })),
    ),
  };
}

describe('BigQuery', () => {
  const start = () => {
    const sent: Array<{ query: string; queryParameters: Array<{ name: string; parameterValue: { value: string } }> }> = [];
    const service = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.usage.requests', bqSocAuditTable: 'demo.audit.prompts', bqBillingExportTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async (_url, init) => {
          sent.push(JSON.parse(String(init?.body)));
          return Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
        },
      },
    );
    return { service, sent };
  };

  it('reads only the days asked for, names every value, and never reads prompt text', async () => {
    const { service, sent } = start();
    await askEverything(service, 'Asia/Bangkok');
    expect(sent).toHaveLength(6);
    for (const { query, queryParameters } of sent) {
      const used = [...query.matchAll(/@(\w+)/g)].map((m) => m[1]);
      expect(used).toEqual(queryParameters.map((p) => p.name));
      const values = queryParameters.map((p) => p.parameterValue.value);
      expect(values).toEqual(expect.arrayContaining([PERIOD.sinceIso, PERIOD.untilIso]));
      expect(query).toMatch(/event_ts >= @p\d+/);
      expect(query).toMatch(/event_ts < @p\d+/);
      expect(query).not.toMatch(/SELECT \*|redacted|\{\{|undefined/);
    }
  });

  it('asks the same question once within the cache time, and asks again after a failure', async () => {
    const { service, sent } = start();
    await Promise.all([
      service.getSpendGroups(PERIOD, ['bu'], 'UTC'),
      service.getSpendGroups(PERIOD, ['bu'], 'UTC'),
    ]);
    await service.getSpendGroups(PERIOD, ['bu'], 'UTC');
    expect(sent).toHaveLength(1);
    await service.getSpendGroups(PERIOD, ['team'], 'UTC');
    expect(sent).toHaveLength(2);

    let calls = 0;
    const flaky = new BigQueryTelemetryService(
      { bqFinopsTable: 'demo.usage.requests', bqSocAuditTable: '', bqBillingExportTable: '' },
      {
        tokenFetcher: async () => 'token',
        fetchImpl: async () => {
          calls += 1;
          return calls === 1
            ? new Response('busy', { status: 500 })
            : Response.json({ jobComplete: true, schema: { fields: [] }, rows: [] });
        },
      },
    );
    await expect(flaky.getWeekHours(PERIOD, 'UTC')).rejects.toThrow('500');
    await expect(flaky.getWeekHours(PERIOD, 'UTC')).resolves.toEqual([]);
  });
});

const SEEN_SINCE = { day: '2026-12-22T09:00:00.000Z', week: '2026-12-16T09:00:00.000Z', month: '2026-11-23T09:00:00.000Z' };

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';

describe('PostgreSQL', () => {
  it('sends one value for every numbered parameter', async () => {
    const repo = new PgControlPlaneRepository('postgres://nobody@127.0.0.1:1/none');
    const sent: Array<{ text: string; params: unknown[] }> = [];
    vi.spyOn(repo as unknown as { query: (t: string, p: unknown[]) => unknown }, 'query').mockImplementation(
      async (text, params) => {
        sent.push({ text, params });
        return { rows: [], rowCount: 0 };
      },
    );
    await askEverything(repo, 'America/New_York');
    await repo.getAdminChangeGroups({ ...PERIOD, buId: 'unit' }, 'Asia/Bangkok');
    await repo.listRecordStamps('alerts', PERIOD);
    await repo.listRecordStamps('requests', PERIOD);
    await repo.countActiveDevices(SEEN_SINCE, { buId: 'unit', teamId: 'team' });
    expect(sent).toHaveLength(10);
    for (const { text, params } of sent) {
      const used = [...text.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
      expect(used).toEqual(params.map((_, i) => i + 1));
      expect(text).not.toMatch(/\{\{|undefined|\?/);
    }
    await repo.close();
  });

  it.skipIf(!postgresUrl)('gives the same answers as SQLite', async () => {
    const schema = `series_${crypto.randomBytes(4).toString('hex')}`;
    const raw = new pg.Client({ connectionString: postgresUrl });
    await raw.connect();
    await raw.query(`CREATE SCHEMA ${schema}`);
    const url = new URL(postgresUrl);
    url.searchParams.set('options', `-c search_path=${schema},public`);
    const postgres = new PgControlPlaneRepository(url.toString());
    const sqlite = new SqliteControlPlaneRepository(makeTempDb());
    try {
      await postgres.init();
      await sqlite.init();
      for (let i = 0; i < 60; i += 1) {
        const eventTs = new Date(Date.parse('2026-11-30T12:00:00.000Z') + i * 9.7 * 3_600_000).toISOString();
        const event = usageEvent({
          eventTs,
          userId: i % 3 ? 'ana' : 'ben',
          estimatedUsd: i / 8,
          latencyMs: (i * 137) % 900,
          httpStatus: [200, 200, 429, 400, 500, 499][i % 6],
          budgetAction: i % 6 === 2 || i % 6 === 3 ? 'BLOCK' : i % 5 ? 'ALLOW' : 'DOWNGRADE',
        });
        const found = finding({ eventTs, modelArmorVerdict: i % 4 ? 'MASKED' : 'BLOCKED' });
        for (const repo of [postgres, sqlite]) {
          await repo.insertFinOpsEvent(event);
          await repo.insertSocAuditEvent(found);
        }
      }
      for (const timeZone of ['UTC', 'Asia/Kolkata', 'America/New_York']) {
        expect(await askEverything(postgres, timeZone)).toEqual(await askEverything(sqlite, timeZone));
      }
      for (const repo of [postgres, sqlite]) {
        expect(await repo.listRecordStamps('alerts', PERIOD)).toEqual([]);
        expect(await repo.listRecordStamps('requests', PERIOD)).toEqual([]);
        expect(await repo.countActiveDevices(SEEN_SINCE, { buId: 'unit', teamId: 'team' })).toEqual([]);
        expect(await repo.getAdminChangeGroups(PERIOD, 'Asia/Kolkata')).toEqual([]);
      }
    } finally {
      await postgres.close();
      await sqlite.close();
      await raw.query(`DROP SCHEMA ${schema} CASCADE`);
      await raw.end();
    }
  });
});
