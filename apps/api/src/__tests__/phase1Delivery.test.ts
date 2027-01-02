import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import {
  SignJWT,
  UnsecuredJWT,
  createLocalJWKSet,
  exportJWK,
  exportSPKI,
  generateKeyPair,
  type CryptoKey,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BudgetAlertEvent,
  FinOpsEvent,
  OpsCapabilities,
  TestEmailResponse,
  User,
} from '@agy/shared';
import type { AppConfig } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { SEED_BU_IDS, SEED_ORG_ID, SEED_TEAM_IDS, SEED_USER_IDS } from '../db/seed.js';
import { buildApp, type BuiltApp } from '../server.js';
import { describeAlertDelivery, sendSmtpMail } from '../services/alertDispatcher.js';
import { setGoogleKeySetForTests } from '../services/googleOidc.js';
import {
  describeScheduledChecks,
  getLastMaintenanceRun,
  runMaintenance,
  runMaintenanceIfDue,
  startMaintenanceScheduler,
  type MaintenanceRun,
  type MaintenanceServices,
} from '../services/maintenance.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';

const GATEWAY_URL = 'https://gateway.example.com';
const PORTAL_URL = 'https://portal.example.com';
const PUSH_ACCOUNT = 'alerts@example-project.iam.gserviceaccount.com';
const GATEWAY_ACCOUNT = 'gateway@example-project.iam.gserviceaccount.com';
const RELAYED_BEARER = 'x-agy-relayed-bearer';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------
// Local servers
// ---------------------------------------------------------------------------

const cleanups: Array<() => Promise<void> | void> = [];

async function listen(server: net.Server): Promise<number> {
  const sockets = new Set<net.Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  );
  return (server.address() as net.AddressInfo).port;
}

interface ReceivedMail {
  from: string;
  to: string[];
  data: string;
  encrypted: boolean;
  signedInAs: string | null;
}

interface SmtpServerOptions {
  certificate?: { key: string; cert: string };
  login?: { user: string; pass: string; methods?: string };
  refuse?: string[];
}

/** A mail server that speaks SMTP over a real socket, so the client's own protocol code is tested. */
async function startSmtpServer(options: SmtpServerOptions = {}) {
  const mails: ReceivedMail[] = [];
  const commands: string[] = [];

  const serve = (socket: net.Socket, encrypted: boolean) => {
    const envelope = { from: '', to: [] as string[] };
    const loginAnswers: string[] = [];
    let signedInAs: string | null = null;
    let expecting: 'command' | 'login' | 'data' = 'command';
    let buffer = '';

    const answer = (...lines: string[]) => socket.write(`${lines.join('\r\n')}\r\n`);
    const checkLogin = (user: string, pass: string) => {
      if (user === options.login?.user && pass === options.login.pass) {
        signedInAs = user;
        answer('235 2.7.0 Accepted');
      } else {
        answer('535 5.7.8 Username and password not accepted');
      }
    };

    const handleCommand = (line: string) => {
      commands.push(line);
      const [verb] = line.toUpperCase().split(/[ :]/);
      const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
      switch (verb) {
        case 'EHLO':
          answer(
            '250-mail.example.com',
            ...(options.certificate && !encrypted ? ['250-STARTTLS'] : []),
            ...(options.login ? [`250-AUTH ${options.login.methods ?? 'PLAIN LOGIN'}`] : []),
            '250 8BITMIME',
          );
          return;
        case 'STARTTLS': {
          answer('220 2.0.0 Ready to start TLS');
          socket.off('data', onData);
          const secure = new tls.TLSSocket(socket, {
            isServer: true,
            secureContext: tls.createSecureContext(options.certificate),
          });
          serve(secure, true);
          return;
        }
        case 'AUTH': {
          const [, method, initial] = line.split(' ');
          if (method.toUpperCase() === 'PLAIN') {
            const [, user, pass] = Buffer.from(initial, 'base64').toString('utf8').split('\u0000');
            checkLogin(user, pass);
          } else {
            expecting = 'login';
            answer('334 VXNlcm5hbWU6');
          }
          return;
        }
        case 'MAIL':
          if (options.login && !signedInAs) {
            answer('530 5.7.0 Authentication required');
            return;
          }
          envelope.from = address;
          answer('250 2.1.0 OK');
          return;
        case 'RCPT':
          if (options.refuse?.includes(address)) {
            answer('550 5.1.1 The email account does not exist');
            return;
          }
          envelope.to.push(address);
          answer('250 2.1.5 OK');
          return;
        case 'DATA':
          expecting = 'data';
          answer('354 Go ahead');
          return;
        case 'QUIT':
          answer('221 2.0.0 Bye');
          socket.end();
          return;
        default:
          answer('502 5.5.1 Unknown command');
      }
    };

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const terminator = expecting === 'data' ? '\r\n.\r\n' : '\r\n';
        const end = buffer.indexOf(terminator);
        if (end === -1) return;
        const text = buffer.slice(0, end);
        buffer = buffer.slice(end + terminator.length);
        if (expecting === 'data') {
          expecting = 'command';
          mails.push({
            from: envelope.from,
            to: envelope.to.splice(0),
            data: text.replace(/^\.\./gm, '.'),
            encrypted,
            signedInAs,
          });
          answer('250 2.0.0 Message accepted');
        } else if (expecting === 'login') {
          loginAnswers.push(Buffer.from(text, 'base64').toString('utf8'));
          if (loginAnswers.length < 2) {
            answer('334 UGFzc3dvcmQ6');
          } else {
            expecting = 'command';
            checkLogin(loginAnswers[0], loginAnswers[1]);
          }
        } else {
          handleCommand(text);
        }
      }
    };

    socket.on('error', () => {});
    socket.on('data', onData);
    if (!encrypted) answer('220 mail.example.com ESMTP');
  };

  const port = await listen(net.createServer((socket) => serve(socket, false)));
  return { port, mails, commands };
}

/** Reads a received message the way a mail program does. */
function readMail(mail: ReceivedMail): { headers: string; subject: string; body: string } {
  const split = mail.data.indexOf('\r\n\r\n');
  const headers = mail.data.slice(0, split);
  const rawBody = mail.data.slice(split + 4);
  const subject = (/^Subject: ((?:.*)(?:\r\n[ \t].*)*)/m.exec(headers)?.[1] ?? '')
    .replace(/\?=\r\n[ \t]+=\?/g, '?==?')
    .replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_all, word: string) =>
      Buffer.from(word, 'base64').toString('utf8'),
    );
  return {
    headers,
    subject,
    body: /Content-Transfer-Encoding: base64/.test(headers)
      ? Buffer.from(rawBody, 'base64').toString('utf8')
      : rawBody,
  };
}

/** Speaks enough of the Redis protocol for one key, so the real client is used over a real socket. */
async function startRedisServer() {
  const values = new Map<string, string>();
  const server = net.createServer((socket) => {
    let buffer = '';
    const readCommand = (): string[] | null => {
      const header = /^\*(\d+)\r\n/.exec(buffer);
      if (!header) return null;
      let at = header[0].length;
      const parts: string[] = [];
      for (let i = 0; i < Number(header[1]); i += 1) {
        const size = /^\$(\d+)\r\n/.exec(buffer.slice(at));
        if (!size) return null;
        const start = at + size[0].length;
        at = start + Number(size[1]) + 2;
        if (buffer.length < at) return null;
        parts.push(buffer.slice(start, at - 2));
      }
      buffer = buffer.slice(at);
      return parts;
    };
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (let command = readCommand(); command; command = readCommand()) {
        const [name, key, value] = command;
        const bulk = (text: string | undefined) =>
          text === undefined ? '$-1\r\n' : `$${text.length}\r\n${text}\r\n`;
        let reply = '+OK\r\n';
        if (name.toUpperCase() === 'SET') values.set(key, value);
        if (name.toUpperCase() === 'GET') reply = bulk(values.get(key));
        if (name.toUpperCase() === 'INFO') reply = bulk('loading:0\r\n');
        socket.write(reply, 'latin1');
      }
    });
  });
  return { url: `redis://127.0.0.1:${await listen(server)}`, values };
}

/** The Redis commands the Control Plane uses for policies and alerts, kept in memory. */
function createAlertRedis() {
  const lists = new Map<string, string[]>();
  const sets = new Map<string, Set<string>>();
  const values = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();
  const addToHash = (key: string, fields: Record<string, string>) =>
    hashes.set(key, { ...hashes.get(key), ...fields });
  const remove = (key: string) => {
    values.delete(key);
    hashes.delete(key);
  };
  const client = {
    hset: async (key: string, fields: Record<string, string>) => {
      addToHash(key, fields);
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...hashes.get(key) }),
    set: async (key: string, value: string) => {
      values.set(key, value);
      return 'OK';
    },
    get: async (key: string) => values.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((key) => values.get(key) ?? null),
    incr: async (key: string) => {
      const next = Number(values.get(key) ?? 0) + 1;
      values.set(key, String(next));
      return next;
    },
    del: async (key: string) => {
      remove(key);
      return 1;
    },
    expire: async () => 1,
    lrange: async (key: string, start: number, stop: number) =>
      (lists.get(key) ?? []).slice(start, stop + 1),
    smembers: async (key: string) => [...(sets.get(key) ?? [])],
    sadd: async (key: string, member: string) => {
      sets.set(key, new Set([...(sets.get(key) ?? []), member]));
      return 1;
    },
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const work: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          work.push(() => addToHash(key, fields));
          return pipe;
        },
        set: (key: string, value: string) => {
          work.push(() => values.set(key, value));
          return pipe;
        },
        del: (key: string) => {
          work.push(() => remove(key));
          return pipe;
        },
        exec: async () => {
          for (const run of work) run();
          return work.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  };
  return {
    client: client as unknown as Redis,
    /** What the gateway does when a budget crosses a limit. */
    raise: (alert: object) => {
      const key = 'agy:alerts:recent';
      lists.set(key, [JSON.stringify(alert), ...(lists.get(key) ?? [])]);
    },
    acknowledged: () => [...(sets.get('agy:alerts:acked') ?? [])],
    values,
  };
}

