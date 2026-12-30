import crypto from 'node:crypto';
import net from 'node:net';
import type {
  AlertChannelHealthSummary,
  FinOpsAnomaly,
  FinOpsEvent,
  InboxResponse,
  User,
} from '@agy/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type BuiltApp } from '../server.js';
import {
  describeAlertDelivery,
  dispatchPersonalBudgetDigest,
  getChannelDeliveryHealth,
  isTransientAlertDeliveryFailure,
  resolveTeamManagerEmails,
} from '../services/alertDispatcher.js';
import {
  detectSeasonalSpendAnomalies,
  evaluateAndPersistSeasonalAnomalies,
} from '../services/anomalyDetector.js';
import {
  runMaintenance,
  runPersonalBudgetDigest,
  warnExpiringTeamTopUps,
} from '../services/maintenance.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const INGEST_TOKEN = 'test-release3-ingest-token-0123456789';
const SLACK_URL = 'https://hooks.slack.com/services/T000/B000/release3';
const TEAMS_URL = 'https://example.webhook.office.com/webhookb2/release3';
const EMAIL_URL = 'https://mail-relay.example.com/v1/send';
const PAGERDUTY_URL = 'https://events.pagerduty.com/v2/enqueue';

const openApps: BuiltApp[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (openApps.length > 0) {
    const built = openApps.pop()!;
    await built.app.close();
  }
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

async function startCleanApp(): Promise<BuiltApp> {
  setEnv('ALERT_INGEST_TOKEN', INGEST_TOKEN);
  setEnv('ALERT_EMAIL_WEBHOOK_URL', EMAIL_URL);
  setEnv('ALERT_PAGERDUTY_WEBHOOK_URL', undefined);
  setEnv('SMTP_HOST', undefined);
  setEnv('SMTP_PORT', undefined);
  setEnv('SMTP_FROM', undefined);
  const built = await buildApp({
    sqlitePath: ':memory:',
    seedMode: 'none',
    authMode: 'local_pilot',
    sessionSecret: 'release3-alerts-anomalies-session-secret-0123456789abcdef',
    controlPlaneHost: 'https://console.example.com',
    syncPublicHostsFromEnv: true,
  });
  openApps.push(built);
  return built;
}

async function cookieFor(built: BuiltApp, user: User): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function pushPubSub(
  built: BuiltApp,
  payload: Record<string, unknown>,
  publishTime: string = new Date().toISOString(),
) {
  return built.app.inject({
    method: 'POST',
    url: '/api/v1/internal/alerts/ingest',
    headers: { authorization: `Bearer ${INGEST_TOKEN}` },
    payload: {
      message: {
        messageId: crypto.randomUUID(),
        publishTime,
        data: Buffer.from(JSON.stringify(payload)).toString('base64'),
      },
      subscription: 'projects/test/subscriptions/alerts',
    },
  });
}

function makeSpendEvent(user: User, at: Date, usd: number): FinOpsEvent {
  const id = crypto.randomUUID();
  return {
    eventId: id,
    requestId: id,
    traceId: id,
    eventTs: at.toISOString(),
    orgId: user.orgId,
    buId: user.buId,
    teamId: user.teamId,
    userId: user.userId,
    userEmail: user.email,
    clientSurface: 'antigravity-ide',
    requestedModel: 'gemini-4-hydrogen',
    servedModel: 'gemini-4-hydrogen',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 1000,
    cachedInputTokens: 0,
    outputTokens: 200,
    thinkingTokens: 0,
    costMicroUsd: Math.round(usd * 1_000_000),
    estimatedUsd: usd,
    cacheSavingsUsd: 0,
    latencyMs: 400,
    httpStatus: 200,
  };
}

interface RecordedCall {
  url: string;
  body: Record<string, unknown>;
}

function mockWebhooks(
  handler: (url: string, body: Record<string, unknown>) => number = () => 200,
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ url, body });
    const status = handler(url, body);
    return new Response(status >= 200 && status < 300 ? '{"ok":true}' : '{"error":"down"}', {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return calls;
}

async function seedOrgFixture(built: BuiltApp) {
  const { repo } = built.services;
  const org = await repo.createOrganization({ name: 'Acme Corp' });
  const buA = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Platform',
    buAdminEmail: 'fallback-bu-a@acme.example',
  });
  const buB = await repo.createBusinessUnit({
    orgId: org.orgId,
    name: 'Retail',
    buAdminEmail: 'fallback-bu-b@acme.example',
  });
  const teamA = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Payments',
    managerEmail: 'fallback-team-a@acme.example',
  });
  const teamB = await repo.createTeam({
    orgId: org.orgId,
    buId: buB.buId,
    name: 'Checkout',
    managerEmail: 'fallback-team-b@acme.example',
  });
  const teamPlaceholder = await repo.createTeam({
    orgId: org.orgId,
    buId: buA.buId,
    name: 'Starter Team',
    managerEmail: 'admin@example.com',
  });

  const makeUser = (
    email: string,
    displayName: string,
    role: User['role'],
    buId: string,
    teamId: string,
  ) =>
    repo.createUser({
      email,
      displayName,
      orgId: org.orgId,
      buId,
      teamId,
      role,
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: `local:${email}`,
    });

  const orgAdmin = await makeUser('org-admin@acme.example', 'Org Admin', 'org_admin', buA.buId, teamA.teamId);
  const buAdminA = await makeUser('bu-admin-a@acme.example', 'BU Admin A', 'bu_admin', buA.buId, teamA.teamId);
  const managerA = await makeUser('mgr-a@acme.example', 'Manager A', 'team_manager', buA.buId, teamA.teamId);
  const devA = await makeUser('dev-a@acme.example', 'Dev A', 'developer', buA.buId, teamA.teamId);
  const devB = await makeUser('dev-b@acme.example', 'Dev B', 'developer', buB.buId, teamB.teamId);
  const auditor = await makeUser('auditor@acme.example', 'Auditor', 'security_auditor', buA.buId, teamA.teamId);
  const viewer = await makeUser('viewer@acme.example', 'Viewer', 'finops_viewer', buA.buId, teamA.teamId);

  return {
    org,
    buA,
    buB,
    teamA,
    teamB,
    teamPlaceholder,
    orgAdmin,
    buAdminA,
    managerA,
    devA,
    devB,
    auditor,
    viewer,
  };
}

