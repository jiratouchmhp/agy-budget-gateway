import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { peopleByLimit, type BudgetLimitsResponse, type FinOpsEvent, type User } from '@agy/shared';
import { buildApp } from '../server.js';

const ADMIN = 'org-admin@corp.example';
const RULE = { alertPct1: 70, downgradePct: 90, hardStopPct: 100 };
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-limits-'));
  dirs.push(dir);
  const { app, services } = await buildApp({
    nodeEnv: 'test', logLevel: 'silent', databaseUrl: '', redisUrl: '', litellmInternalUrl: '',
    sqlitePath: path.join(dir, 'control-plane.db'), authMode: 'gcp_identity', trustIapHeaders: true,
    seedMode: 'bootstrap', bootstrapAdminEmail: ADMIN,
  });
  const { repo } = services;
  const [org] = await repo.listOrganizations();
  const makeTeam = async (name: string) => {
    const unit = await repo.createBusinessUnit({ orgId: org.orgId, name: `${name} unit`, costCenter: 'CC-1' });
    const team = await repo.createTeam({ orgId: org.orgId, buId: unit.buId, name, managerEmail: 'lead@corp.example' });
    await repo.upsertBudgetPolicy('bu', unit.buId, { monthlyUsdLimit: 1000, ...RULE });
    await repo.upsertBudgetPolicy('team', team.teamId, { monthlyUsdLimit: 500, ...RULE });
    return team;
  };
  const [first, second] = [await makeTeam('First'), await makeTeam('Second')];
  const addPerson = async (name: string, spentUsd: number, team = first, role: User['role'] = 'developer', own = {}) => {
    const user = await repo.createUser({
      email: `${name}@corp.example`, displayName: name, orgId: org.orgId, buId: team.buId, teamId: team.teamId, role, status: 'active',
    });
    await repo.upsertBudgetPolicy('user', user.userId, { monthlyUsdLimit: 100, dailyUsdLimit: null, ...RULE, ...own });
    if (spentUsd > 0) {
      await repo.insertFinOpsEvent({
        eventId: crypto.randomUUID(), requestId: crypto.randomUUID(), traceId: crypto.randomUUID(), eventTs: new Date().toISOString(),
        orgId: org.orgId, buId: team.buId, teamId: team.teamId, userId: user.userId, userEmail: user.email, clientSurface: 'antigravity',
        requestedModel: 'gemini-4-hydrogen', servedModel: 'gemini-4-hydrogen', provider: 'google', budgetAction: 'ALLOW', triggeredScope: null,
        wasDowngraded: false, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, thinkingTokens: 0, costMicroUsd: spentUsd * 1e6,
        estimatedUsd: spentUsd, cacheSavingsUsd: 0, latencyMs: 1, httpStatus: 200,
      } as FinOpsEvent);
    }
    return user;
  };
  const send = async (method: 'GET' | 'PUT', email = ADMIN, payload?: object) => {
    const res = await app.inject({
      method, url: '/api/v1/budgets/limits', payload, headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${email}` },
    });
    return { status: res.statusCode, body: res.json() as BudgetLimitsResponse & { changed: unknown; code?: string } };
  };
  return { repo, org, first, second, addPerson, send };
}

describe('budget limits for everyone', () => {
  it('counts people for any limit, not only the saved one', async () => {
    const o = await start();
    await o.addPerson('ann', 10);
    await o.addPerson('bob', 75.9);
    await o.addPerson('cat', 95);
    await o.addPerson('dan', 130);
    await o.addPerson('eve', 500, o.first, 'developer', { monthlyUncapped: true });
    const { status, body } = await o.send('GET');
    expect(status).toBe(200);
    expect(body.rule).toEqual(RULE);
    expect(body.peopleWithoutCap).toBeGreaterThanOrEqual(1);
    expect(peopleByLimit(body, RULE)).toEqual({ fine: body.people - 3, told: 1, cheaper: 1, stopped: 1 });
    expect(peopleByLimit(body, { alertPct1: 5, downgradePct: 75, hardStopPct: 76 })).toEqual({ fine: body.people - 4, told: 1, cheaper: 1, stopped: 2 });
  });

  it('changes the budgets that follow the rule and leaves the others alone', async () => {
    const o = await start();
    const follows = await o.addPerson('ann', 10);
    const special = await o.addPerson('bob', 10, o.first, 'developer', { alertPct1: 50 });
    const rule = { alertPct1: 60, downgradePct: 80, hardStopPct: 95 };
    const { status, body } = await o.send('PUT', ADMIN, { ...rule, expected: RULE });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.rule).toEqual(rule);
    expect(body.own.people).toBe(1);
    expect(body.changed).toMatchObject({ people: body.follow.people });
    expect(await o.repo.getBudgetPolicy('user', follows.userId)).toMatchObject({ ...rule, alertPct2: 80, monthlyUsdLimit: 100 });
    expect(await o.repo.getBudgetPolicy('team', o.first.teamId)).toMatchObject({ ...rule, monthlyUsdLimit: 500 });
    expect(await o.repo.getBudgetPolicy('org', o.org.orgId)).toMatchObject(rule);
    expect(await o.repo.getBudgetPolicy('user', special.userId)).toMatchObject({ alertPct1: 50, downgradePct: 90 });
  });

  it('refuses a stale change, limits in the wrong order, and people who may not change them', async () => {
    const o = await start();
    await o.addPerson('uma', 0, o.first, 'bu_admin');
    await o.addPerson('fay', 0, o.second, 'finops_viewer');
    const uma = 'uma@corp.example';
    expect((await o.send('PUT', ADMIN, { ...RULE, alertPct1: 60, expected: { ...RULE, alertPct1: 65 } })).body.code).toBe('STALE_LIMITS');
    expect((await o.send('PUT', ADMIN, { ...RULE, alertPct1: 95, expected: RULE })).status).toBe(400);
    expect((await o.send('PUT', uma, { ...RULE, alertPct1: 60, expected: RULE })).status).toBe(403);
    expect((await o.send('GET', 'fay@corp.example')).status).toBe(403);
    // A unit admin gets the people of the unit only.
    const unit = await o.send('GET', uma);
    expect(unit.status).toBe(200);
    expect(unit.body.people).toBe(1);
  });
});