// ---------------------------------------------------------------------------
// Set-up
// ---------------------------------------------------------------------------

const DELIVERY_SETTINGS = [
  'ALERT_EMAIL_WEBHOOK_API_KEY',
  'ALERT_EMAIL_WEBHOOK_TOKEN',
  'ALERT_EMAIL_WEBHOOK_URL',
  'ALERT_INGEST_TOKEN',
  'ALERT_PAGERDUTY_ROUTING_KEY',
  'ALERT_PAGERDUTY_WEBHOOK_URL',
  'CONTROL_PLANE_INTERNAL_ONLY',
  'DISABLE_IN_PROCESS_MAINTENANCE',
  'PUBSUB_PUSH_AUDIENCE',
  'PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL',
  'PUBSUB_PUSH_TOKEN',
  'SCIM_RELAY_ENABLED',
  'SMTP_FROM',
  'SMTP_HOST',
  'SMTP_PASS',
  'SMTP_PORT',
  'SMTP_SECURE',
  'SMTP_TLS_REJECT_UNAUTHORIZED',
  'SMTP_USER',
] as const;

type DeliverySetting = (typeof DELIVERY_SETTINGS)[number];
const originalSettings = new Map<string, string | undefined>();

function configure(settings: Partial<Record<DeliverySetting, string>>): void {
  for (const [name, value] of Object.entries(settings)) process.env[name] = value;
}

function useMailServer(port: number, extra: Partial<Record<DeliverySetting, string>> = {}): void {
  configure({
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(port),
    SMTP_FROM: 'budget-alerts@example.com',
    ...extra,
  });
}

let built: BuiltApp | null = null;

async function startApp(
  config: Partial<AppConfig> = {},
  redis = createAlertRedis(),
): Promise<BuiltApp> {
  built = await buildApp(
    {
      sqlitePath: ':memory:',
      seedMode: 'demo',
      authMode: 'local_pilot',
      sessionSecret: 'phase1-delivery-session-secret-0123456789abcdef',
      gatewayPublicHost: GATEWAY_URL,
      controlPlaneHost: PORTAL_URL,
      syncPublicHostsFromEnv: true,
      ...config,
    },
    { redisClient: redis.client },
  );
  return built;
}

/** Google IAP in front, and Entra ID as the customer's own sign-in provider. */
async function startAppBehindIap(redis = createAlertRedis()): Promise<BuiltApp> {
  const app = await startApp(
    {
      authMode: 'gcp_identity',
      trustIapHeaders: true,
      oidcEnforce: true,
      idpProvider: 'entra_id',
      oidcIssuerUrl:
        'https://login.microsoftonline.com/00000000-0000-4000-8000-000000000000/v2.0',
      oidcClientId: 'example-client-id',
    },
    redis,
  );
  await app.services.repo.upsertIdpConfig({
    activeProvider: 'entra_id',
    entraTenantId: '00000000-0000-4000-8000-000000000000',
    entraClientId: 'example-client-id',
  });
  return app;
}

async function cookieFor(app: BuiltApp, userId: string): Promise<string> {
  const user = (await app.services.repo.getUser(userId)) as User;
  const token = await createSessionToken(user, app.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

let googleKey: CryptoKey;
let forgedKey: CryptoKey;
let googlePublicPem: string;
let googleKeySet: JWTVerifyGetKey;

beforeAll(async () => {
  const google = await generateKeyPair('RS256');
  googleKey = google.privateKey;
  googlePublicPem = await exportSPKI(google.publicKey);
  googleKeySet = createLocalJWKSet({
    keys: [{ ...(await exportJWK(google.publicKey)), kid: 'key-1', alg: 'RS256', use: 'sig' }],
  });
  forgedKey = (await generateKeyPair('RS256')).privateKey;
  return () => setGoogleKeySetForTests(null);
});

beforeEach(() => {
  setGoogleKeySetForTests(googleKeySet);
  for (const name of DELIVERY_SETTINGS) {
    originalSettings.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (built) {
    await built.app.close();
    built = null;
  }
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const [name, value] of originalSettings) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function pushClaims(changes: JWTPayload = {}): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://accounts.google.com',
    aud: GATEWAY_URL,
    sub: '100000000000000000001',
    email: PUSH_ACCOUNT,
    email_verified: true,
    iat: now,
    exp: now + 3600,
    ...changes,
  };
}

function signPushToken(changes: JWTPayload = {}, key: CryptoKey = googleKey): Promise<string> {
  return new SignJWT(pushClaims(changes))
    .setProtectedHeader({ alg: 'RS256', kid: 'key-1', typ: 'JWT' })
    .sign(key);
}

interface RaisedAlert {
  copy: BudgetAlertEvent;
  message: Record<string, unknown>;
}

/** The two forms in which `gateway/callbacks.py` sends an alert: a Redis copy and a Pub/Sub message. */
function raiseTeamAlert(changes: Record<string, unknown> = {}): RaisedAlert {
  const timestamp = new Date().toISOString().replace('Z', '456+00:00');
  const alertId = `alt-gw-${crypto.randomBytes(6).toString('hex')}`;
  const hierarchy = {
    org_id: SEED_ORG_ID,
    bu_id: SEED_BU_IDS.platform,
    team_id: SEED_TEAM_IDS.paymentsCore,
    user_id: SEED_USER_IDS.alex,
    user_email: 'alex.chen@example.com',
  };
  const copy: BudgetAlertEvent = {
    alertId,
    eventTs: timestamp,
    scopeType: 'team_monthly',
    scopeId: SEED_TEAM_IDS.paymentsCore,
    scopeName: SEED_TEAM_IDS.paymentsCore,
    thresholdPct: 85,
    actualPct: 86,
    spendUsd: 8600,
    effectiveLimitUsd: 10_000,
    requestedModel: 'gemini-4-argon',
    actionTaken: 'NOTIFY',
    userEmail: hierarchy.user_email,
    acknowledged: false,
  };
  return {
    copy,
    message: {
      event_type: 'BUDGET_THRESHOLD_CROSSED',
      timestamp,
      scope: 'team_monthly',
      threshold_pct: 85,
      actualPct: 86.0,
      actionTaken: 'NOTIFY',
      spendUsd: 8600.0,
      effectiveLimitUsd: 10_000.0,
      hierarchy,
      requested_model: 'gemini-4-argon',
      topup_url: `${PORTAL_URL}/?tab=portal`,
      alertEmailRecipients: ['left-the-company@example.com'],
      alertId,
      scopeId: SEED_TEAM_IDS.paymentsCore,
      scopeName: SEED_TEAM_IDS.paymentsCore,
      deliveredChannels: [],
      ...changes,
    },
  };
}

/**
 * Sends a Pub/Sub push the way the gateway passes it on when Google IAP is in front. IAP takes the
 * gateway's own token out of `Authorization` and names the gateway in a header instead.
 */
async function pushAlert(
  app: BuiltApp,
  message: Record<string, unknown>,
  options: {
    token?: string;
    authorization?: string;
    relaySecret?: string;
    query?: string;
    publishTime?: string;
  } = {},
) {
  return app.app.inject({
    method: 'POST',
    url: `/api/v1/internal/alerts/ingest${options.query ?? ''}`,
    headers: {
      'x-goog-authenticated-user-email': `accounts.google.com:${GATEWAY_ACCOUNT}`,
      ...(options.authorization ? { authorization: options.authorization } : {}),
      ...(options.relaySecret ? { 'x-agy-relay-secret': options.relaySecret } : {}),
      ...(options.token === '' ? {} : { [RELAYED_BEARER]: options.token ?? (await signPushToken()) }),
    },
    payload: {
      message: {
        data: Buffer.from(JSON.stringify(message)).toString('base64'),
        messageId: crypto.randomUUID(),
        publishTime: options.publishTime ?? new Date().toISOString(),
      },
      subscription: 'projects/example-project/subscriptions/budget-alerts',
    },
  });
}

function usePubSubPush(): void {
  configure({
    PUBSUB_PUSH_AUDIENCE: GATEWAY_URL,
    PUBSUB_PUSH_SERVICE_ACCOUNT_EMAIL: PUSH_ACCOUNT,
  });
}

/** Answers every outgoing HTTPS call with 200 and records it, so no test reaches the internet. */
function recordWebhooks(): string[] {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    calls.push(new URL(input instanceof Request ? input.url : String(input)).hostname);
    return new Response('ok', { status: 200 });
  });
  return calls;
}