describe('Release 3 #55: Personal daily digest, manager recipients, and Inbox separation', () => {
  it('defers user threshold alerts to daily digest while dispatching team/BU alerts and hourly runaways immediately', async () => {
    const built = await startCleanApp();
    setEnv('ALERT_PAGERDUTY_WEBHOOK_URL', PAGERDUTY_URL);
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      teamsWebhookUrl: TEAMS_URL,
      updatedBy: 'test',
    });

    const calls = mockWebhooks();
    const nowIso = '2026-12-30T08:00:00.000Z';

    // Personal daily & monthly threshold alerts: stored with digestSentAt=null, zero immediate sends
    for (const [idx, scope, pct] of [
      [1, 'user_daily', 70],
      [2, 'user_daily', 100],
      [3, 'user_monthly', 85],
    ] as const) {
      const res = await pushPubSub(
        built,
        {
          alertId: `alt-user-${idx}`,
          event_type: 'BUDGET_THRESHOLD_CROSSED',
          timestamp: nowIso,
          scope,
          scopeId: fx.devA.userId,
          thresholdPct: pct,
          actualPct: pct + 2,
          spendUsd: pct === 100 ? 25.5 : 18,
          effectiveLimitUsd: 25,
          actionTaken: pct === 100 ? 'BLOCK' : 'NOTIFY',
          userEmail: fx.devA.email,
        },
        new Date().toISOString(),
      );
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, deferredToDigest: true, dispatch: null });
    }
    expect(calls).toHaveLength(0);

    // Hourly runaway for a user IS dispatched immediately and excluded from daily digest
    const runawayRes = await pushPubSub(built, {
      alertId: 'alt-runaway-1',
      type: 'hourly_runaway',
      event_type: 'HOURLY_RUNAWAY_BURST',
      timestamp: nowIso,
      scope: 'hourly_runaway',
      scopeId: fx.devA.userId,
      hour_bucket: '2026123008',
      hourly_spend_usd: 90,
      runaway_threshold_usd: 15,
      userEmail: fx.devA.email,
    });
    expect(runawayRes.statusCode).toBe(200);
    expect(calls.some((c) => c.url === EMAIL_URL)).toBe(true);

    const pending = await repo.listPendingPersonalAlertDigest('2026-12-29T08:00:00.000Z');
    expect(pending.map((a) => a.alertId)).toEqual(['alt-user-1', 'alt-user-2', 'alt-user-3']);

    // Team alert: sent immediately to central + active team_manager (NOT fallback managerEmail)
    calls.length = 0;
    const teamRes = await pushPubSub(built, {
      alertId: 'alt-team-a',
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: nowIso,
      scope: 'team_monthly',
      scopeId: fx.teamA.teamId,
      thresholdPct: 85,
      actualPct: 88,
      spendUsd: 880,
      effectiveLimitUsd: 1000,
      actionTaken: 'NOTIFY',
    });
    expect(teamRes.statusCode).toBe(200);
    const teamEmail = calls.find((c) => c.url === EMAIL_URL)!;
    expect(teamEmail.body.to).toEqual(['central@acme.example', 'mgr-a@acme.example']);

    // Team with NO team_manager user falls back to team.managerEmail; starter admin@example.com is ignored
    expect(await resolveTeamManagerEmails(built.services, fx.teamB.teamId)).toEqual([
      'fallback-team-b@acme.example',
    ]);
    expect(await resolveTeamManagerEmails(built.services, fx.teamPlaceholder.teamId)).toEqual([]);

    // BU alert: sent to central + active bu_admin (not fallback buAdminEmail)
    calls.length = 0;
    const buRes = await pushPubSub(built, {
      alertId: 'alt-bu-a',
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: nowIso,
      scope: 'bu_monthly',
      scopeId: fx.buA.buId,
      thresholdPct: 90,
      actualPct: 92,
      spendUsd: 9200,
      effectiveLimitUsd: 10_000,
      actionTaken: 'DOWNGRADE',
    });
    expect(buRes.statusCode).toBe(200);
    const buEmail = calls.find((c) => c.url === EMAIL_URL)!;
    expect(buEmail.body.to).toEqual(['central@acme.example', 'bu-admin-a@acme.example']);
  });

  it('sends separate scoped personal digest emails per UTC day, retries on failure, and marks alerts sent', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      updatedBy: 'test',
    });

    const addUserAlert = (
      id: string,
      user: User,
      eventTs: string,
      pct: number,
      acknowledged = false,
    ) =>
      repo.recordBudgetAlertIfNew(`dedup:${id}`, {
        alertId: id,
        eventTs,
        scopeType: 'user_daily',
        scopeId: user.userId,
        scopeName: `${user.displayName} (${user.email})`,
        thresholdPct: pct,
        actualPct: pct + 1,
        spendUsd: (25 * (pct + 1)) / 100,
        effectiveLimitUsd: 25,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: pct >= 100 ? 'BLOCK' : 'NOTIFY',
        userEmail: user.email,
        acknowledged,
      });

    await addUserAlert('u-old', fx.devA, '2026-12-28T05:00:00.000Z', 70); // > 48h old
    await addUserAlert('u-ack', fx.devA, '2026-12-30T05:00:00.000Z', 70, true); // already acknowledged
    await addUserAlert('u-1', fx.devA, '2026-12-30T06:00:00.000Z', 70);
    await addUserAlert('u-2', fx.devA, '2026-12-30T07:00:00.000Z', 100);
    await addUserAlert('u-3', fx.devB, '2026-12-30T08:00:00.000Z', 85);

    let emailStatus = 503;
    const calls = mockWebhooks((url) => (url === EMAIL_URL ? emailStatus : 200));

    // Failure: returns 0, does NOT mark alerts sent so next run retries
    const failedCount = await runPersonalBudgetDigest(
      built.services,
      new Date('2026-12-30T09:00:00.000Z'),
    );
    expect(failedCount).toBe(0);
    expect(calls.filter((c) => c.url === EMAIL_URL)).toHaveLength(5); // org, teamA, teamB, buA, buB
    expect(calls.filter((c) => c.url === SLACK_URL)).toHaveLength(0); // email-only digest
    const stillPending = await repo.listPendingPersonalAlertDigest('2026-12-28T09:00:00.000Z');
    expect(stillPending.filter((a) => !a.acknowledged)).toHaveLength(3);

    // Recovery: sends separate scoped emails via runMaintenance
    emailStatus = 200;
    calls.length = 0;
    const run = await runMaintenance(built.services, { now: new Date('2026-12-30T10:00:00.000Z') });
    expect(run.ok).toBe(true);
    expect(run.tasks.find((t) => t.id === 'personal_budget_digest')).toEqual({
      id: 'personal_budget_digest',
      ok: true,
      count: 3,
    });
    expect(calls).toHaveLength(5);
    const byRecipient = new Map<string, RecordedCall>();
    for (const call of calls) {
      expect(call.url).toBe(EMAIL_URL);
      const to = call.body.to as string[];
      expect(to).toHaveLength(1);
      byRecipient.set(to[0]!, call);
    }
    expect(Array.from(byRecipient.keys()).sort()).toEqual([
      'bu-admin-a@acme.example',
      'central@acme.example',
      'fallback-bu-b@acme.example',
      'fallback-team-b@acme.example',
      'mgr-a@acme.example',
    ]);

    const orgMail = byRecipient.get('central@acme.example')!;
    expect(String(orgMail.body.subject)).toBe('Daily budget summary: 2 people reached a personal limit');
    const orgText = String(orgMail.body.text);
    expect(orgText).toContain('Payments:');
    expect(orgText).toContain('Checkout:');
    expect(orgText).toContain('reached 70%, 100%');
    expect(orgText).toContain('requests stopped');
    expect(orgText).not.toContain('!');
    expect(orgText).not.toContain('—');

    // Team A manager and BU A admin never see Team B / Dev B
    for (const addr of ['mgr-a@acme.example', 'bu-admin-a@acme.example']) {
      const text = String(byRecipient.get(addr)!.body.text);
      expect(text).toContain('dev-a@acme.example');
      expect(text).not.toContain('dev-b@acme.example');
      expect(text).not.toContain('Dev B');
      expect(text).not.toContain('Checkout');
    }

    // Team B manager and BU B admin never see Team A / Dev A
    for (const addr of ['fallback-team-b@acme.example', 'fallback-bu-b@acme.example']) {
      const text = String(byRecipient.get(addr)!.body.text);
      expect(text).toContain('dev-b@acme.example');
      expect(text).not.toContain('dev-a@acme.example');
      expect(text).not.toContain('Dev A');
      expect(text).not.toContain('Payments');
    }

    // Delivery records use scoped alert IDs
    for (const alertId of [
      'digest-personal-2026-12-30:org',
      `digest-personal-2026-12-30:team:${fx.teamA.teamId}`,
      `digest-personal-2026-12-30:team:${fx.teamB.teamId}`,
      `digest-personal-2026-12-30:bu:${fx.buA.buId}`,
      `digest-personal-2026-12-30:bu:${fx.buB.buId}`,
    ]) {
      expect((await repo.getAlertChannelDeliveries(alertId)).email?.status).toBe('sent');
    }

    // Marked digestSentAt
    const afterPending = await repo.listPendingPersonalAlertDigest('2026-12-28T10:00:00.000Z');
    expect(afterPending.map((a) => a.alertId)).toEqual(['u-ack']);

    // Same UTC day: new alert waits until tomorrow
    await addUserAlert('u-4', fx.devA, '2026-12-30T15:00:00.000Z', 90);
    expect(
      await runPersonalBudgetDigest(built.services, new Date('2026-12-30T16:00:00.000Z')),
    ).toBe(0);
    expect(calls).toHaveLength(5);

    // Next UTC day: sends summary for u-4 only (central, mgr-a, bu-admin-a — NOT team B or BU B)
    calls.length = 0;
    expect(
      await runPersonalBudgetDigest(built.services, new Date('2026-12-31T01:00:00.000Z')),
    ).toBe(1);
    expect(calls.map((c) => (c.body.to as string[])[0]).sort()).toEqual([
      'bu-admin-a@acme.example',
      'central@acme.example',
      'mgr-a@acme.example',
    ]);
    const nextOrg = calls.find((c) => (c.body.to as string[])[0] === 'central@acme.example')!;
    expect(String(nextOrg.body.subject)).toBe(
      'Daily budget summary: 1 person reached a personal limit',
    );
  });

  it('isolates To: per recipient, deduplicates org recipients, skips unnotified alerts, and retries only failed scopes', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);

    // Multi-recipient org list that also includes mgr-a (must not double-email mgr-a)
    await repo.upsertOpsSettings({
      alertEmailRecipients: [
        'central-1@acme.example',
        'central-2@acme.example',
        'mgr-a@acme.example',
      ],
      updatedBy: 'test',
    });

    await repo.recordBudgetAlertIfNew('dedup:pf-a', {
      alertId: 'pf-a',
      eventTs: '2026-12-30T06:00:00.000Z',
      scopeType: 'user_daily',
      scopeId: fx.devA.userId,
      scopeName: fx.devA.displayName,
      thresholdPct: 80,
      actualPct: 82,
      spendUsd: 20.5,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: fx.devA.email,
      acknowledged: false,
    });
    await repo.recordBudgetAlertIfNew('dedup:pf-b', {
      alertId: 'pf-b',
      eventTs: '2026-12-30T07:00:00.000Z',
      scopeType: 'user_daily',
      scopeId: fx.devB.userId,
      scopeName: fx.devB.displayName,
      thresholdPct: 90,
      actualPct: 91,
      spendUsd: 22.75,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: fx.devB.email,
      acknowledged: false,
    });

    // Fail ONLY team B's digest scope
    let failTeamB = true;
    const calls = mockWebhooks((url, body) => {
      if (url === EMAIL_URL && failTeamB && (body.to as string[])[0] === 'fallback-team-b@acme.example') {
        return 503;
      }
      return 200;
    });

    // Run 1: devA's alert is marked sent; devB's stays pending; every call has exactly 1 recipient
    const firstCount = await runPersonalBudgetDigest(
      built.services,
      new Date('2026-12-30T09:00:00.000Z'),
    );
    expect(firstCount).toBe(1);
    for (const call of calls) {
      expect(call.body.to).toHaveLength(1);
    }
    expect(calls.filter((c) => (c.body.to as string[])[0] === 'mgr-a@acme.example')).toHaveLength(1);
    expect(calls.filter((c) => (c.body.to as string[])[0] === 'central-1@acme.example')).toHaveLength(1);
    expect(calls.filter((c) => (c.body.to as string[])[0] === 'central-2@acme.example')).toHaveLength(1);
    const pendingAfterPartial = await repo.listPendingPersonalAlertDigest('2026-12-29T00:00:00.000Z');
    expect(pendingAfterPartial.map((a) => a.alertId)).toEqual(['pf-b']);

    // Run 2 (same UTC day): team B recovers -> ONLY fallback-team-b is emailed; already-sent scopes skipped
    failTeamB = false;
    calls.length = 0;
    const secondCount = await runPersonalBudgetDigest(
      built.services,
      new Date('2026-12-30T10:00:00.000Z'),
    );
    expect(secondCount).toBe(1);
    expect(calls.map((c) => c.body.to)).toEqual([['fallback-team-b@acme.example']]);
    expect(await repo.listPendingPersonalAlertDigest('2026-12-29T00:00:00.000Z')).toEqual([]);

    // SMTP transport also sends separate single-recipient messages with isolated To: headers
    vi.restoreAllMocks();
    const smtpMessages: Array<{ rcptTo: string[]; data: string }> = [];
    const smtpServer = net.createServer((socket) => {
      let buf = '';
      let inData = false;
      let dataBuf = '';
      const current = { rcptTo: [] as string[], data: '' };
      socket.write('220 localhost ESMTP\r\n');
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        while (true) {
          if (inData) {
            const endIdx = buf.indexOf('\r\n.\r\n');
            if (endIdx === -1) break;
            dataBuf += buf.slice(0, endIdx);
            buf = buf.slice(endIdx + 5);
            current.data = dataBuf;
            smtpMessages.push({ rcptTo: [...current.rcptTo], data: current.data });
            inData = false;
            dataBuf = '';
            socket.write('250 OK\r\n');
            continue;
          }
          const nl = buf.indexOf('\r\n');
          if (nl === -1) break;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          if (line.startsWith('EHLO')) socket.write('250 localhost\r\n');
          else if (line.startsWith('MAIL FROM:')) socket.write('250 OK\r\n');
          else if (line.startsWith('RCPT TO:')) {
            current.rcptTo.push(line.slice('RCPT TO:'.length).trim());
            socket.write('250 OK\r\n');
          } else if (line === 'DATA') {
            inData = true;
            socket.write('354 End data\r\n');
          } else if (line === 'QUIT') {
            socket.write('221 Bye\r\n');
            socket.end();
          }
        }
      });
    });
    await new Promise<void>((resolve) => smtpServer.listen(0, '127.0.0.1', resolve));
    try {
      const addr = smtpServer.address() as net.AddressInfo;
      setEnv('ALERT_EMAIL_WEBHOOK_URL', undefined);
      setEnv('SMTP_HOST', '127.0.0.1');
      setEnv('SMTP_PORT', String(addr.port));
      setEnv('SMTP_FROM', 'alerts@acme.example');
      await dispatchPersonalBudgetDigest(
        built.services,
        [
          {
            alertId: 'smtp-iso-1',
            eventTs: '2027-01-01T06:00:00.000Z',
            scopeType: 'user_daily',
            scopeId: fx.devA.userId,
            scopeName: fx.devA.displayName,
            thresholdPct: 80,
            actualPct: 80,
            spendUsd: 20,
            effectiveLimitUsd: 25,
            requestedModel: 'gemini-4-hydrogen',
            actionTaken: 'NOTIFY',
            userEmail: fx.devA.email,
            acknowledged: false,
          },
        ],
        { utcDay: '2027-01-01' },
        { emailRecipients: ['one@acme.example', 'two@acme.example'] },
      );
      expect(smtpMessages).toHaveLength(2);
      expect(smtpMessages[0]!.rcptTo).toEqual(['<one@acme.example>']);
      expect(smtpMessages[0]!.data).toContain('To: <one@acme.example>');
      expect(smtpMessages[0]!.data).not.toContain('two@acme.example');
      expect(smtpMessages[1]!.rcptTo).toEqual(['<two@acme.example>']);
      expect(smtpMessages[1]!.data).toContain('To: <two@acme.example>');
      expect(smtpMessages[1]!.data).not.toContain('one@acme.example');
    } finally {
      await new Promise<void>((resolve) => smtpServer.close(() => resolve()));
    }

    // Zero recipients across org/team/BU leaves alert unmarked
    setEnv('ALERT_EMAIL_WEBHOOK_URL', EMAIL_URL);
    setEnv('SMTP_HOST', undefined);
    const buEmpty = await repo.createBusinessUnit({
      orgId: fx.org.orgId,
      name: 'Sandbox',
      buAdminEmail: 'admin@example.com',
    });
    const teamEmpty = await repo.createTeam({
      orgId: fx.org.orgId,
      buId: buEmpty.buId,
      name: 'Solo',
      managerEmail: 'admin@example.com',
    });
    const devSolo = await repo.createUser({
      email: 'solo@acme.example',
      displayName: 'Solo Dev',
      orgId: fx.org.orgId,
      buId: buEmpty.buId,
      teamId: teamEmpty.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:solo@acme.example',
    });
    await repo.upsertOpsSettings({ alertEmailRecipients: [], updatedBy: 'test' });
    await repo.recordBudgetAlertIfNew('dedup:solo-1', {
      alertId: 'solo-1',
      eventTs: '2027-01-02T06:00:00.000Z',
      scopeType: 'user_daily',
      scopeId: devSolo.userId,
      scopeName: devSolo.displayName,
      thresholdPct: 80,
      actualPct: 80,
      spendUsd: 20,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: devSolo.email,
      acknowledged: false,
    });
    const soloCalls = mockWebhooks();
    expect(await runPersonalBudgetDigest(built.services, new Date('2027-01-02T09:00:00.000Z'))).toBe(0);
    expect(soloCalls).toHaveLength(0);
    expect(
      (await repo.listPendingPersonalAlertDigest('2027-01-01T00:00:00.000Z')).map((a) => a.alertId),
    ).toEqual(['solo-1']);
  });

  it('includes a 36h-old unsent personal alert in the digest lookback while excluding alerts older than 48h', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({ alertEmailRecipients: ['central@acme.example'], updatedBy: 'test' });
    const now = new Date('2026-12-30T12:00:00.000Z');
    await repo.recordBudgetAlertIfNew('dedup:age-50h', {
      alertId: 'age-50h',
      eventTs: new Date(now.getTime() - 50 * HOUR_MS).toISOString(),
      scopeType: 'user_daily',
      scopeId: fx.devA.userId,
      scopeName: fx.devA.displayName,
      thresholdPct: 70,
      actualPct: 72,
      spendUsd: 18,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: fx.devA.email,
      acknowledged: false,
    });
    await repo.recordBudgetAlertIfNew('dedup:age-36h', {
      alertId: 'age-36h',
      eventTs: new Date(now.getTime() - 36 * HOUR_MS).toISOString(),
      scopeType: 'user_daily',
      scopeId: fx.devA.userId,
      scopeName: fx.devA.displayName,
      thresholdPct: 85,
      actualPct: 86,
      spendUsd: 21.5,
      effectiveLimitUsd: 25,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: fx.devA.email,
      acknowledged: false,
    });
    const calls = mockWebhooks();
    expect(await runPersonalBudgetDigest(built.services, now)).toBe(1);
    const orgMail = calls.find((c) => (c.body.to as string[])[0] === 'central@acme.example')!;
    expect(String(orgMail.body.text)).toContain('85%');
    expect(String(orgMail.body.text)).not.toContain('70%');
    expect(
      (await repo.listPendingPersonalAlertDigest(new Date(now.getTime() - 72 * HOUR_MS).toISOString())).map(
        (a) => a.alertId,
      ),
    ).toEqual(['age-50h']);
  });

  it('does not resurrect an SQL-acknowledged alert from Redis in open Inbox queries', async () => {
    const built = await startCleanApp();
    const { repo, budgetEngine } = built.services;
    const fx = await seedOrgFixture(built);
    const cookie = await cookieFor(built, fx.orgAdmin);
    const nowIso = new Date().toISOString();

    await repo.recordBudgetAlertIfNew('dedup:ack-sql', {
      alertId: 'alt-ack-sql',
      eventTs: nowIso,
      scopeType: 'team_monthly',
      scopeId: fx.teamA.teamId,
      scopeName: fx.teamA.name,
      thresholdPct: 90,
      actualPct: 92,
      spendUsd: 920,
      effectiveLimitUsd: 1000,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'NOTIFY',
      userEmail: fx.devA.email,
      acknowledged: true,
    });

    vi.spyOn(budgetEngine, 'listRecentRedisAlerts').mockResolvedValue([
      {
        alertId: 'alt-ack-sql',
        eventTs: nowIso,
        scopeType: 'team_monthly',
        scopeId: fx.teamA.teamId,
        scopeName: fx.teamA.name,
        thresholdPct: 90,
        actualPct: 92,
        spendUsd: 920,
        effectiveLimitUsd: 1000,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: 'NOTIFY',
        userEmail: fx.devA.email,
        acknowledged: false,
      },
      {
        alertId: 'alt-redis-open',
        eventTs: nowIso,
        scopeType: 'team_monthly',
        scopeId: fx.teamB.teamId,
        scopeName: fx.teamB.name,
        thresholdPct: 85,
        actualPct: 86,
        spendUsd: 860,
        effectiveLimitUsd: 1000,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: 'NOTIFY',
        userEmail: fx.devB.email,
        acknowledged: false,
      },
    ]);

    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?kind=budget&pageSize=50',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as InboxResponse;
    expect(body.items.some((item) => item.id === `budget:team:${fx.teamA.teamId}`)).toBe(false);
    expect(body.items.some((item) => item.id === `budget:team:${fx.teamB.teamId}`)).toBe(true);
  });

  it('fetches org/bu/team budget alerts separately from user alerts so personal alerts never crowd them out of Inbox', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    const cookie = await cookieFor(built, fx.orgAdmin);
    const now = Date.now();

    // Older open team alert
    await repo.recordBudgetAlertIfNew('dedup-team-old', {
      alertId: 'alt-team-old',
      eventTs: new Date(now - 60 * 60_000).toISOString(),
      scopeType: 'team_monthly',
      scopeId: fx.teamA.teamId,
      scopeName: fx.teamA.name,
      thresholdPct: 100,
      actualPct: 101,
      spendUsd: 1010,
      effectiveLimitUsd: 1000,
      requestedModel: 'gemini-4-hydrogen',
      actionTaken: 'BLOCK',
      userEmail: fx.devA.email,
      acknowledged: false,
    });

    // 10 newer personal alerts (mix of acknowledged and open)
    for (let i = 0; i < 10; i += 1) {
      await repo.recordBudgetAlertIfNew(`dedup-p-${i}`, {
        alertId: `alt-p-${i}`,
        eventTs: new Date(now - (10 - i) * 60_000).toISOString(),
        scopeType: 'user_daily',
        scopeId: fx.devA.userId,
        scopeName: fx.devA.displayName,
        thresholdPct: 70 + (i % 4) * 10,
        actualPct: 75,
        spendUsd: 18,
        effectiveLimitUsd: 25,
        requestedModel: 'gemini-4-hydrogen',
        actionTaken: 'NOTIFY',
        userEmail: fx.devA.email,
        acknowledged: i < 5,
      });
    }

    // Clamp limit to 2 per query to verify the older team alert still appears despite 10 newer personal alerts
    const origList = repo.listBudgetAlerts.bind(repo);
    const seenFilters: Array<Parameters<typeof repo.listBudgetAlerts>[0]> = [];
    vi.spyOn(repo, 'listBudgetAlerts').mockImplementation(async (filter) => {
      seenFilters.push(filter);
      return origList({ ...filter, limit: Math.min(filter?.limit ?? 2, 2) });
    });

    const res = await built.app.inject({
      method: 'GET',
      url: '/api/v1/inbox?kind=budget&pageSize=50',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as InboxResponse;
    expect(body.items.some((item) => item.id === `budget:team:${fx.teamA.teamId}`)).toBe(true);
    expect(
      seenFilters.some(
        (f) =>
          f?.acknowledged === false &&
          Array.isArray(f.scopeTypes) &&
          f.scopeTypes.join(',') === 'org,bu,team',
      ),
    ).toBe(true);
    expect(
      seenFilters.some(
        (f) =>
          f?.acknowledged === false &&
          Array.isArray(f.scopeTypes) &&
          f.scopeTypes.join(',') === 'user',
      ),
    ).toBe(true);
  });
});