// ---------------------------------------------------------------------------
// 1. Alert collection
// ---------------------------------------------------------------------------

describe('Collecting alerts from Pub/Sub', () => {
  it('emails a pushed alert when the customer signs in with Entra ID behind Google IAP', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    usePubSubPush();
    const webhooks = recordWebhooks();
    const app = await startAppBehindIap();
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com', 'team-lead@example.com'],
      updatedBy: 'test',
    });

    const { message } = raiseTeamAlert();
    const res = await pushAlert(app, message);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, principal: PUSH_ACCOUNT, deduplicated: false });
    expect(mail.mails).toHaveLength(1);
    expect(mail.mails[0].to).toEqual([
      'finops@example.com',
      'team-lead@example.com',
      'david.chen@acme-fin.internal',
    ]);
    const { subject, body } = readMail(mail.mails[0]);
    const team = (await app.services.repo.getTeam(SEED_TEAM_IDS.paymentsCore))!;
    expect(subject).toBe(`${team.name} has used 86% of the monthly budget`);
    expect(body).toContain('$8,600.00 of the $10,000.00 monthly budget');
    expect(body).toContain(`${PORTAL_URL}/inbox?item=budget:team:${SEED_TEAM_IDS.paymentsCore}`);
    expect(webhooks).toEqual([]);

    // Pub/Sub may deliver the same message again
    const again = await pushAlert(app, message);
    expect(again.json()).toMatchObject({ ok: true, deduplicated: true });
    expect(mail.mails).toHaveLength(1);
  });

  it('checks the token itself, whatever header it came in', async () => {
    usePubSubPush();
    const app = await startAppBehindIap();
    const { message } = raiseTeamAlert();
    // Genuine, but it is the gateway's own token and says nothing about who sent the alert
    const authorization = `Bearer ${await signPushToken({ email: GATEWAY_ACCOUNT, aud: PORTAL_URL })}`;
    const push = async (token: string) => {
      const res = await pushAlert(app, message, { token, authorization });
      return [res.statusCode, res.json().code ?? 'accepted'];
    };
    const [header, claims] = (await signPushToken()).split('.');

    expect(await push('')).toEqual([401, 'INVALID_OIDC_TOKEN']);
    expect((await pushAlert(app, message, { token: '' })).statusCode).toBe(401);
    expect(await push(await signPushToken({ aud: PORTAL_URL }))).toEqual([401, 'INVALID_OIDC_TOKEN']);
    expect(await push(await signPushToken({ iss: 'https://login.example.com' }))).toEqual([
      401,
      'INVALID_OIDC_TOKEN',
    ]);
    expect(await push(await signPushToken({}, forgedKey))).toEqual([401, 'INVALID_OIDC_TOKEN']);
    const lastHour = Math.floor(Date.now() / 1000) - 7200;
    expect(await push(await signPushToken({ iat: lastHour, exp: lastHour + 3600 }))).toEqual([
      401,
      'INVALID_OIDC_TOKEN',
    ]);
    expect(await push(new UnsecuredJWT(pushClaims()).encode())).toEqual([401, 'INVALID_OIDC_TOKEN']);
    const signedWithPublicKey = await new SignJWT(pushClaims())
      .setProtectedHeader({ alg: 'HS256', kid: 'key-1' })
      .sign(Buffer.from(googlePublicPem));
    expect(await push(signedWithPublicKey)).toEqual([401, 'INVALID_OIDC_TOKEN']);
    expect(await push(`${header}.${claims}.SIGNATURE_REMOVED_BY_GOOGLE`)).toEqual([
      401,
      'INVALID_OIDC_TOKEN',
    ]);
    expect(await push('not-a-token')).toEqual([401, 'UNAUTHORIZED_ALERT_INGEST']);

    expect(await push(await signPushToken({ email: GATEWAY_ACCOUNT }))).toEqual([
      403,
      'FORBIDDEN_PUBSUB_SA',
    ]);
    expect(await push(await signPushToken({ email_verified: false }))).toEqual([
      403,
      'FORBIDDEN_PUBSUB_SA',
    ]);

    const stored = await app.services.repo.listBudgetAlerts({ limit: 500 });
    expect(stored.alerts.map((alert) => alert.alertId)).not.toContain(message.alertId);
    expect(await push(await signPushToken())).toEqual([200, 'accepted']);
  });

  it('accepts the token in Authorization when nothing sits in between', async () => {
    usePubSubPush();
    const app = await startApp();
    const { message } = raiseTeamAlert();
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/internal/alerts/ingest',
      headers: { authorization: `Bearer ${await signPushToken()}` },
      payload: { message: { data: Buffer.from(JSON.stringify(message)).toString('base64') } },
    });
    expect(res.statusCode).toBe(200);
  });

  it('rejects a genuine Google token while no push account is set up', async () => {
    const app = await startAppBehindIap();
    const res = await pushAlert(app, raiseTeamAlert().message);
    expect([res.statusCode, res.json().code]).toEqual([401, 'PUBSUB_PUSH_NOT_CONFIGURED']);
  });

  it('asks Pub/Sub to try again while the signing keys cannot be loaded', async () => {
    usePubSubPush();
    const app = await startAppBehindIap();
    setGoogleKeySetForTests(async () => {
      throw new TypeError('fetch failed');
    });
    const res = await pushAlert(app, raiseTeamAlert().message);
    expect([res.statusCode, res.json().code]).toEqual([503, 'GOOGLE_KEYS_UNAVAILABLE']);
  });

  it('accepts the installation token when Cloud Run has removed the signature', async () => {
    configure({ PUBSUB_PUSH_TOKEN: 'shared-token-of-this-installation' });
    usePubSubPush();
    const app = await startAppBehindIap();
    const { message } = raiseTeamAlert();
    const [header, claims] = (await signPushToken()).split('.');
    const token = `${header}.${claims}.SIGNATURE_REMOVED_BY_GOOGLE`;

    const queryRejected = await pushAlert(app, message, {
      token,
      query: '?token=shared-token-of-this-installation',
    });
    expect([queryRejected.statusCode, queryRejected.json().code]).toEqual([
      401,
      'QUERY_TOKEN_NOT_ALLOWED',
    ]);
    const wrong = await pushAlert(app, message, { token, relaySecret: 'guess' });
    expect(wrong.statusCode).toBe(401);
    const right = await pushAlert(app, message, {
      token,
      relaySecret: 'shared-token-of-this-installation',
    });
    expect(right.statusCode).toBe(200);
  });

  it('does not send again to a channel the gateway already reached', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    usePubSubPush();
    const webhooks = recordWebhooks();
    const app = await startAppBehindIap();
    await app.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/example',
      teamsWebhookUrl: 'https://example.webhook.office.com/webhookb2/example',
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });

    await pushAlert(app, raiseTeamAlert({ deliveredChannels: ['slack'] }).message);
    expect(webhooks).toEqual(['example.webhook.office.com']);
    expect(mail.mails).toHaveLength(1);

    await pushAlert(app, raiseTeamAlert({ deliveredChannels: ['slack', 'teams', 'email'] }).message);
    expect(webhooks).toHaveLength(1);
    expect(mail.mails).toHaveLength(1);
  });

  it('stores an alert that waited for days, but does not send old news', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    usePubSubPush();
    const app = await startAppBehindIap();
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const publishedAgo = (ms: number) => ({
      publishTime: new Date(Date.now() - ms).toISOString(),
    });

    const old = await pushAlert(app, raiseTeamAlert().message, publishedAgo(3 * DAY_MS));
    expect(old.json()).toMatchObject({ ok: true, deduplicated: false, dispatch: null });
    expect(mail.mails).toHaveLength(0);

    await pushAlert(app, raiseTeamAlert().message, publishedAgo(2 * HOUR_MS));
    expect(mail.mails).toHaveLength(1);
  });

  it('describes a burst of spend in one hour', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    usePubSubPush();
    const app = await startAppBehindIap();
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const { message } = raiseTeamAlert({
      event_type: 'HOURLY_RUNAWAY_BURST',
      alertType: 'hourly_runaway',
      scope: 'hourly_runaway',
      threshold_pct: undefined,
      hour_bucket: '2026122209',
      hourly_spend_usd: 42.5,
      runaway_threshold_usd: 15,
      spendUsd: 42.5,
      effectiveLimitUsd: 15,
      scopeId: SEED_USER_IDS.alex,
    });
    const res = await pushAlert(app, message);
    expect(res.json().anomaly).toMatchObject({ anomalyType: 'hourly_runaway', observedUsd: 42.5 });
    expect(mail.mails).toHaveLength(1);
    const user = (await app.services.repo.getUser(SEED_USER_IDS.alex))!;
    expect(readMail(mail.mails[0]).subject).toBe(
      `${user.displayName} (${user.email}) spent $42.50 in one hour`,
    );
  });
});

describe('The alert list', () => {
  const readList = async (app: BuiltApp, cookie: string) => {
    const res = await app.app.inject({ url: '/api/v1/logs/alerts?limit=100', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    return res.json().alerts as BudgetAlertEvent[];
  };

  it('shows an alert once and clears both copies when someone acknowledges it', async () => {
    usePubSubPush();
    const redis = createAlertRedis();
    const app = await startApp({}, redis);
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const { copy, message } = raiseTeamAlert();
    redis.raise(copy);

    const matching = async () =>
      (await readList(app, cookie)).filter((alert) => alert.alertId === copy.alertId);
    expect(await matching()).toHaveLength(1);
    expect((await pushAlert(app, message)).statusCode).toBe(200);
    expect(await matching()).toHaveLength(1);

    const ack = await app.app.inject({
      method: 'POST',
      url: `/api/v1/logs/alerts/${copy.alertId}/ack`,
      headers: { cookie },
    });
    expect(ack.statusCode).toBe(200);
    expect(await matching()).toMatchObject([{ acknowledged: true }]);
    expect(redis.acknowledged()).toContain(copy.alertId);
    const { alerts } = await app.services.repo.listBudgetAlerts({ limit: 500 });
    expect(alerts.find((alert) => alert.alertId === copy.alertId)?.acknowledged).toBe(true);
  });

  it('clears both copies with "acknowledge all"', async () => {
    usePubSubPush();
    const redis = createAlertRedis();
    const app = await startApp({}, redis);
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const { copy, message } = raiseTeamAlert();
    redis.raise(copy);
    await pushAlert(app, message);

    await app.app.inject({ method: 'POST', url: '/api/v1/logs/alerts/ack-all', headers: { cookie } });
    expect((await readList(app, cookie)).filter((alert) => !alert.acknowledged)).toEqual([]);
    expect(redis.acknowledged()).toContain(copy.alertId);
    const open = await app.services.repo.listBudgetAlerts({ limit: 500, acknowledged: false });
    expect(open.alerts).toEqual([]);
  });

  it('keeps an alert acknowledged when it was collected later', async () => {
    usePubSubPush();
    const redis = createAlertRedis();
    const app = await startApp({}, redis);
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const { copy, message } = raiseTeamAlert();
    redis.raise(copy);
    await app.app.inject({
      method: 'POST',
      url: `/api/v1/logs/alerts/${copy.alertId}/ack`,
      headers: { cookie },
    });

    await pushAlert(app, message);
    const { alerts } = await app.services.repo.listBudgetAlerts({ limit: 500 });
    expect(alerts.find((alert) => alert.alertId === copy.alertId)?.acknowledged).toBe(true);
  });

  it('matches a message from an older gateway, which carried no id and no channels', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    usePubSubPush();
    const webhooks = recordWebhooks();
    const redis = createAlertRedis();
    const app = await startApp({}, redis);
    await app.services.repo.upsertOpsSettings({
      slackWebhookUrl: 'https://hooks.slack.com/services/T00/B00/example',
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const { copy, message } = raiseTeamAlert({
      alertId: undefined,
      scopeId: undefined,
      scopeName: undefined,
      deliveredChannels: undefined,
    });
    redis.raise(copy);
    const before = (await readList(app, cookie)).length;

    expect((await pushAlert(app, message)).json().alert.alertId).toBe(copy.alertId);
    expect(await readList(app, cookie)).toHaveLength(before);
    // That gateway had posted to Slack itself. Only the email was missing.
    expect(webhooks).toEqual([]);
    expect(mail.mails).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Email, capabilities and SCIM
// ---------------------------------------------------------------------------

function hasOpenSsl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function createCertificate(): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mail-cert-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(dir, name));
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2'],
      ...['-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
      ...['-keyout', key, '-out', cert],
    ],
    { stdio: 'ignore' },
  );
  return { key: fs.readFileSync(key, 'utf8'), cert: fs.readFileSync(cert, 'utf8') };
}

describe('Test email', () => {
  const send = async (app: BuiltApp, userId: string = SEED_USER_IDS.priya) => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ops/test-email',
      headers: { cookie: await cookieFor(app, userId) },
      payload: {},
    });
    return { statusCode: res.statusCode, result: res.json() as TestEmailResponse };
  };
  const saveRecipients = (app: BuiltApp, ...alertEmailRecipients: string[]) =>
    app.services.repo.upsertOpsSettings({ alertEmailRecipients, updatedBy: 'test' });

  it('sends a real message to every saved recipient', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com', 'team-lead@example.com');

    const { statusCode, result } = await send(app);
    expect(statusCode).toBe(200);
    expect(result).toEqual({
      ok: true,
      transport: 'smtp',
      recipients: ['finops@example.com', 'team-lead@example.com'],
      message:
        'The mail server accepted the test for 2 recipients. It can take a few minutes to arrive.',
    });
    expect(mail.mails).toHaveLength(1);
    expect(mail.mails[0]).toMatchObject({
      from: 'budget-alerts@example.com',
      to: ['finops@example.com', 'team-lead@example.com'],
    });
    expect(readMail(mail.mails[0]).body).toContain(PORTAL_URL);

    const { events } = await app.services.repo.listAdminAuditEvents({ action: 'ops.test_email' });
    expect(events).toHaveLength(1);
  });

  it('says so when email is not set up', async () => {
    const webhooks = recordWebhooks();
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com');
    const { result } = await send(app);
    expect(result).toMatchObject({ ok: false, transport: 'none', recipients: [] });
    expect(result.message).toMatch(/^Email is not set up yet\./);
    expect(webhooks).toEqual([]);
  });

  it('says so when no recipient is saved', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const app = await startApp();
    await saveRecipients(app);
    const { result } = await send(app);
    expect(result).toMatchObject({ ok: false, transport: 'smtp', recipients: [] });
    expect(result.message).toMatch(/^No recipients are saved yet\./);
    expect(mail.commands).toEqual([]);
  });

  it('reports the recipient that the mail server refused, and still reaches the others', async () => {
    const mail = await startSmtpServer({ refuse: ['left-the-company@example.com'] });
    useMailServer(mail.port);
    const app = await startApp();
    await saveRecipients(app, 'left-the-company@example.com', 'finops@example.com');
    const { result } = await send(app);
    expect(result).toMatchObject({ ok: false, recipients: ['finops@example.com'] });
    expect(result.message).toBe(
      'The mail server accepted the test for 1 of 2 recipients. It refused left-the-company@example.com (550 5.1.1 The email account does not exist).',
    );
    expect(mail.mails[0].to).toEqual(['finops@example.com']);
  });

  it('reports a server that cannot be reached', async () => {
    const closed = net.createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));
    useMailServer(port);
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com');
    const { result } = await send(app);
    expect(result).toMatchObject({ ok: false, transport: 'smtp', recipients: [] });
    expect(result.message).toBe(
      `The test email was not sent. Could not connect to 127.0.0.1 on port ${port}.`,
    );
  });

  it('points at the port when the server does not encrypt from the start', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port, { SMTP_SECURE: 'true' });
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com');
    const { result } = await send(app);
    expect(result.ok).toBe(false);
    expect(result.message).toBe(
      `The test email was not sent. The encrypted connection to 127.0.0.1 on port ${mail.port} failed. Check the port: 465 is for encryption from the start, 587 for everything else.`,
    );
  });

  it('reports a server that never answers', async () => {
    const port = await listen(net.createServer(() => {}));
    await expect(
      sendSmtpMail(
        { host: '127.0.0.1', port, secure: false, from: 'a@example.com', timeoutMs: 200 },
        { to: ['b@example.com'], subject: 'Test', text: 'Test' },
      ),
    ).rejects.toThrow('The mail server did not answer in time');
  });

  it('is only for organization admins', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com');
    expect((await send(app, SEED_USER_IDS.elena)).statusCode).toBe(403);
    expect((await send(app, SEED_USER_IDS.alex)).statusCode).toBe(403);
    expect(mail.commands).toEqual([]);
  });

  it('uses the email webhook when there is one', async () => {
    configure({ ALERT_EMAIL_WEBHOOK_URL: 'https://mail.example.com/send' });
    const app = await startApp();
    await saveRecipients(app, 'finops@example.com');
    let status = 200;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status }));
    expect((await send(app)).result).toMatchObject({ ok: true, transport: 'webhook' });
    status = 502;
    const { result } = await send(app);
    expect(result).toMatchObject({ ok: false, transport: 'webhook', recipients: [] });
    expect(result.message).toBe(
      'The test email was not sent. The email service answered with an error (HTTP 502).',
    );
  });

  describe.skipIf(!hasOpenSsl())('over an encrypted connection', () => {
    const login = { user: 'budget-alerts@example.com', pass: 'app password ผ่าน' };

    it.each(['PLAIN LOGIN', 'LOGIN'])('signs in with %s after switching to TLS', async (methods) => {
      const mail = await startSmtpServer({
        certificate: createCertificate(),
        login: { ...login, methods },
      });
      useMailServer(mail.port, {
        SMTP_HOST: 'localhost',
        SMTP_USER: login.user,
        SMTP_PASS: login.pass,
        SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
      });
      const app = await startApp();
      await saveRecipients(app, 'finops@example.com');
      expect((await send(app)).result.ok).toBe(true);
      expect(mail.mails).toMatchObject([{ encrypted: true, signedInAs: login.user }]);
      const [beforeTls] = mail.commands.join('\n').split('STARTTLS');
      expect(beforeTls).not.toContain('AUTH');
    });

    it('reports a wrong password', async () => {
      const mail = await startSmtpServer({ certificate: createCertificate(), login });
      useMailServer(mail.port, {
        SMTP_HOST: 'localhost',
        SMTP_USER: login.user,
        SMTP_PASS: 'wrong',
        SMTP_TLS_REJECT_UNAUTHORIZED: 'false',
      });
      const app = await startApp();
      await saveRecipients(app, 'finops@example.com');
      const { result } = await send(app);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('did not accept the user name or password');
      expect(mail.mails).toEqual([]);
    });

    it('uses a company relay that has a self-made certificate and needs no password', async () => {
      const mail = await startSmtpServer({ certificate: createCertificate() });
      useMailServer(mail.port, { SMTP_HOST: 'localhost' });
      const app = await startApp();
      await saveRecipients(app, 'finops@example.com');
      // Self-signed TLS certificates are rejected by default even when SMTP auth is absent.
      const rejected = (await send(app)).result;
      expect(rejected.ok).toBe(false);
      expect(rejected.message).toContain('The security certificate of localhost is not trusted');
      expect(mail.mails).toEqual([]);

      // Explicit non-production opt-out allows connecting to a self-signed internal relay.
      useMailServer(mail.port, { SMTP_HOST: 'localhost', SMTP_TLS_REJECT_UNAUTHORIZED: 'false' });
      expect((await send(app)).result.ok).toBe(true);
      expect(mail.mails).toMatchObject([{ encrypted: true, signedInAs: null }]);
    });

    it('sends no password to a server whose certificate is not trusted', async () => {
      const mail = await startSmtpServer({ certificate: createCertificate(), login });
      useMailServer(mail.port, {
        SMTP_HOST: 'localhost',
        SMTP_USER: login.user,
        SMTP_PASS: login.pass,
      });
      const app = await startApp();
      await saveRecipients(app, 'finops@example.com');
      const { result } = await send(app);
      expect(result.ok).toBe(false);
      expect(result.message).toContain('The security certificate of localhost is not trusted');
      expect(mail.commands.join('\n')).not.toContain('AUTH');
      expect(mail.mails).toEqual([]);
    });
  });

  it('delivers Thai text and lines that start with a dot unchanged', async () => {
    const mail = await startSmtpServer();
    const config = { host: '127.0.0.1', port: mail.port, secure: false, from: 'a@example.com' };
    const subject = 'ทีมชำระเงินใช้งบประมาณรายเดือนไปแล้ว 86% ของวงเงินทั้งหมดที่ได้รับ';
    await sendSmtpMail(config, { to: ['b@example.com'], subject, text: 'ใช้ไปแล้ว $8,600.00' });
    await sendSmtpMail(config, {
      to: ['b@example.com'],
      subject: 'Two\r\nBcc: someone@example.com',
      text: 'First\n.\n..Second',
    });

    const [thai, dots] = mail.mails.map(readMail);
    expect(thai).toMatchObject({ subject, body: 'ใช้ไปแล้ว $8,600.00' });
    expect(thai.headers.split('\r\n').every((line) => /^[\x20-\x7e]{0,998}$/.test(line))).toBe(true);
    expect(dots.body).toBe('First\r\n.\r\n..Second');
    expect(dots.subject).toBe('Two Bcc: someone@example.com');
    expect(dots.headers).not.toMatch(/^Bcc:/m);
  });
});