describe('Release 3 #56: Anomaly dedupe, thresholds, auto-close, and closeAllSpend', () => {
  it('enforces the 10% floor against tiny drift and requires >= 2x AND >= $50 extra for user scope', async () => {
    // 6% drift ($33.17 vs $31.20) on a tight baseline must not be flagged
    const tightSeries = [
      { date: '2026-12-07', spendUsd: 31.1 },
      { date: '2026-12-08', spendUsd: 31.2 },
      { date: '2026-12-09', spendUsd: 31.2 },
      { date: '2026-12-10', spendUsd: 31.3 },
      { date: '2026-12-11', spendUsd: 33.17 },
    ];
    expect(detectSeasonalSpendAnomalies(tightSeries)).toEqual([]);

    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    const at = (dateStr: string) => new Date(`${dateStr}T10:00:00.000Z`);

    // Baseline ~$20/weekday for devA, ~$100/weekday for devB
    for (const dateStr of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at(dateStr), 20));
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devB, at(dateStr), 100));
    }
    // devA: $65 (3.25x, +$45 < $50) -> rejected; devB: $160 (1.6x < 2x, +$60) -> rejected
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-14'), 65));
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devB, at('2026-12-14'), 160));
    mockWebhooks();

    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14'),
      scopeTypes: ['user'],
    });
    expect(await repo.listFinOpsAnomalies({ scopeType: 'user', limit: 20 })).toEqual([]);

    // devA: $75 (3.75x, +$55) -> flagged; devB: $210 (2.1x, +$110) -> flagged
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-15'), 75));
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devB, at('2026-12-15'), 210));
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-15'),
      scopeTypes: ['user'],
    });
    const userAnomalies = await repo.listFinOpsAnomalies({ scopeType: 'user', limit: 20 });
    expect(userAnomalies.map((a) => a.scopeId).sort()).toEqual(
      [fx.devA.userId, fx.devB.userId].sort(),
    );
  });

  it('saves older days as resolved history, keeps one open item per scope across days, and auto-closes when normal', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      updatedBy: 'test',
    });
    const calls = mockWebhooks();
    const at = (dateStr: string, hour = 10) =>
      new Date(`${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`);

    // 2 weeks of steady weekday spend ($20/day)
    const weekdays = [
      '2026-11-30',
      '2026-12-01',
      '2026-12-02',
      '2026-12-03',
      '2026-12-04',
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-14',
    ];
    for (let i = 0; i < weekdays.length; i += 1) {
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at(weekdays[i]!), 20 + (i % 3)));
    }
    // Historical spike 6 days before 2026-12-16
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-10', 15), 300));
    // Today (2026-12-16) spike: $200
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-16'), 200));

    // Also add an open hourly_runaway that must NOT be auto-closed by the daily sweep
    await repo.upsertFinOpsAnomaly({
      anomalyId: 'anm-runaway-keep',
      scopeType: 'user',
      scopeId: fx.devA.userId,
      scopeName: fx.devA.displayName,
      anomalyType: 'hourly_runaway',
      severity: 'critical',
      observedUsd: 100,
      baselineUsd: 15,
      zScore: 6,
      status: 'open',
      detectedAt: at('2026-12-16').toISOString(),
    });

    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-16', 12),
      scopeTypes: ['team'],
    });

    const historical = await repo.listFinOpsAnomalies({
      scopeType: 'team',
      status: 'resolved',
      limit: 20,
    });
    expect(historical).toHaveLength(1);
    expect(JSON.parse(historical[0]!.detailJson ?? '{}')).toMatchObject({
      date: '2026-12-10',
      closedReason: 'historical_backfill',
    });

    const openDay1 = await repo.listFinOpsAnomalies({
      scopeType: 'team',
      status: 'open',
      limit: 20,
    });
    expect(openDay1).toHaveLength(1);
    expect(openDay1[0]!.observedUsd).toBe(200);
    expect(calls).toHaveLength(1);

    // Day 2 (2026-12-17): rise continues at $350 -> updates the SAME open row, no new row, no second email
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-17'), 350));
    const sweepDay2 = await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-17', 12),
      scopeTypes: ['team'],
    });
    expect(sweepDay2.updatedCount).toBe(1);
    const openDay2 = await repo.listFinOpsAnomalies({
      scopeType: 'team',
      status: 'open',
      limit: 20,
    });
    expect(openDay2).toHaveLength(1);
    expect(openDay2[0]!.anomalyId).toBe(openDay1[0]!.anomalyId);
    expect(openDay2[0]!.observedUsd).toBe(350);
    expect(JSON.parse(openDay2[0]!.detailJson ?? '{}')).toMatchObject({
      startedDate: '2026-12-16',
      latestDate: '2026-12-17',
      peakObservedUsd: 350,
      peakDate: '2026-12-17',
      days: ['2026-12-16', '2026-12-17'],
    });
    expect(calls).toHaveLength(1);

    // Day 3 (2026-12-18): normal spend ($20) -> yesterday still spiked, stays open
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-18'), 20));
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-18', 12),
      scopeTypes: ['team'],
    });
    expect(await repo.listFinOpsAnomalies({ scopeType: 'team', status: 'open', limit: 20 })).toHaveLength(1);

    // Day 4 (2026-12-19): normal again (neither today nor yesterday spiked) -> auto-closed!
    const sweepDay4 = await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-19', 12),
      scopeTypes: ['team'],
    });
    expect(sweepDay4.autoClosedCount).toBe(1);
    expect(await repo.listFinOpsAnomalies({ scopeType: 'team', status: 'open', limit: 20 })).toEqual([]);
    const closedRow = (await repo.getFinOpsAnomalyById(openDay1[0]!.anomalyId))!;
    expect(closedRow.status).toBe('resolved');
    expect(closedRow.updatedBy).toBe('system');
    expect(JSON.parse(closedRow.detailJson ?? '{}')).toMatchObject({
      closedReason: 'returned_to_normal',
    });

    // hourly_runaway remains open
    expect((await repo.getFinOpsAnomalyById('anm-runaway-keep'))?.status).toBe('open');
  });

  it('does not resurrect a merged yesterday date after an admin resolves a multi-day anomaly', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    const at = (dateStr: string) => new Date(`${dateStr}T10:00:00.000Z`);
    for (const d of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at(d), 20));
    }
    mockWebhooks();

    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-14'), 200));
    await evaluateAndPersistSeasonalAnomalies(built.services, { now: at('2026-12-14'), scopeTypes: ['team'] });
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-15'), 250));
    await evaluateAndPersistSeasonalAnomalies(built.services, { now: at('2026-12-15'), scopeTypes: ['team'] });

    const [openRow] = await repo.listFinOpsAnomalies({ scopeType: 'team', status: 'open', limit: 10 });
    expect(openRow).toBeDefined();
    await repo.updateFinOpsAnomalyStatus(openRow!.anomalyId, 'resolved', fx.orgAdmin.email);

    // Next day (2026-12-16) is normal: yesterday (2026-12-15) was already merged into the resolved row
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-16'), 20));
    await evaluateAndPersistSeasonalAnomalies(built.services, { now: at('2026-12-16'), scopeTypes: ['team'] });
    expect(await repo.listFinOpsAnomalies({ scopeType: 'team', status: 'open', limit: 10 })).toEqual([]);
  });

  it('enforces RBAC and BU scoping on POST /api/v1/inbox/close-all-spend', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    const nowIso = new Date().toISOString();

    const addOpen = (anomalyId: string, scopeType: FinOpsAnomaly['scopeType'], scopeId: string) =>
      repo.upsertFinOpsAnomaly({
        anomalyId,
        scopeType,
        scopeId,
        scopeName: anomalyId,
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 200,
        baselineUsd: 50,
        zScore: 4,
        status: 'open',
        detectedAt: nowIso,
      });

    await addOpen('anm-org', 'org', fx.org.orgId);
    await addOpen('anm-bu-a', 'bu', fx.buA.buId);
    await addOpen('anm-team-a', 'team', fx.teamA.teamId);
    await addOpen('anm-user-a', 'user', fx.devA.userId);
    await addOpen('anm-bu-b', 'bu', fx.buB.buId);
    await addOpen('anm-team-b', 'team', fx.teamB.teamId);

    const postClose = async (user: User, payload: Record<string, unknown> = {}) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/inbox/close-all-spend',
        headers: { cookie: await cookieFor(built, user) },
        payload,
      });

    for (const forbidden of [fx.managerA, fx.auditor, fx.viewer, fx.devA]) {
      expect((await postClose(forbidden)).statusCode).toBe(403);
    }

    // BU admin cannot close another BU
    const crossBu = await postClose(fx.buAdminA, { buId: fx.buB.buId });
    expect(crossBu.statusCode).toBe(403);
    expect(crossBu.json().code).toBe('FORBIDDEN_BU_SCOPE');

    // BU admin closes only BU A (bu + team + user = 3)
    const buRes = await postClose(fx.buAdminA, { note: 'Expected rollout' });
    expect(buRes.statusCode).toBe(200);
    expect(buRes.json()).toEqual({ ok: true, closed: 3 });

    const remaining = await repo.listFinOpsAnomalies({ status: 'open', limit: 20 });
    expect(remaining.map((a) => a.anomalyId).sort()).toEqual(['anm-bu-b', 'anm-org', 'anm-team-b']);

    // Org admin closes BU B explicitly (2), leaving org anomaly open
    const orgScoped = await postClose(fx.orgAdmin, { buId: fx.buB.buId });
    expect(orgScoped.statusCode).toBe(200);
    expect(orgScoped.json()).toEqual({ ok: true, closed: 2 });

    // Org admin closes remaining org anomaly (1), then repeat is idempotent (0)
    expect((await postClose(fx.orgAdmin)).json()).toEqual({ ok: true, closed: 1 });
    expect((await postClose(fx.orgAdmin)).json()).toEqual({ ok: true, closed: 0 });

    const { events } = await repo.listAdminAuditEvents({ action: 'inbox.close_all_spend' });
    expect(events).toHaveLength(3);
  });
});