describe('Capabilities', () => {
  const read = async (app: BuiltApp) => {
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const res = await app.app.inject({
      url: '/api/v1/ops/capabilities',
      headers: { cookie },
    });
    const { emailTransport, iapProtected, scimBaseUrl } = res.json() as OpsCapabilities;
    return { emailTransport, iapProtected, scimBaseUrl };
  };

  it('gives the Control Plane address when nothing sits in front of it', async () => {
    expect(await read(await startApp())).toEqual({
      emailTransport: 'none',
      iapProtected: false,
      scimBaseUrl: `${PORTAL_URL}/scim/v2`,
    });
  });

  it('gives no address on a private network, because nothing outside can reach it', async () => {
    configure({ CONTROL_PLANE_INTERNAL_ONLY: 'true' });
    expect((await read(await startApp())).scimBaseUrl).toBeNull();
  });

  it('gives no address behind Google IAP while the gateway does not pass SCIM on', async () => {
    useMailServer(25);
    expect(await read(await startAppBehindIap())).toEqual({
      emailTransport: 'smtp',
      iapProtected: true,
      scimBaseUrl: null,
    });
  });

  it('gives the gateway address when the gateway passes SCIM on', async () => {
    configure({
      SCIM_RELAY_ENABLED: 'true',
      ALERT_EMAIL_WEBHOOK_URL: 'https://mail.example.com/send',
    });
    expect(await read(await startAppBehindIap())).toEqual({
      emailTransport: 'webhook',
      iapProtected: true,
      scimBaseUrl: `${GATEWAY_URL}/scim/v2`,
    });
  });
});

describe('SCIM through the gateway', () => {
  it('hands out a token together with an address that an identity provider can really reach', async () => {
    const rotate = async (app: BuiltApp) => {
      const { repo } = app.services;
      const source =
        (await repo.listIdpSources())[0] ??
        (await repo.createIdpSource({ name: 'Entra ID', provider: 'entra_id', isPrimary: true }));
      const res = await app.app.inject({
        method: 'POST',
        url: `/api/v1/identity/sources/${source.sourceId}/scim-token`,
        headers: { cookie: await cookieFor(app, SEED_USER_IDS.priya) },
        payload: {},
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json() as { token: string; scimBaseUrl: string | null };
    };
    const blocked = await rotate(await startAppBehindIap());
    expect(blocked.token).toMatch(/^scim_agy_/);
    expect(blocked.scimBaseUrl).toBeNull();
    await built!.app.close();

    configure({ SCIM_RELAY_ENABLED: 'true' });
    expect((await rotate(await startAppBehindIap())).scimBaseUrl).toBe(`${GATEWAY_URL}/scim/v2`);
  });

  it('creates, disables and enables a person with the token from the relayed header', async () => {
    configure({ SCIM_RELAY_ENABLED: 'true' });
    const redis = createAlertRedis();
    const app = await startAppBehindIap(redis);
    const { repo } = app.services;
    const source =
      (await repo.listIdpSources())[0] ??
      (await repo.createIdpSource({ name: 'Entra ID', provider: 'entra_id', isPrimary: true }));
    await repo.updateIdpSource(source.sourceId, {
      enabled: true,
      scimEnabled: true,
      defaultTeamId: SEED_TEAM_IDS.paymentsCore,
      allowedDomains: [],
    });
    const scimToken = 'scim_agy_0123456789abcdef0123456789abcdef';
    await repo.setIdpSourceScimTokenHash(
      source.sourceId,
      crypto.createHash('sha256').update(scimToken).digest('hex'),
    );

    const call = async (method: 'POST' | 'PATCH', url: string, token: string, payload: object) =>
      app.app.inject({
        method,
        url,
        headers: {
          authorization: `Bearer ${await signPushToken({ email: GATEWAY_ACCOUNT, aud: PORTAL_URL })}`,
          'x-goog-authenticated-user-email': `accounts.google.com:${GATEWAY_ACCOUNT}`,
          'x-forwarded-host': 'gateway.example.com',
          'x-forwarded-proto': 'https',
          'content-type': 'application/scim+json',
          [RELAYED_BEARER]: token,
        },
        payload,
      });
    const person = { userName: 'new.person@example.com', displayName: 'New Person', active: true };

    const wrong = await call('POST', '/scim/v2/Users', 'scim_agy_guess', person);
    expect(wrong.statusCode).toBe(401);
    expect(await repo.getUserByEmail(person.userName)).toBeNull();

    const created = await call('POST', '/scim/v2/Users', scimToken, person);
    expect(created.statusCode).toBe(201);
    const { id, meta } = created.json();
    expect(meta.location).toBe(`${GATEWAY_URL}/scim/v2/Users/${id}`);
    expect((await repo.getUser(id))?.status).toBe('active');

    const disabled = await call('PATCH', `/scim/v2/Users/${id}`, scimToken, {
      Operations: [{ op: 'replace', path: 'active', value: false }],
    });
    expect(disabled.statusCode).toBe(200);
    expect((await repo.getUser(id))?.status).toBe('offboarded');
    expect(redis.values.get(`agy:revoked:user:${id}`)).toBe('1');

    // The block normally lasts an hour. Someone who is enabled again must not wait for that.
    const enabled = await call('PATCH', `/scim/v2/Users/${id}`, scimToken, {
      Operations: [{ op: 'replace', path: 'active', value: true }],
    });
    expect(enabled.statusCode).toBe(200);
    expect((await repo.getUser(id))?.status).toBe('active');
    expect(redis.values.has(`agy:revoked:user:${id}`)).toBe(false);
    expect(JSON.parse(redis.values.get(`agy:user_id:${id}`)!)).toMatchObject({ status: 'active' });
  });

  it('lets people back in at once when an administrator restores them', async () => {
    const redis = createAlertRedis();
    const app = await startAppBehindIap(redis);
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const userId = SEED_USER_IDS.alex;
    const block = `agy:revoked:user:${userId}`;
    const status = async () => (await app.services.repo.getUser(userId))?.status;
    const change = async (method: 'PATCH' | 'POST', url: string, payload: object) => {
      const res = await app.app.inject({ method, url, headers: { cookie }, payload });
      expect(res.statusCode, res.body).toBe(200);
    };
    const one = (next: string) =>
      change('PATCH', `/api/v1/hierarchy/users/${userId}`, { status: next });
    const many = (next: string) =>
      change('POST', '/api/v1/hierarchy/users/bulk-assign', {
        userIds: [userId],
        targetStatus: next,
      });

    for (const set of [one, many]) {
      await set('suspended');
      expect(await status()).toBe('suspended');
      expect(redis.values.get(block)).toBe('1');
      await set('active');
      expect(await status()).toBe('active');
      expect(redis.values.has(block)).toBe(false);
    }

    // Any other change to a blocked person leaves the block alone.
    await one('suspended');
    await change('PATCH', `/api/v1/hierarchy/users/${userId}`, { displayName: 'Alex R.' });
    expect(redis.values.get(block)).toBe('1');
  });
});

// ---------------------------------------------------------------------------
// 3. Checks that run by themselves
// ---------------------------------------------------------------------------

async function createPerson(repo: SqliteControlPlaneRepository | MaintenanceServices['repo']) {
  const org = await repo.createOrganization({ name: 'Example Company' });
  const bu = await repo.createBusinessUnit({ orgId: org.orgId, name: 'Engineering' });
  const team = await repo.createTeam({
    orgId: org.orgId,
    buId: bu.buId,
    name: 'Payments',
    managerEmail: 'team-lead@example.com',
  });
  return repo.createUser({
    email: 'dana@example.com',
    displayName: 'Dana Lee',
    orgId: org.orgId,
    buId: bu.buId,
    teamId: team.teamId,
    role: 'developer',
    status: 'active',
    idpProvider: 'standalone_local',
    idpSubject: 'local:dana',
  });
}

function spend(user: User, at: Date, usd: number): FinOpsEvent {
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
    requestedModel: 'gemini-4-argon',
    servedModel: 'gemini-4-argon',
    provider: 'google',
    budgetAction: 'ALLOW',
    triggeredScope: null,
    wasDowngraded: false,
    inputTokens: 1000,
    cachedInputTokens: 0,
    outputTokens: 100,
    thinkingTokens: 0,
    costMicroUsd: Math.round(usd * 1_000_000),
    estimatedUsd: usd,
    cacheSavingsUsd: 0,
    latencyMs: 900,
    httpStatus: 200,
  };
}

/** A database file, so a test can look at what is stored instead of what the app makes of it. */
function createDatabaseFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-maintenance-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'control-plane.db');
  return {
    dir,
    file,
    exec: (sql: string) => {
      const db = new DatabaseSync(file);
      db.exec(sql);
      db.close();
    },
    /** How many approved top-ups are still marked as running, and how many are closed. */
    topUps: () => {
      const db = new DatabaseSync(file, { readOnly: true });
      const count = (status: string) =>
        Number(
          db.prepare('SELECT COUNT(*) AS n FROM topup_requests WHERE status = ?').get(status)?.n,
        );
      const result = { approved: count('approved'), expired: count('expired') };
      db.close();
      return result;
    },
  };
}

const outcome = (run: MaintenanceRun) =>
  Object.fromEntries(run.tasks.map((task) => [task.id, task.ok ? task.count : 'failed']));

describe('Scheduled checks', () => {
  /** An empty installation with one person who spends about $20 on every weekday. */
  async function startWithNormalSpend(today: string) {
    const app = await startApp({ seedMode: 'none' });
    const user = await createPerson(app.services.repo);
    const at = (day: number, hour = 9) =>
      new Date(Date.parse(`${today}T00:00:00Z`) + day * DAY_MS + hour * HOUR_MS);
    for (let day = -28; day < 0; day += 1) {
      if ([0, 6].includes(at(day).getUTCDay())) continue;
      await app.services.repo.insertFinOpsEvent(spend(user, at(day), 20 + (Math.abs(day) % 3)));
    }
    return { app, user, at };
  }

  it('sends one message while a rise lasts, not one an hour and not one per level', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const { app, user, at } = await startWithNormalSpend('2026-12-16'); // a Wednesday
    const { repo } = app.services;
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const runDay = async (day: number, usdPerHour: number) => {
      for (let hour = 8; hour < 20; hour += 1) {
        await repo.insertFinOpsEvent(spend(user, at(day, hour), usdPerHour));
        const run = await runMaintenance(app.services, { now: at(day, hour + 0.5) });
        expect(run.ok).toBe(true);
      }
    };

    await runDay(0, 80);
    // The company, the unit and the team are only higher because of this one person
    expect(mail.mails).toHaveLength(1);
    const wednesday = readMail(mail.mails[0]);
    expect(wednesday.subject).toBe(
      'Unusual spend: Dana Lee (dana@example.com) spent $80.00 on 16 December 2026',
    );
    expect(wednesday.body).toContain('A normal weekday is about $21.00, so this is 3.8 times as much.');
    expect(wednesday.body).toContain(
      'Also higher than normal that day: Payments (team), Engineering (business unit), Example Company (organization).',
    );
    expect(await repo.listFinOpsAnomalies({ limit: 100 })).toHaveLength(4);

    // The console keeps the amount up to date without another message
    const [person] = await repo.listFinOpsAnomalies({ scopeType: 'user', limit: 10 });
    expect(person.observedUsd).toBe(960);

    // The rise carries on over the next day
    await runDay(1, 80);
    expect(mail.mails).toHaveLength(1);

    // Someone looked into it and closed it, so the next rise is news again
    for (const anomaly of await repo.listFinOpsAnomalies({ limit: 100 })) {
      await repo.updateFinOpsAnomalyStatus(anomaly.anomalyId, 'resolved', 'admin@example.com');
    }
    await runDay(2, 80);
    expect(mail.mails).toHaveLength(2);
    expect(readMail(mail.mails[1]).subject).toContain('18 December 2026');
  });

  describe('with several people', () => {
    /** Six people in two teams who each spend about $20 on every weekday. */
    async function startWithTeams() {
      const mail = await startSmtpServer();
      useMailServer(mail.port);
      const { app, user, at } = await startWithNormalSpend('2026-12-16');
      const { repo } = app.services;
      await repo.upsertOpsSettings({
        alertEmailRecipients: ['finops@example.com'],
        updatedBy: 'test',
      });
      const search = await repo.createTeam({
        orgId: user.orgId,
        buId: user.buId,
        name: 'Search',
        managerEmail: 'team-lead@example.com',
      });
      const people = [user];
      for (const [name, teamId] of [
        ['Ari', user.teamId],
        ['Bo', user.teamId],
        ['Cy', search.teamId],
        ['Eve', search.teamId],
        ['Fay', search.teamId],
      ]) {
        const person = await repo.createUser({
          email: `${name.toLowerCase()}@example.com`,
          displayName: name,
          orgId: user.orgId,
          buId: user.buId,
          teamId,
          role: 'developer',
          status: 'active',
          idpProvider: 'standalone_local',
          idpSubject: `local:${name}`,
        });
        people.push(person);
        for (let day = -28; day < 0; day += 1) {
          if ([0, 6].includes(at(day).getUTCDay())) continue;
          await repo.insertFinOpsEvent(spend(person, at(day), 20 + (Math.abs(day) % 3)));
        }
      }
      const byName = new Map(people.map((person) => [person.displayName, person]));
      return {
        mail,
        at,
        spendOf: (name: string, hour: number, usd: number) =>
          repo.insertFinOpsEvent(spend(byName.get(name)!, at(0, hour), usd)),
        check: async (hour: number) => {
          const before = mail.mails.length;
          expect((await runMaintenance(app.services, { now: at(0, hour) })).ok).toBe(true);
          return mail.mails.slice(before).map(readMail);
        },
      };
    }

    it('stays quiet when the team crosses its own level hours after the person', async () => {
      const { spendOf, check } = await startWithTeams();
      await spendOf('Dana Lee', 9, 75);
      const first = await check(10);
      expect(first.map((message) => message.subject)).toEqual([
        'Unusual spend: Dana Lee (dana@example.com) spent $75.00 on 16 December 2026',
      ]);
      expect(first[0].body).not.toContain('Also higher');
      await spendOf('Dana Lee', 11, 400);
      expect(await check(12)).toEqual([]);
    });

    it('reports a second person who starts later as news of its own', async () => {
      const { spendOf, check } = await startWithTeams();
      await spendOf('Dana Lee', 9, 500);
      expect(await check(10)).toHaveLength(1);
      await spendOf('Eve', 11, 400);
      const [later, ...rest] = await check(12);
      expect(rest).toEqual([]);
      expect(later.subject).toContain('Eve (eve@example.com) spent $400.00');
      expect(later.body).not.toContain('Dana');
      expect(await check(13)).toEqual([]);
    });

    it('puts everything found at the same time in one message about the group', async () => {
      const { spendOf, check } = await startWithTeams();
      await spendOf('Dana Lee', 9, 500);
      await spendOf('Eve', 9, 400);
      const messages = await check(10);
      expect(messages).toHaveLength(1);
      expect(messages[0].subject).toBe(
        'Unusual spend: Engineering (business unit) spent $900.00 on 16 December 2026',
      );
      const lines = messages[0].body.split(/\r?\n/);
      const from = lines.indexOf('Where it comes from:');
      expect(lines[from + 1]).toMatch(/^- Dana Lee \(dana@example\.com\) spent \$500\.00/);
      expect(lines[from + 2]).toMatch(/^- Eve \(eve@example\.com\) spent \$400\.00/);
      expect(messages[0].body).toContain('Payments (team), Search (team), Example Company (organization)');
    });

    it('does not name everyone when a whole team spends more', async () => {
      const { spendOf, check } = await startWithTeams();
      // Each of the three is well above normal, and none of them is half of the rise
      for (const name of ['Cy', 'Eve', 'Fay']) await spendOf(name, 9, 80);
      const messages = await check(10);
      expect(messages).toHaveLength(1);
      expect(messages[0].subject).toContain('Search (team) spent $240.00');
      for (const name of ['Cy', 'Eve', 'Fay']) expect(messages[0].body).toContain(`- ${name} (`);
      for (const name of ['Dana Lee', 'Ari', 'Bo']) await spendOf(name, 11, 21);
      expect(await check(12)).toEqual([]);
    });
  });

  it("counts the organization's own days", async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const { app, user, at } = await startWithNormalSpend('2026-12-16');
    const { repo } = app.services;
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      defaultResetTimezone: 'Asia/Bangkok',
      updatedBy: 'test',
    });
    // 19:00 UTC on Tuesday is already Wednesday morning in Bangkok
    await repo.insertFinOpsEvent(spend(user, at(-1, 19), 400));
    expect((await runMaintenance(app.services, { now: at(-1, 20) })).ok).toBe(true);
    expect(mail.mails.map((message) => readMail(message).subject)).toEqual([
      'Unusual spend: Dana Lee (dana@example.com) spent $400.00 on 16 December 2026',
    ]);
  });

  it('does not send messages about the past when it runs for the first time', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const { app, user, at } = await startWithNormalSpend('2026-12-16');
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    await app.services.repo.insertFinOpsEvent(spend(user, at(-6), 500));
    const run = await runMaintenance(app.services, { now: at(0) });
    expect(outcome(run).spend_check).toBe(4);
    expect(mail.mails).toEqual([]);
  });

  it('records a broken mail server once, however many messages fail', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const mail = await startSmtpServer({ refuse: ['finops@example.com'] });
    useMailServer(mail.port);
    const { app, user, at } = await startWithNormalSpend('2026-12-16');
    const { repo } = app.services;
    await repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    for (const day of [0, 1, 2]) {
      await repo.insertFinOpsEvent(spend(user, at(day), 400));
      expect((await runMaintenance(app.services, { now: at(day, 10) })).ok).toBe(true);
      // Closed, so the next day is a new rise with its own message
      for (const anomaly of await repo.listFinOpsAnomalies({ limit: 100 })) {
        await repo.updateFinOpsAnomalyStatus(anomaly.anomalyId, 'resolved', 'admin@example.com');
      }
    }

    expect(mail.commands.filter((line) => line.startsWith('RCPT'))).toHaveLength(3);
    const { events } = await repo.listAdminAuditEvents({ action: 'alerts.email_state' });
    expect(events).toHaveLength(1);
    expect(events[0].summary).toContain('The mail server refused every recipient');
  });

  it('sends one message when two servers check at the same moment', async () => {
    const mail = await startSmtpServer();
    useMailServer(mail.port);
    const { app, user, at } = await startWithNormalSpend('2026-12-16');
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    await app.services.repo.insertFinOpsEvent(spend(user, at(0), 400));
    await Promise.all([
      runMaintenance(app.services, { now: at(0, 10) }),
      runMaintenance(app.services, { now: at(0, 10.001) }),
    ]);
    expect(mail.mails).toHaveLength(1);
  });

  async function addOldRecords(services: Pick<MaintenanceServices, 'repo'>, user: User) {
    const { repo } = services;
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
    for (const [auditId, eventTs] of [
      ['old', daysAgo(400)],
      ['recent', daysAgo(1)],
    ]) {
      await repo.insertSocAuditEvent({
        auditId: `${auditId}-${crypto.randomUUID()}`,
        requestId: crypto.randomUUID(),
        traceId: crypto.randomUUID(),
        eventTs,
        userEmail: user.email,
        buId: user.buId,
        teamId: user.teamId,
        servedModel: 'gemini-4-argon',
        modelArmorVerdict: 'PASS',
        detectedFindings: [],
        redactedPromptJson: '{}',
        redactedResponseText: '',
        clientIpHash: null,
      });
    }
    for (const expiresAt of [daysAgo(2), daysAgo(-2)]) {
      await repo.createTopUpRequest({
        requesterUserId: user.userId,
        scopeType: 'user',
        scopeId: user.userId,
        requestedUsd: 50,
        durationDays: 7,
        justification: 'Release week',
        status: 'approved',
        approverEmail: 'admin@example.com',
        decidedAt: daysAgo(9),
        expiresAt,
      });
    }
  }

  it('removes old prompt records and closes finished top-ups', async () => {
    const database = createDatabaseFile();
    const app = await startApp({ seedMode: 'none', sqlitePath: database.file });
    const { repo } = app.services;
    await addOldRecords(app.services, await createPerson(repo));
    expect(database.topUps()).toEqual({ approved: 2, expired: 0 });

    const run = await runMaintenance(app.services);
    expect(outcome(run)).toEqual({
      spend_check: 0,
      prompt_retention: 1,
      topup_expiry: 1,
      model_reconciliation: 0,
      personal_budget_digest: 0,
    });
    const { events } = await repo.listSocAuditEvents({ limit: 10 });
    expect(events.map((event) => event.auditId.split('-')[0])).toEqual(['recent']);
    expect(database.topUps()).toEqual({ approved: 1, expired: 1 });
  });

  it('carries on when one check fails, and says which one', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const database = createDatabaseFile();
    const app = await startApp({ seedMode: 'none', sqlitePath: database.file });
    const { repo } = app.services;
    await addOldRecords(app.services, await createPerson(repo));
    vi.spyOn(repo, 'listOrganizations').mockRejectedValue(new Error('usage data is not readable'));

    const run = await runMaintenance(app.services);
    expect(run.ok).toBe(false);
    expect(outcome(run)).toEqual({
      spend_check: 'failed',
      prompt_retention: 1,
      topup_expiry: 1,
      model_reconciliation: 0,
      personal_budget_digest: 0,
    });
    expect(database.topUps()).toEqual({ approved: 1, expired: 1 });
    expect(describeScheduledChecks(run)).toMatchObject({
      status: 'degraded',
      detail: expect.stringContaining('the check for unusual spend did not finish'),
    });
  });

  it('shows the last run of the job to the server through Redis', async () => {
    const redis = await startRedisServer();
    const app = await startApp({ seedMode: 'none' });
    const job = { ...app.services, config: { ...app.services.config, redisUrl: redis.url } };
    const server = { ...app.services, config: { ...app.services.config, redisUrl: redis.url } };

    expect(await getLastMaintenanceRun(server)).toBeNull();
    const run = await runMaintenance(job);
    expect(await getLastMaintenanceRun(server)).toEqual(run);
    // An hourly line in the audit log would bury the changes that people made
    const audit = await app.services.repo.listAdminAuditEvents({ action: 'maintenance.run' });
    expect(audit.events).toEqual([]);

    // The server leaves the work to the job while the job keeps running
    const at = (ms: number) => new Date(Date.parse(run.finishedAt) + ms);
    expect(await runMaintenanceIfDue(server, at(HOUR_MS / 2))).toEqual(run);
    const next = await runMaintenanceIfDue(server, at(HOUR_MS));
    expect(next.startedAt).toBe(at(HOUR_MS).toISOString());
  });

  it('keeps the record in the audit log when Redis is away', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = await startApp({ seedMode: 'none' });
    const offline = {
      ...app.services,
      config: { ...app.services.config, redisUrl: 'redis://127.0.0.1:1' },
    };
    const run = await runMaintenance(offline);
    expect(await getLastMaintenanceRun(offline)).toEqual(run);
  });

  it('runs inside the server, unless it is turned off', async () => {
    const app = await startApp({ seedMode: 'none' });
    const asServer = (nodeEnv: string) => ({
      ...app.services,
      config: { ...app.services.config, nodeEnv },
    });

    vi.useFakeTimers();
    startMaintenanceScheduler(asServer('test'));
    configure({ DISABLE_IN_PROCESS_MAINTENANCE: 'true' });
    startMaintenanceScheduler(asServer('production'));
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();

    delete process.env.DISABLE_IN_PROCESS_MAINTENANCE;
    const scheduler = startMaintenanceScheduler(asServer('production'), { pollIntervalMs: 1000 });
    try {
      await vi.waitFor(
        async () => expect(await getLastMaintenanceRun(app.services)).toMatchObject({ ok: true }),
        { timeout: 10_000, interval: 200 },
      );
    } finally {
      scheduler.stop();
    }
  });

  it('runs as a separate process and ends with an error code when a check failed', async () => {
    const database = createDatabaseFile();
    const withRepo = async <T>(use: (repo: SqliteControlPlaneRepository) => Promise<T>) => {
      const repo = new SqliteControlPlaneRepository(database.file);
      await repo.init();
      try {
        return await use(repo);
      } finally {
        await repo.close();
      }
    };
    const runJob = () =>
      new Promise<{ code: number; output: string }>((resolve) => {
        const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
        execFile(
          process.execPath,
          ['--import', 'tsx', 'src/maintenanceJob.ts'],
          {
            cwd: apiDir,
            env: {
              PATH: process.env.PATH,
              HOME: database.dir,
              NODE_ENV: 'production',
              SQLITE_PATH: database.file,
              SESSION_SECRET: 'test-maintenance-job-session-secret-01',
            },
          },
          (err, stdout, stderr) =>
            resolve({ code: err ? Number(err.code) : 0, output: `${stdout}${stderr}` }),
        );
      });

    const readResult = () =>
      withRepo(async (repo) => ({
        promptRecords: (await repo.listSocAuditEvents({ limit: 10 })).total,
        ok: (await getLastMaintenanceRun({ repo, config: { redisUrl: '' } as AppConfig }))?.ok,
      }));

    const person = await withRepo(createPerson);
    await withRepo((repo) => addOldRecords({ repo }, person));
    const first = await runJob();
    expect(first).toMatchObject({ code: 0, output: expect.stringContaining('maintenance_completed') });
    expect(await readResult()).toEqual({ promptRecords: 1, ok: true });
    expect(database.topUps()).toEqual({ approved: 1, expired: 1 });

    await withRepo((repo) => addOldRecords({ repo }, person));
    database.exec(
      `CREATE TRIGGER broken BEFORE UPDATE ON topup_requests
       BEGIN SELECT RAISE(ABORT, 'the disk is full'); END`,
    );
    const second = await runJob();
    expect(second.code).toBe(1);
    expect(second.output).toContain('the disk is full');
    expect(second.output).toContain('maintenance_failed');
    // The records past retention went, although closing the top-ups failed
    expect(await readResult()).toEqual({ promptRecords: 2, ok: false });
    expect(database.topUps()).toEqual({ approved: 3, expired: 1 });
  }, 90_000); // starts two processes, which is slow on a busy machine
});