describe('Release 3 #62: 2-day expiry warning for team/BU/org top-ups', () => {
  it('warns once for shared-pool top-ups expiring within 48h and retries partial channel failures', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      updatedBy: 'test',
    });

    const now = new Date('2026-12-30T10:00:00.000Z');
    const createApproved = (
      scopeType: 'team' | 'bu' | 'user',
      scopeId: string,
      offsetHours: number,
      status: 'approved' | 'pending' = 'approved',
    ) =>
      repo.createTopUpRequest({
        requesterUserId: fx.managerA.userId,
        scopeType,
        scopeId,
        requestedUsd: 500,
        durationDays: 7,
        justification: 'Launch week',
        status,
        approverEmail: status === 'approved' ? fx.orgAdmin.email : null,
        decidedAt: status === 'approved' ? new Date(now.getTime() - 5 * DAY_MS).toISOString() : null,
        expiresAt: new Date(now.getTime() + offsetHours * HOUR_MS).toISOString(),
      });

    const teamSoon = await createApproved('team', fx.teamA.teamId, 24);
    const buSoon = await createApproved('bu', fx.buA.buId, 47);
    await createApproved('team', fx.teamB.teamId, 72); // > 48h
    await createApproved('team', fx.teamB.teamId, -2); // already expired
    await createApproved('user', fx.devA.userId, 12); // personal, excluded
    await createApproved('team', fx.teamB.teamId, 12, 'pending'); // not approved

    let failEmail = true;
    const calls = mockWebhooks((url) => (url === EMAIL_URL && failEmail ? 503 : 200));

    // Attempt 1: Slack succeeds, email fails -> expiryWarningSentAt NOT set yet
    expect(await warnExpiringTeamTopUps(built.services, now)).toBe(0);
    expect(calls.filter((c) => c.url === SLACK_URL)).toHaveLength(2);
    expect(calls.filter((c) => c.url === EMAIL_URL)).toHaveLength(2);

    // Attempt 2: Email recovers -> Slack is skipped, only email is sent, both marked warned
    failEmail = false;
    calls.length = 0;
    const warned = await warnExpiringTeamTopUps(built.services, new Date(now.getTime() + HOUR_MS));
    expect(warned).toBe(2);
    expect(calls.filter((c) => c.url === SLACK_URL)).toHaveLength(0);
    const emails = calls.filter((c) => c.url === EMAIL_URL);
    expect(emails).toHaveLength(2);
    const teamEmail = emails.find((e) => String(e.body.subject).includes('Payments'))!;
    expect(teamEmail.body.to).toEqual(['central@acme.example', 'mgr-a@acme.example']);
    expect(String(teamEmail.body.text)).toContain(teamSoon.expiresAt!);
    const buEmail = emails.find((e) => String(e.body.subject).includes('Platform'))!;
    expect(buEmail.body.to).toEqual(['central@acme.example', 'bu-admin-a@acme.example']);
    expect(String(buEmail.body.text)).toContain(buSoon.expiresAt!);

    // Attempt 3: already warned -> 0
    calls.length = 0;
    expect(await warnExpiringTeamTopUps(built.services, new Date(now.getTime() + 2 * HOUR_MS))).toBe(0);
    expect(calls).toHaveLength(0);
  });
});

describe('Release 3 #69: Per-channel delivery tracking, 503 retry, and channel health', () => {
  it('returns 503 on partial failure, retries only missing channels on redelivery, and surfaces failures in health', async () => {
    const built = await startCleanApp();
    setEnv('ALERT_PAGERDUTY_WEBHOOK_URL', PAGERDUTY_URL);
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      teamsWebhookUrl: TEAMS_URL,
      updatedBy: 'test',
    });

    const failingUrls = new Set<string>([SLACK_URL, EMAIL_URL]);
    const calls = mockWebhooks((url) => (failingUrls.has(url) ? 503 : 200));
    const alertId = 'alt-retry-team-1';
    const payload = {
      alertId,
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: new Date().toISOString(),
      scope: 'team_monthly',
      scopeId: fx.teamA.teamId,
      thresholdPct: 100,
      actualPct: 100,
      spendUsd: 5000,
      effectiveLimitUsd: 5000,
      actionTaken: 'BLOCK',
    };

    // Attempt 1: Slack + Email fail, Teams + PagerDuty succeed -> HTTP 503
    const first = await pushPubSub(built, payload);
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({
      ok: false,
      code: 'ALERT_DELIVERY_FAILED',
      deduplicated: false,
    });
    expect((first.json().failedChannels as string[]).sort()).toEqual(['email', 'slack']);
    expect(calls).toHaveLength(4);

    const deliveries = await repo.getAlertChannelDeliveries(alertId);
    expect(deliveries.slack?.status).toBe('failed');
    expect(deliveries.email?.status).toBe('failed');
    expect(deliveries.teams?.status).toBe('sent');
    expect(deliveries.pagerduty?.status).toBe('sent');

    // Health endpoint and describeAlertDelivery reflect Slack failure
    const health = await getChannelDeliveryHealth(built.services);
    expect(health.find((h) => h.channel === 'slack')).toMatchObject({
      lastStatus: 'failed',
      recentFailureCount: 1,
    });
    const summary = await describeAlertDelivery(built.services, await repo.getOpsSettings());
    expect(summary.status).toBe('degraded');
    expect(summary.detail).toContain('Slack delivery is failing');

    // HTTP health endpoint RBAC
    const adminHealth = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/alert-channels/health?windowHours=24',
      headers: { cookie: await cookieFor(built, fx.orgAdmin) },
    });
    expect(adminHealth.statusCode).toBe(200);
    const adminChannels = adminHealth.json().channels as AlertChannelHealthSummary[];
    expect(adminChannels.some((c) => c.channel === 'slack' && c.lastStatus === 'failed')).toBe(true);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/ops/alert-channels/health',
          headers: { cookie: await cookieFor(built, fx.devA) },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await built.app.inject({
          method: 'GET',
          url: '/api/v1/ops/alert-channels/health',
          headers: { cookie: await cookieFor(built, fx.managerA) },
        })
      ).statusCode,
    ).toBe(403);

    // Attempt 2: Slack + Email recover -> ONLY Slack and Email are called, returns HTTP 200
    failingUrls.clear();
    calls.length = 0;
    const second = await pushPubSub(built, payload);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ ok: true, deduplicated: true, retried: true });
    expect(calls.map((c) => c.url).sort()).toEqual([EMAIL_URL, SLACK_URL].sort());

    const deliveriesAfter = await repo.getAlertChannelDeliveries(alertId);
    expect(Object.values(deliveriesAfter).every((d) => d.status === 'sent')).toBe(true);

    // Attempt 3: everything already sent -> zero calls
    calls.length = 0;
    const third = await pushPubSub(built, payload);
    expect(third.statusCode).toBe(200);
    expect(third.json()).toMatchObject({ ok: true, deduplicated: true, dispatch: null });
    expect(calls).toHaveLength(0);

    // Unconfigured email transport returns 200 (skipped, not failed)
    setEnv('ALERT_EMAIL_WEBHOOK_URL', undefined);
    setEnv('ALERT_PAGERDUTY_WEBHOOK_URL', undefined);
    await repo.upsertOpsSettings({
      slackWebhookUrl: '',
      teamsWebhookUrl: '',
      alertEmailRecipients: ['central@acme.example'],
      updatedBy: 'test',
    });
    const unconf = await pushPubSub(built, { ...payload, alertId: 'alt-unconf-email-1' });
    expect(unconf.statusCode).toBe(200);
    expect(unconf.json().ok).toBe(true);
  });

  it('retries only failed channels on subsequent hourly anomaly checks without re-sending succeeded ones', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      updatedBy: 'test',
    });

    const at = (dateStr: string, hour = 10) =>
      new Date(`${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`);
    for (const d of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at(d), 20));
    }
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-14', 9), 500));

    let failEmail = true;
    const calls = mockWebhooks((url) => (url === EMAIL_URL && failEmail ? 500 : 200));

    // Hour 10: Slack succeeds, email fails
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 10),
    });
    expect(calls.map((c) => c.url).sort()).toEqual([EMAIL_URL, SLACK_URL].sort());

    // Hour 11: Email recovers -> default (interactive) call and GET ?evaluate=true do NOT retry
    failEmail = false;
    calls.length = 0;
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 11),
    });
    expect(calls).toHaveLength(0);

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at('2026-12-14', 11));
      const evalRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/analytics/anomalies?evaluate=true',
        headers: { cookie: await cookieFor(built, fx.orgAdmin) },
      });
      expect(evalRes.statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toHaveLength(0);

    // Opt-in retryFailedChannels (used by maintenance) retries only failed email, skipping Slack
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 11),
      retryFailedChannels: true,
    });
    expect(calls.map((c) => c.url)).toEqual([EMAIL_URL]);

    // Hour 12: Both sent -> no more calls
    calls.length = 0;
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 12),
      retryFailedChannels: true,
    });
    expect(calls).toHaveLength(0);
  });

  it('skips permanent 4xx anomaly channel failures during retry while retrying transient ones and reusing grouped metadata', async () => {
    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['central@acme.example'],
      slackWebhookUrl: SLACK_URL,
      updatedBy: 'test',
    });

    const at = (dateStr: string, hour = 10) =>
      new Date(`${dateStr}T${String(hour).padStart(2, '0')}:00:00.000Z`);
    for (const d of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']) {
      await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at(d), 20));
    }
    await repo.insertFinOpsEvent(makeSpendEvent(fx.devA, at('2026-12-14', 9), 500));

    let emailStatus = 503;
    const calls = mockWebhooks((url) => (url === SLACK_URL ? 404 : emailStatus));

    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 10),
      scopeTypes: ['team'],
    });
    expect(calls).toHaveLength(2);

    // Attach grouped causes metadata to the open anomaly row and verify retry reuses it
    const [openRow] = await repo.listFinOpsAnomalies({ status: 'open', scopeType: 'team', limit: 5 });
    const causeRow: FinOpsAnomaly = {
      ...openRow!,
      anomalyId: 'anm-daily-user-extra-2026-12-14',
      scopeType: 'user',
      scopeId: fx.devA.userId,
      scopeName: `${fx.devA.displayName} (${fx.devA.email})`,
    };
    const prevDetail = JSON.parse(openRow!.detailJson ?? '{}') as Record<string, unknown>;
    await repo.updateAnomalyEvent(openRow!.anomalyId, {
      detailJson: JSON.stringify({ ...prevDetail, causes: [causeRow], group: openRow, alsoHigher: [] }),
    });

    // Retry: email (503 transient) is retried; Slack (404 permanent) is skipped
    emailStatus = 200;
    calls.length = 0;
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 11),
      scopeTypes: ['team'],
      retryFailedChannels: true,
    });
    expect(calls.map((c) => c.url)).toEqual([EMAIL_URL]);
    expect(String(calls[0]!.body.text)).toContain('Where it comes from:');
    expect(String(calls[0]!.body.text)).toContain(fx.devA.email);

    // Next retry: only permanent 404 remains -> zero retries
    calls.length = 0;
    await evaluateAndPersistSeasonalAnomalies(built.services, {
      now: at('2026-12-14', 12),
      scopeTypes: ['team'],
      retryFailedChannels: true,
    });
    expect(calls).toHaveLength(0);
  });

  it('returns 200 on permanent channel failures and SSRF, 503 on transient failures, and handles missing publishTime', async () => {
    expect(isTransientAlertDeliveryFailure({ status: 'failed', reason: 'unsafe_webhook_url' })).toBe(false);
    expect(isTransientAlertDeliveryFailure({ status: 'failed', reason: 'connect ECONNREFUSED 127.0.0.1:587' })).toBe(true);
    expect(
      isTransientAlertDeliveryFailure({
        status: 'failed',
        reason: 'The mail server refused every recipient: 550 5.1.1 unknown',
      }),
    ).toBe(false);
    expect(
      isTransientAlertDeliveryFailure({ status: 'failed', reason: '421 4.7.0 try again later' }),
    ).toBe(true);

    const built = await startCleanApp();
    const { repo } = built.services;
    const fx = await seedOrgFixture(built);
    setEnv('ALERT_EMAIL_WEBHOOK_URL', undefined);
    await repo.upsertOpsSettings({
      slackWebhookUrl: SLACK_URL,
      alertEmailRecipients: [],
      updatedBy: 'test',
    });

    const basePayload = (alertId: string, overrides: Record<string, unknown> = {}) => ({
      alertId,
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: new Date().toISOString(),
      scope: 'team_monthly',
      scopeId: fx.teamA.teamId,
      thresholdPct: 90,
      actualPct: 92,
      spendUsd: 920,
      effectiveLimitUsd: 1000,
      actionTaken: 'NOTIFY',
      ...overrides,
    });

    // Permanent 4xx -> HTTP 200, failure persisted, and duplicate push does not retry
    let nextStatus = 404;
    let throwErr: Error | null = null;
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(typeof input === 'string' ? input : input instanceof Request ? input.url : String(input));
      if (throwErr) throw throwErr;
      return new Response('', { status: nextStatus });
    });

    const permRes = await pushPubSub(built, basePayload('alt-perm-404'));
    expect(permRes.statusCode).toBe(200);
    expect(permRes.json()).toMatchObject({ ok: true, permanentFailedChannels: ['slack'] });
    expect((await repo.getAlertChannelDeliveries('alt-perm-404')).slack?.status).toBe('failed');

    calls.length = 0;
    const permDup = await pushPubSub(built, basePayload('alt-perm-404'));
    expect(permDup.statusCode).toBe(200);
    expect(calls).toHaveLength(0);

    // SSRF-blocked URL -> HTTP 200
    await repo.upsertOpsSettings({ slackWebhookUrl: 'http://127.0.0.1/hook', updatedBy: 'test' });
    calls.length = 0;
    const ssrfRes = await pushPubSub(built, basePayload('alt-ssrf-1'));
    expect(ssrfRes.statusCode).toBe(200);
    expect(calls).toHaveLength(0);

    // Transient 429, 503, and timeout -> HTTP 503
    await repo.upsertOpsSettings({ slackWebhookUrl: SLACK_URL, updatedBy: 'test' });
    nextStatus = 429;
    expect((await pushPubSub(built, basePayload('alt-trans-429'))).statusCode).toBe(503);
    nextStatus = 503;
    expect((await pushPubSub(built, basePayload('alt-trans-503'))).statusCode).toBe(503);
    throwErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    expect((await pushPubSub(built, basePayload('alt-trans-timeout'))).statusCode).toBe(503);
    throwErr = null;
    nextStatus = 200;

    // Missing or malformed publishTime falls back to eventTs
    const pushRaw = (payload: Record<string, unknown>, publishTime?: string) =>
      built.app.inject({
        method: 'POST',
        url: '/api/v1/internal/alerts/ingest',
        headers: { authorization: `Bearer ${INGEST_TOKEN}` },
        payload: {
          message: {
            messageId: crypto.randomUUID(),
            ...(publishTime !== undefined ? { publishTime } : {}),
            data: Buffer.from(JSON.stringify(payload)).toString('base64'),
          },
        },
      });

    const threeDaysAgo = new Date(Date.now() - 3 * DAY_MS).toISOString();
    calls.length = 0;
    const oldMissing = await pushRaw(basePayload('alt-old-nopub', { timestamp: threeDaysAgo }));
    expect(oldMissing.statusCode).toBe(200);
    expect(oldMissing.json()).toMatchObject({ ok: true, dispatch: null });
    expect(calls).toHaveLength(0);

    const oldBadPub = await pushRaw(
      basePayload('alt-old-badpub', { timestamp: threeDaysAgo }),
      'not-a-date',
    );
    expect(oldBadPub.statusCode).toBe(200);
    expect(oldBadPub.json()).toMatchObject({ ok: true, dispatch: null });
    expect(calls).toHaveLength(0);

    const freshMissing = await pushRaw(
      basePayload('alt-fresh-nopub', { timestamp: new Date(Date.now() - 10 * 60_000).toISOString() }),
    );
    expect(freshMissing.statusCode).toBe(200);
    expect(calls).toHaveLength(1);

    // Legacy dedupKey without alertId includes effectiveLimitUsd
    const legacy1 = await pushPubSub(built, {
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: new Date().toISOString(),
      scope: 'team_monthly',
      scopeId: fx.teamA.teamId,
      thresholdPct: 80,
      spendUsd: 800,
      effectiveLimitUsd: 1000,
    });
    const legacy2 = await pushPubSub(built, {
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp: new Date().toISOString(),
      scope: 'team_monthly',
      scopeId: fx.teamA.teamId,
      thresholdPct: 80,
      spendUsd: 1600,
      effectiveLimitUsd: 2000,
    });
    expect(legacy1.json().alert.alertId).not.toBe(legacy2.json().alert.alertId);
  });

  it('promotes due billing-cycle rollovers in maintenance and GET /api/v1/ops/settings and updates effectiveAt on timezone change', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-20T00:00:00.000Z'));
      const built = await startCleanApp();
      const { repo, config, bqTelemetry } = built.services;
      const fx = await seedOrgFixture(built);
      const cookie = await cookieFor(built, fx.orgAdmin);

      await built.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: { cookie },
        payload: { defaultResetTimezone: 'UTC', billingCycleStartDay: 15 },
      });

      // Changing defaultResetTimezone without billingCycleStartDay recomputes pendingBillingCycleEffectiveAt
      const tzRes = await built.app.inject({
        method: 'PATCH',
        url: '/api/v1/ops/settings',
        headers: { cookie },
        payload: { defaultResetTimezone: 'Asia/Bangkok' },
      });
      expect(tzRes.statusCode).toBe(200);
      expect(tzRes.json()).toMatchObject({
        billingCycleStartDay: 1,
        pendingBillingCycleStartDay: 15,
        pendingBillingCycleEffectiveAt: '2026-12-31T17:00:00.000Z',
      });

      // GET /api/v1/ops/settings promotes due rollover (without Redis)
      vi.setSystemTime(new Date('2026-12-31T17:00:00.000Z'));
      const freshCookie = await cookieFor(built, fx.orgAdmin);
      const getRes = await built.app.inject({
        method: 'GET',
        url: '/api/v1/ops/settings',
        headers: { cookie: freshCookie },
      });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.json()).toMatchObject({
        billingCycleStartDay: 15,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });

      // runMaintenance promotes due rollover even without budgetEngine (SQLite-only job)
      await repo.upsertOpsSettings({
        defaultResetTimezone: 'UTC',
        billingCycleStartDay: 15,
        pendingBillingCycleStartDay: 22,
        pendingBillingCycleEffectiveAt: '2027-01-15T00:00:00.000Z',
        updatedBy: 'test',
      });
      await runMaintenance({ config, repo, bqTelemetry }, { now: new Date('2027-01-15T00:05:00.000Z') });
      expect(await repo.getOpsSettings()).toMatchObject({
        billingCycleStartDay: 22,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });

      // runMaintenance also promotes when budgetEngine is present without Redis
      await repo.upsertOpsSettings({
        pendingBillingCycleStartDay: 5,
        pendingBillingCycleEffectiveAt: '2027-01-22T00:00:00.000Z',
        updatedBy: 'test',
      });
      await runMaintenance(built.services, { now: new Date('2027-01-22T00:05:00.000Z') });
      expect(await repo.getOpsSettings()).toMatchObject({
        billingCycleStartDay: 5,
        pendingBillingCycleStartDay: null,
        pendingBillingCycleEffectiveAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