describe('The list of spend anomalies', () => {
  it('counts all of them, gives any page, and lets the last one be closed', async () => {
    const app = await startAppBehindIap();
    const { repo } = app.services;
    const [org] = await repo.listOrganizations();
    const count = 505;
    for (let i = 0; i < count; i += 1) {
      await repo.upsertFinOpsAnomaly({
        anomalyId: `rise-${String(i).padStart(3, '0')}`,
        scopeType: 'org',
        scopeId: org.orgId,
        scopeName: org.name,
        anomalyType: 'daily_spike',
        severity: 'warning',
        observedUsd: 40,
        baselineUsd: 10,
        zScore: 4,
        status: 'open',
        detectedAt: new Date(Date.now() - i * 60_000).toISOString(),
      });
    }
    const cookie = await cookieFor(app, SEED_USER_IDS.priya);
    const list = async (query: string) => {
      const res = await app.app.inject({
        method: 'GET',
        url: `/api/v1/analytics/anomalies?${query}`,
        headers: { cookie },
      });
      expect(res.statusCode, res.body).toBe(200);
      return res.json() as { total: number; anomalies: Array<{ anomalyId: string }> };
    };
    for (const scope of ['', `&scopeType=org&scopeId=${org.orgId}`]) {
      const first = await list(`status=open&limit=10${scope}`);
      expect(first.total).toBe(count);
      expect(first.anomalies.map((a) => a.anomalyId)).toHaveLength(10);
      const last = await list(`status=open&limit=10&offset=500${scope}`);
      expect(last.total).toBe(count);
      expect(last.anomalies.map((a) => a.anomalyId)).toEqual([
        'rise-500',
        'rise-501',
        'rise-502',
        'rise-503',
        'rise-504',
      ]);
    }

    const closed = await app.app.inject({
      method: 'PATCH',
      url: '/api/v1/analytics/anomalies/rise-504',
      headers: { cookie },
      payload: { status: 'resolved' },
    });
    expect(closed.statusCode, closed.body).toBe(200);
    expect((await list('status=open&limit=10')).total).toBe(count - 1);
  });
});

describe('System Health', () => {
  const readHealth = async (app: BuiltApp) => {
    const res = await app.app.inject({
      url: '/api/v1/ops/health-summary?force=true',
      headers: { cookie: await cookieFor(app, SEED_USER_IDS.priya) },
    });
    expect(res.statusCode).toBe(200);
    const { components } = res.json() as {
      components: Array<{ id: string; label: string; status: string; detail: string }>;
    };
    return (id: string) => components.find((component) => component.id === id)!;
  };

  it('shows whether the scheduled checks are running', async () => {
    const app = await startApp();
    const before = (await readHealth(app))('scheduled_checks');
    expect(before).toMatchObject({ label: 'Scheduled checks', status: 'degraded' });
    expect(before.detail).toMatch(/^The scheduled checks have never run/);

    const run = await runMaintenance(app.services);
    const after = (await readHealth(app))('scheduled_checks');
    expect(after.status).toBe('healthy');
    expect(after.detail).toContain(run.finishedAt);
  });

  it('warns after three hours without a run', () => {
    const run: MaintenanceRun = {
      ok: true,
      startedAt: '2026-12-22T09:00:00.000Z',
      finishedAt: '2026-12-22T09:00:05.000Z',
      tasks: [{ id: 'spend_check', ok: true, count: 0 }],
    };
    const at = (time: string) => describeScheduledChecks(run, new Date(`2026-12-22T${time}Z`));
    expect(at('11:59:00')).toEqual({
      status: 'healthy',
      detail: 'Last run 2026-12-22T09:00:05.000Z: nothing needed attention.',
    });
    expect(at('12:01:00')).toMatchObject({
      status: 'degraded',
      detail: expect.stringContaining('more than 3 hours ago'),
    });
  });

  it('stops calling email healthy when the mail server refuses every message', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    usePubSubPush();
    const login = { user: 'ai-budget@example.com', pass: 'new password' };
    const mail = await startSmtpServer({ login });
    useMailServer(mail.port, { SMTP_USER: login.user, SMTP_PASS: 'expired password' });
    const app = await startApp();
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const alertDelivery = async () => (await readHealth(app))('alert_delivery');
    expect((await alertDelivery()).status).toBe('healthy');

    // SMTP 535 auth refusal is permanent, so Pub/Sub push acks with 200 while recording degraded health.
    const failed = await pushAlert(app, raiseTeamAlert().message);
    expect(failed.statusCode).toBe(200);
    await pushAlert(app, raiseTeamAlert().message);
    expect(mail.mails).toEqual([]);
    const broken = await alertDelivery();
    expect(broken.status).toBe('degraded');
    expect(broken.detail).toMatch(
      /^Alert emails have failed since \d{4}-\d\d-\d\dT[^ ]+\. The mail server did not accept the user name or password: 535 [^.]+\.\d\.\d [^.]+\. After fixing this, send a test email from the settings page\. /,
    );

    configure({ SMTP_PASS: login.pass });
    const test = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ops/test-email',
      headers: { cookie: await cookieFor(app, SEED_USER_IDS.priya) },
      payload: {},
    });
    expect(test.json().ok).toBe(true);
    expect((await alertDelivery()).status).toBe('healthy');

    // Only the two changes are kept, not every message
    const { events } = await app.services.repo.listAdminAuditEvents({ action: 'alerts.email_state' });
    expect(events.map((event) => event.summary)).toEqual([
      'Alert emails work again.',
      expect.stringMatching(/^Alert emails stopped working\./),
    ]);
  });

  it('shows whether alerts arrive and whether email can leave', async () => {
    usePubSubPush();
    const redis = createAlertRedis();
    const app = await startApp({ seedMode: 'demo' }, redis);
    const off = (await readHealth(app))('alert_delivery');
    expect(off).toMatchObject({ label: 'Alert delivery', status: 'unconfigured' });
    expect(off.detail).toMatch(/^Email is not set up/);

    useMailServer((await startSmtpServer()).port);
    await app.services.repo.upsertOpsSettings({
      alertEmailRecipients: ['finops@example.com'],
      updatedBy: 'test',
    });
    const { copy, message } = raiseTeamAlert();
    redis.raise(copy);
    const read = async (hoursLater: number) =>
      describeAlertDelivery(app.services, await app.services.repo.getOpsSettings(), {
        now: new Date(Date.now() + hoursLater * HOUR_MS),
      });

    // A few minutes on the way are normal. After that the alert is lost.
    expect((await read(0.1)).status).toBe('healthy');
    expect(await read(1)).toMatchObject({
      status: 'degraded',
      detail: expect.stringContaining('was never collected from the gateway'),
    });
    expect((await read(24 * 8)).status).toBe('healthy');

    await pushAlert(app, message);
    const collected = await read(1);
    expect(collected.status).toBe('healthy');
    expect(collected.detail).toBe(
      `Alert emails go to 1 recipient. The last alert collected is from ${new Date(copy.eventTs).toISOString()}.`,
    );

    // Acknowledging a lost alert in the console settles it
    const { copy: lost } = raiseTeamAlert();
    redis.raise(lost);
    expect((await read(1)).status).toBe('degraded');
    await app.app.inject({
      method: 'POST',
      url: `/api/v1/logs/alerts/${lost.alertId}/ack`,
      headers: { cookie: await cookieFor(app, SEED_USER_IDS.priya) },
    });
    expect((await read(1)).status).toBe('healthy');
  });
});
