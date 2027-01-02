import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FinOpsEvent, ModelCatalogEntry } from '@agy/shared';
import { loadConfig, type AppConfig } from '../config.js';
import { buildApp } from '../server.js';
import { LiteLlmClient, type FetchImpl } from '../services/litellmClient.js';
import {
  getCachedStampedVsix,
  parseZipEntries,
  readZipEntryBuffer,
  stampVsixWithDefaults,
  upsertZipEntry,
} from '../services/vsixStamper.js';

const postgresUrl = process.env.TEST_POSTGRES_URL?.trim() ?? '';
const ADMIN = 'org-admin@corp.example';
const MODEL = 'gemini-4-hydrogen';
const SETTINGS = '/api/v1/ops/settings';
const IMPORT = '/api/v1/ops/import-config';
const AUTOMATIC = { contextWindowTokens: null, maxOutputTokens: null, supportsImages: null };
const tooLong = (most: string) =>
  `${MODEL}: The longest answer must be less than half of the context size, so ${most} tokens at most.`;

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-copilot-api-'));
  tempDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

type Hashes = Map<string, Record<string, string>>;

/** Keeps the hashes that the API writes for the Gateway. */
function fakeRedis(): { client: Redis; hashes: Hashes } {
  const hashes: Hashes = new Map();
  const hset = (key: string, fields: Record<string, string>) =>
    void hashes.set(key, { ...hashes.get(key), ...fields });
  const del = (key: string) => void hashes.delete(key);
  const client = {
    on: () => client,
    connect: async () => 'OK',
    ping: async () => 'PONG',
    quit: async () => 'OK',
    script: async () => 'sha',
    get: async () => null,
    mget: async (...keys: string[]) => keys.map(() => null),
    lrange: async () => [],
    smembers: async () => [],
    set: async () => 'OK',
    hset: async (key: string, fields: Record<string, string>) => hset(key, fields),
    del: async (key: string) => del(key),
    pipeline: () => {
      const queue: Array<() => void> = [];
      const later = (run: () => void) => {
        queue.push(run);
        return pipe;
      };
      const pipe = {
        set: () => later(() => {}),
        hset: (key: string, fields: Record<string, string>) => later(() => hset(key, fields)),
        del: (key: string) => later(() => del(key)),
        exec: async () =>
          queue.map((run) => {
            run();
            return [null, 'OK'];
          }),
      };
      return pipe;
    },
  };
  return { client: client as unknown as Redis, hashes };
}

/** What the Gateway sends to the console: what it found on its own, without the admin's values. */
function modelListItem(id: string, hash: Record<string, string>) {
  return {
    id,
    object: 'model',
    created: 1,
    owned_by: hash.provider,
    display_name: id,
    context_window: 1_048_576,
    max_output_tokens: 65_536,
    supports_images: true,
    supports_tools: true,
    effort_levels: [],
    default_effort: null,
  };
}
const FOUND = {
  contextWindowTokens: 1_048_576,
  maxOutputTokens: 65_536,
  supportsImages: true,
  supportsTools: true,
};

function fakeGateway(hashes: Hashes) {
  const state = { isOnline: true, isOld: false, limits: {} as object, calls: [] as string[] };
  const fetchImpl: FetchImpl = async (input) => {
    const { pathname } = new URL(String(input));
    state.calls.push(pathname);
    if (!state.isOnline) throw new Error('connect ECONNREFUSED');
    const models = [...hashes]
      .filter(([key]) => key.startsWith('agy:model:'))
      .map(([key, hash]) => ({ ...modelListItem(key.slice('agy:model:'.length), hash), ...state.limits }));
    if (pathname === '/v1/models') {
      const old = models.map(({ id, object, created, owned_by }) => ({ id, object, created, owned_by }));
      return Response.json({ object: 'list', data: state.isOld ? old : models });
    }
    if (pathname === '/model/info') {
      return Response.json({
        data: models.map(({ id }) => ({
          model_name: id,
          litellm_params: { model: `vertex_ai/${id}` },
          model_info: { id: `route-${id}`, db_model: true },
        })),
      });
    }
    return Response.json({ ok: true });
  };
  return Object.assign(state, { fetchImpl });
}

async function start(databaseUrl: string) {
  const { client, hashes } = fakeRedis();
  const gateway = fakeGateway(hashes);
  const config: Partial<AppConfig> = {
    nodeEnv: 'test',
    logLevel: 'silent',
    databaseUrl,
    sqlitePath: ':memory:',
    redisUrl: '',
    litellmInternalUrl: 'https://gateway.test',
    litellmMasterKey: 'sk-master-test',
    authMode: 'gcp_identity',
    trustIapHeaders: true,
    seedMode: 'bootstrap',
    bootstrapAdminEmail: ADMIN,
  };
  const litellmClient = new LiteLlmClient(loadConfig(config), { fetchImpl: gateway.fetchImpl });
  const { app, services } = await buildApp(config, { redisClient: client, litellmClient });
  const send = async (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) => {
    const res = await app.inject({
      method,
      url,
      payload,
      headers: { 'x-goog-authenticated-user-email': `accounts.google.com:${ADMIN}` },
    });
    return { status: res.statusCode, body: res.json() };
  };
  const changeModel = async (changes: object) => {
    const res = await send('PATCH', `/api/v1/models/${MODEL}`, changes);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as ModelCatalogEntry;
  };
  const listedModel = async (): Promise<ModelCatalogEntry> =>
    (await send('GET', '/api/v1/models')).body.models.find(
      (m: ModelCatalogEntry) => m.modelId === MODEL,
    );
  const lastAudit = async (action: string) => {
    const { events } = await services.repo.listAdminAuditEvents({ action, limit: 1 });
    return {
      actorEmail: events[0].actorEmail,
      before: JSON.parse(events[0].beforeJson ?? 'null'),
      after: JSON.parse(events[0].afterJson ?? 'null'),
    };
  };
  const switchInRedis = () => hashes.get('agy:ops:settings')?.copilot_enabled;
  const limitsInRedis = (modelId: string) => {
    const hash = hashes.get(`agy:model:${modelId}`);
    return [hash?.context_window_tokens, hash?.max_output_tokens, hash?.supports_images];
  };
  return { app, services, gateway, send, changeModel, listedModel, lastAudit, switchInRedis, limitsInRedis };
}

async function openPostgresSchema(): Promise<{ url: string; drop: () => Promise<void> }> {
  const schema = `copilot_api_${crypto.randomBytes(4).toString('hex')}`;
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(postgresUrl);
  url.searchParams.set('options', `-c search_path=${schema},public`);
  return {
    url: url.toString(),
    drop: async () => {
      await client.query(`DROP SCHEMA ${schema} CASCADE`);
      await client.end();
    },
  };
}

describe.each([
  { name: 'sqlite', open: async () => ({ url: '', drop: async () => {} }), skip: false },
  { name: 'postgres', open: openPostgresSchema, skip: !postgresUrl },
])('GitHub Copilot in the API ($name)', ({ open, skip }) => {
  if (skip) {
    it.skip('needs TEST_POSTGRES_URL', () => {});
    return;
  }

  let o: Awaited<ReturnType<typeof start>>;
  let drop: () => Promise<void>;
  beforeAll(async () => {
    const database = await open();
    drop = database.drop;
    o = await start(database.url);
  });
  afterAll(async () => {
    await o?.app.close();
    await drop?.();
  });

  describe('The switch', () => {
    const isOnInConsole = async () => [
      (await o.send('GET', '/api/v1/ops/capabilities')).body.copilotEnabled,
      (await o.send('GET', SETTINGS)).body.copilotEnabled,
    ];

    it('is on from the start, in the console and at the Gateway', async () => {
      expect(await isOnInConsole()).toEqual([true, true]);
      expect(o.switchInRedis()).toBe('true');
    });

    it('can be turned off, and the audit log says who did it', async () => {
      const off = await o.send('PUT', SETTINGS, { copilotEnabled: false });
      expect(off).toMatchObject({ status: 200, body: { copilotEnabled: false } });
      expect(await isOnInConsole()).toEqual([false, false]);
      expect(o.switchInRedis()).toBe('false');
      expect(await o.lastAudit('ops.settings_update')).toEqual({
        actorEmail: ADMIN,
        before: { copilotEnabled: true },
        after: { copilotEnabled: false },
      });
    });

    it('stays off when somebody changes another setting', async () => {
      await o.send('PUT', SETTINGS, { copilotEnabled: false });
      await o.send('PUT', SETTINGS, { cacheTargetPct: 64 });
      expect(o.switchInRedis()).toBe('false');
      expect((await o.send('PUT', SETTINGS, { copilotEnabled: 'yes' })).status).toBe(400);
      expect(await isOnInConsole()).toEqual([false, false]);

      await o.send('PUT', SETTINGS, { copilotEnabled: true });
      expect(o.switchInRedis()).toBe('true');
      expect(await isOnInConsole()).toEqual([true, true]);
    });
  });

  describe('Model limits', () => {
    it('reach the Gateway when a model is added, changed and set back to automatic', async () => {
      const added = await o.send('POST', '/api/v1/models', {
        modelId: 'my-model',
        displayName: 'My model',
        provider: 'google',
        tier: 'pro',
        enabled: false,
        inputUsdPer1m: 1,
        outputUsdPer1m: 2,
        contextWindowTokens: 200_000,
        maxOutputTokens: 32_000,
        supportsImages: false,
      });
      expect(added).toMatchObject({
        status: 201,
        body: { contextWindowTokens: 200_000, maxOutputTokens: 32_000, supportsImages: false },
      });
      expect(o.limitsInRedis('my-model')).toEqual(['200000', '32000', 'false']);
      expect((await o.lastAudit('model.create')).after).toMatchObject({
        contextWindowTokens: 200_000,
        maxOutputTokens: 32_000,
        supportsImages: false,
      });

      const url = '/api/v1/models/my-model';
      const changed = await o.send('PATCH', url, { contextWindowTokens: null, supportsImages: true });
      const limits = { contextWindowTokens: null, maxOutputTokens: 32_000, supportsImages: true };
      expect(changed).toMatchObject({ status: 200, body: limits });
      expect(o.limitsInRedis('my-model')).toEqual(['', '32000', 'true']);
      expect(await o.lastAudit('model.update')).toMatchObject({
        before: { contextWindowTokens: 200_000, maxOutputTokens: 32_000, supportsImages: false },
        after: limits,
      });

      await o.send('PATCH', url, { displayName: 'New name' });
      expect(o.limitsInRedis('my-model')).toEqual(['', '32000', 'true']);
      await o.send('PATCH', url, AUTOMATIC);
      expect(o.limitsInRedis('my-model')).toEqual(['', '', '']);
    });

    it('that do not fit the saved ones are refused before the Gateway changes', async () => {
      await o.changeModel({ ...AUTOMATIC, contextWindowTokens: 8_000 });
      const before = await o.services.repo.getModel(MODEL);

      o.gateway.calls.length = 0;
      const refused = await o.send('PATCH', `/api/v1/models/${MODEL}`, {
        maxOutputTokens: 9_000,
        inputUsdPer1m: 3,
      });
      expect(refused).toEqual({
        status: 400,
        body: { code: 'MODEL_LIMITS_CONFLICT', error: tooLong('3,999') },
      });
      expect(o.gateway.calls).toEqual([]);
      expect(await o.services.repo.getModel(MODEL)).toEqual(before);

      await o.changeModel({ maxOutputTokens: 3_000, inputUsdPer1m: 3 });
      expect(o.gateway.calls).toContain('/model/update');
    });

    it('have to fit the context size that the Gateway found while that one is automatic', async () => {
      await o.changeModel(AUTOMATIC);
      const url = `/api/v1/models/${MODEL}`;
      o.gateway.calls.length = 0;
      expect(await o.send('PATCH', url, { maxOutputTokens: 600_000 })).toEqual({
        status: 400,
        body: { code: 'MODEL_LIMITS_CONFLICT', error: tooLong('524,287') },
      });
      expect(o.gateway.calls).not.toContain('/model/update');
      await o.changeModel({ contextWindowTokens: 2_000_000, maxOutputTokens: 600_000 });
      expect(await o.send('PATCH', url, { contextWindowTokens: null })).toMatchObject({ status: 400 });

      try {
        o.gateway.isOld = true;
        o.services.litellmClient.invalidateServedModelsCache();
        await o.changeModel({ contextWindowTokens: null });
      } finally {
        o.gateway.isOld = false;
        o.services.litellmClient.invalidateServedModelsCache();
      }
      // The saved answer is too long now. That must not stop other changes.
      expect(await o.changeModel({ inputUsdPer1m: 4 })).toMatchObject({ maxOutputTokens: 600_000, inputUsdPer1m: 4 });
    });

    it('and the switch come back when an export is imported', async () => {
      const limits = { contextWindowTokens: 400_000, maxOutputTokens: 64_000, supportsImages: false };
      await o.changeModel({ ...limits, effortLevels: ['low', 'high'] });
      await o.send('PUT', SETTINGS, { copilotEnabled: false });

      const { opsSettings, models } = (await o.send('GET', '/api/v1/ops/export-config')).body;
      const model = models.find((m: ModelCatalogEntry) => m.modelId === MODEL);
      expect(opsSettings.copilotEnabled).toBe(false);
      expect(model).toMatchObject({ ...limits, effortLevels: ['low', 'high'] });

      await o.changeModel({ ...AUTOMATIC, effortLevels: null });
      await o.send('PUT', SETTINGS, { copilotEnabled: true });
      const config = { schemaVersion: '1.0', models: [model], opsSettings };
      expect((await o.send('POST', IMPORT, { config })).status).toBe(200);
      expect(await o.services.repo.getModel(MODEL)).toMatchObject({ ...limits, effortLevels: ['low', 'high'] });
      expect(o.limitsInRedis(MODEL)).toEqual(['400000', '64000', 'false']);
      expect(o.switchInRedis()).toBe('false');

      // A file from before this release does not have the limits.
      const { contextWindowTokens: _c, maxOutputTokens: _m, supportsImages: _s, ...older } = model;
      await o.send('POST', IMPORT, { config: { schemaVersion: '1.0', models: [older] } });
      expect(o.limitsInRedis(MODEL)).toEqual(['400000', '64000', 'false']);
      expect(o.switchInRedis()).toBe('false');

      await o.send('POST', IMPORT, {
        config: { schemaVersion: '1.0', models: [{ ...older, ...AUTOMATIC }], opsSettings: { copilotEnabled: true } },
      });
      expect(o.limitsInRedis(MODEL)).toEqual(['', '', '']);
      expect(o.switchInRedis()).toBe('true');
    });

    it('in a file are checked against the saved ones, also in a dry run', async () => {
      const { displayName, provider, tier, inputUsdPer1m, outputUsdPer1m } = await o.changeModel({
        ...AUTOMATIC,
        contextWindowTokens: 8_000,
      });
      const model = { modelId: MODEL, displayName, provider, tier, inputUsdPer1m, outputUsdPer1m };
      const importOne = (url: string, maxOutputTokens: number) =>
        o.send('POST', url, { config: { schemaVersion: '1.0', models: [{ ...model, maxOutputTokens }] } });
      for (const url of [`${IMPORT}?dryRun=true`, IMPORT]) {
        expect(await importOne(url, 9_000)).toMatchObject({
          status: 400,
          body: { code: 'MODEL_LIMITS_CONFLICT', error: tooLong('3,999') },
        });
      }
      expect((await o.services.repo.getModel(MODEL))?.maxOutputTokens).toBeNull();
      expect((await importOne(`${IMPORT}?dryRun=true`, 3_000)).status).toBe(200);
      expect((await o.services.repo.getModel(MODEL))?.maxOutputTokens).toBeNull();
    });

    it('that are wrong in a file are explained with the ID of the model', async () => {
      const other = { modelId: 'other', displayName: 'Other', provider: 'google', tier: 'pro', inputUsdPer1m: 1, outputUsdPer1m: 2 };
      const reasonFor = async (fields: object) => {
        const models = [other, { ...other, modelId: MODEL, ...fields }];
        const { status, body } = await o.send('POST', `${IMPORT}?dryRun=true`, { config: { schemaVersion: '1.0', models } });
        expect(status).toBe(400);
        return body.error;
      };
      expect(await reasonFor({ contextWindowTokens: 8_000, maxOutputTokens: 9_000 })).toBe(tooLong('3,999'));
      expect(await reasonFor({ maxOutputTokens: 100 })).toBe(
        `${MODEL}: The longest answer must be a whole number from 256 to 1,000,000.`,
      );
      expect(await reasonFor({ contextWindowTokens: '8000' })).toBe(
        `${MODEL}: The context size must be a whole number from 1,000 to 10,000,000.`,
      );
      expect(await reasonFor({ inputUsdPer1m: -1 })).toBe('Validation failed');
    });
  });

  describe('Limits that the Gateway found', () => {
    it("are listed next to an admin's own values", async () => {
      for (const own of [AUTOMATIC, { contextWindowTokens: 200_000, maxOutputTokens: null, supportsImages: false }]) {
        await o.changeModel(own);
        expect(await o.listedModel()).toMatchObject({ ...own, detectedLimits: FOUND });
      }
    });

    it('come from an answer that is kept for a minute', async () => {
      await o.listedModel();
      o.gateway.calls.length = 0;
      await o.listedModel();
      expect(await o.services.litellmClient.listServedModels()).toContain(MODEL);
      expect(o.gateway.calls).not.toContain('/v1/models');
    });

    it('leave out what is not a whole number above zero, or not a yes or no', async () => {
      const read = async (limits: object) => {
        o.gateway.limits = limits;
        o.services.litellmClient.invalidateServedModelsCache();
        return (await o.listedModel()).detectedLimits;
      };
      try {
        expect(await read({ context_window: '200000', max_output_tokens: 0, supports_images: 'true' })).toEqual({
          contextWindowTokens: null,
          maxOutputTokens: null,
          supportsImages: null,
          supportsTools: true,
        });
        expect(await read({ context_window: 1.5, max_output_tokens: -1, supports_images: 1, supports_tools: null })).toBeNull();
      } finally {
        await read({});
      }
    });

    it('are not known while the Gateway is old or offline', async () => {
      await o.changeModel(AUTOMATIC);
      try {
        o.gateway.isOld = true;
        o.services.litellmClient.invalidateServedModelsCache();
        expect(await o.listedModel()).toMatchObject({ detectedLimits: null, servedByGateway: true });

        o.gateway.isOnline = false;
        o.services.litellmClient.invalidateServedModelsCache();
        expect(await o.listedModel()).toMatchObject({ detectedLimits: null, routeSyncStatus: 'offline' });
      } finally {
        o.gateway.isOld = false;
        o.gateway.isOnline = true;
      }
      expect((await o.listedModel()).detectedLimits).toEqual(FOUND);
    });
  });

  it('counts GitHub Copilot and its CLI as apps of their own', async () => {
    const person = (await o.services.repo.getUserByEmail(ADMIN))!;
    const spend: Array<[clientSurface: string, usd: number]> = [
      ['copilot-vscode', 2],
      ['copilot-vscode', 1],
      ['copilot-cli', 4],
      ['vscode', 8],
      ['antigravity-cli', 16],
    ];
    for (const [i, [clientSurface, estimatedUsd]] of spend.entries()) {
      const event: FinOpsEvent = {
        eventId: `event-${i}`,
        requestId: `request-${i}`,
        traceId: `trace-${i}`,
        eventTs: new Date().toISOString(),
        orgId: person.orgId,
        buId: person.buId,
        teamId: person.teamId,
        userId: person.userId,
        userEmail: person.email,
        clientSurface,
        requestedModel: MODEL,
        servedModel: MODEL,
        provider: 'google',
        budgetAction: 'ALLOW',
        triggeredScope: null,
        wasDowngraded: false,
        inputTokens: 1_000,
        cachedInputTokens: 0,
        outputTokens: 500,
        thinkingTokens: 0,
        costMicroUsd: estimatedUsd * 1_000_000,
        estimatedUsd,
        cacheSavingsUsd: 0,
        latencyMs: 900,
        httpStatus: 200,
      };
      await o.services.repo.insertFinOpsEvent(event);
    }
    const byApp = [
      ['antigravity-cli', 16],
      ['vscode', 8],
      ['copilot-cli', 4],
      ['copilot-vscode', 3],
    ];
    const read = async (url: string) => {
      const res = await o.send('GET', url);
      expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
      return res.body;
    };
    type AppRow = { clientSurface: string; totalUsd: number };
    const toPairs = (rows: AppRow[]) => rows.map((r) => [r.clientSurface, r.totalUsd]);

    const usage = '/api/v1/analytics/usage?range=7d';
    expect(toPairs((await read(usage)).bySurface)).toEqual(byApp);
    for (const [app, totalUsd, requestCount] of [
      ['copilot-vscode', 3, 2],
      ['copilot-cli', 4, 1],
      ['vscode', 8, 1],
    ] as const) {
      const one = await read(`${usage}&clientSurface=${app}`);
      expect(one.summary, app).toMatchObject({ totalUsd, requestCount });
      expect(toPairs(one.bySurface)).toEqual([[app, totalUsd]]);
    }

    expect(toPairs((await read('/api/v1/overview?range=7d')).surfaceBreakdown)).toEqual(byApp);

    const series = '/api/v1/analytics/series?range=7d&include=spend_by_app';
    const charted = (await read(series)).spendByApp as Array<{ id: string; totalUsd: number }>;
    expect(charted.map((r) => [r.id, r.totalUsd])).toEqual(byApp);
    const { spendByApp } = await read(`${series}&clientSurface=copilot-vscode`);
    expect(spendByApp).toMatchObject([{ id: 'copilot-vscode', totalUsd: 3 }]);

    const { bySurface } = await read('/api/v1/analytics/deep-dive/reliability?range=7d');
    expect(bySurface.map((r: AppRow) => r.clientSurface).sort()).toEqual(byApp.map(([app]) => app).sort());
  });
});

describe('The heading of our models in GitHub Copilot', () => {
  const OURS = { vendor: 'agy-gateway', displayName: 'Company gateway', managementCommand: 'agyConnect.status' };
  const OTHER = { vendor: 'other', displayName: 'Other models' };
  const DEFAULTS = {
    defaultPortalUrl: 'https://portal.acme.dev/me',
    defaultBrokerUrl: 'https://gw.acme.dev/agy-broker',
    defaultGatewayUrl: 'https://gw.acme.dev',
    trustedBrokerHosts: ['gw.acme.dev'],
    preconfiguredHost: 'portal.acme.dev',
  };
  const EMPTY_ZIP = Buffer.concat([Buffer.from('PK\x05\x06', 'latin1'), Buffer.alloc(18)]);
  const makePackage = (contributes?: object) => {
    const json = JSON.stringify({ name: 'agy-connect', version: '9.8.7', contributes });
    return upsertZipEntry(EMPTY_ZIP, 'extension/package.json', Buffer.from(json));
  };
  const readFile = (vsix: Buffer, name: string) =>
    readZipEntryBuffer(parseZipEntries(vsix).find((entry) => entry.name === name)!).toString('utf8');
  const headingOf = (vsix: Buffer) =>
    JSON.parse(readFile(vsix, 'extension/package.json')).contributes.languageModelChatProviders.find(
      (provider: { vendor: string }) => provider.vendor === OURS.vendor,
    ).displayName;
  const sha256 = (file: Buffer) => crypto.createHash('sha256').update(file).digest('hex');

  it.each([
    ['a normal name', 'Acme Bank', 'Acme Bank'],
    ['spaces, line breaks and control characters', '  Acme\u0000\r\n\tBank\u0085\u001b ', 'Acme Bank'],
    [
      'a very long name',
      'Acme International Research and Development Holdings',
      'Acme International Research and Developm',
    ],
    ['a cut right after a space', `${'a'.repeat(39)} bank`, 'a'.repeat(39)],
    ['a name in Thai', 'ธนาคารตัวอย่าง จำกัด (มหาชน)', 'ธนาคารตัวอย่าง จำกัด (มหาชน)'],
    ['a long name in Thai, cut between letters', 'กี่'.repeat(20), 'กี่'.repeat(13)],
    ['an emoji that does not fit', `${'a'.repeat(36)}👩‍👩‍👧`, 'a'.repeat(36)],
    ['quotes and a backslash', 'Acme "R&D" \\ Labs', 'Acme "R&D" \\ Labs'],
    ['characters that nobody sees', '\u200bAc\u2060me\ufeff Bank\u200b', 'Acme Bank'],
    ['marks that turn the text around', '\u202eAcme\u202c \u2066Bank\u2069\u200e\u200f\u061c', 'Acme Bank'],
    ['joiners that Persian and emoji need', 'می\u200cخواهم 👩\u200d💻', 'می\u200cخواهم 👩\u200d💻'],
  ])('is the organization name: %s', (_, organizationName, heading) => {
    const base = makePackage({ languageModelChatProviders: [OTHER, OURS], commands: [] });
    const { buffer, extensionVersion, copilotModelHeading } = stampVsixWithDefaults(base, {
      ...DEFAULTS,
      organizationName,
    });
    expect(copilotModelHeading).toBe(heading);
    expect(heading.length).toBeLessThanOrEqual(40);
    expect(JSON.parse(readFile(buffer, 'extension/package.json'))).toEqual({
      name: 'agy-connect',
      version: '9.8.7',
      contributes: {
        languageModelChatProviders: [OTHER, { ...OURS, displayName: heading }],
        commands: [],
      },
    });
    expect(extensionVersion).toBe('9.8.7');
    expect(readFile(buffer, 'extension/defaults.json')).not.toContain('organizationName');
  });

  it.each(['', '   ', '\u0007\n', '\u200b\u2060', '\u200d\u200c', '\u202e \u202c', null, undefined])(
    'stays "Company gateway" when the name is %j',
    (organizationName) => {
      const base = makePackage({ languageModelChatProviders: [OURS] });
      const { buffer, copilotModelHeading } = stampVsixWithDefaults(base, { ...DEFAULTS, organizationName });
      expect([headingOf(buffer), copilotModelHeading]).toEqual(['Company gateway', 'Company gateway']);
      expect(buffer).toEqual(stampVsixWithDefaults(base, DEFAULTS).buffer);
    },
  );

  it.each([
    undefined,
    {},
    { languageModelChatProviders: [] },
    { languageModelChatProviders: [OTHER, null] },
    { languageModelChatProviders: 'agy-gateway' },
  ])('is not added to a package that does not have it: %j', (contributes) => {
    const base = makePackage(contributes);
    const { buffer, copilotModelHeading } = stampVsixWithDefaults(base, { ...DEFAULTS, organizationName: 'Acme Bank' });
    expect(readFile(buffer, 'extension/package.json')).toBe(readFile(base, 'extension/package.json'));
    expect(copilotModelHeading).toBeNull();
  });

  it('is also read from a file that is not stamped', async () => {
    const dir = makeTempDir();
    const read = async (name: string, content: Buffer) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      return (await getCachedStampedVsix(file, fs.statSync(file), null)).copilotModelHeading;
    };
    expect(await read('new.vsix', makePackage({ languageModelChatProviders: [OURS] }))).toBe('Company gateway');
    expect(await read('old.vsix', makePackage())).toBeNull();
    expect(await read('broken.vsix', Buffer.from('not a zip file'))).toBeNull();
  });

  it('gives one file for each name, also from the cache', async () => {
    const file = path.join(makeTempDir(), 'agy-connect.vsix');
    fs.writeFileSync(file, makePackage({ languageModelChatProviders: [OURS] }));
    const stamp = (organizationName?: string) =>
      getCachedStampedVsix(file, fs.statSync(file), { ...DEFAULTS, organizationName });
    const names = ['Acme Bank', 'Globex', undefined];
    const first = await Promise.all(names.map((name) => stamp(name)));
    const second = await Promise.all(names.map((name) => stamp(name)));
    expect(first.map((r) => headingOf(r.buffer))).toEqual(['Acme Bank', 'Globex', 'Company gateway']);
    expect(second.map((r) => r.sha256)).toEqual(first.map((r) => r.sha256));
    expect(new Set(first.map((r) => r.sha256)).size).toBe(3);
    for (const { buffer, sha256: digest, sizeBytes } of first) {
      expect([digest, sizeBytes]).toEqual([sha256(buffer), buffer.length]);
    }
    // Installed copies compare this one, so a new name alone does not start an update.
    expect(new Set(first.map((r) => r.extensionBuildHash)).size).toBe(1);
  });

  async function openConsole() {
    const dir = makeTempDir();
    const extensionDir = fileURLToPath(new URL('../../../../client/agy-connect-vscode', import.meta.url));
    const { buildVsix } = (await import(path.join(extensionDir, 'scripts', 'build_vsix.mjs'))) as {
      buildVsix: (options: { rootDir: string; outPath: string }) => void;
    };
    const vsixPath = path.join(dir, 'agy-connect.vsix');
    buildVsix({ rootDir: extensionDir, outPath: vsixPath });
    const { app, services } = await buildApp({
      nodeEnv: 'test',
      logLevel: 'silent',
      databaseUrl: '',
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://gw.acme.dev',
      controlPlaneHost: 'https://portal.acme.dev',
      clientDownloadsDir: dir,
    });
    const [org] = await services.repo.listOrganizations();
    const changeOrg = async (payload: object) => {
      const res = await app.inject({ method: 'PATCH', url: `/api/v1/hierarchy/orgs/${org.orgId}`, payload });
      expect(res.statusCode).toBe(200);
    };
    const get = (url: string) => app.inject({ method: 'GET', url });
    const kitHash = async () => {
      const kit = await get('/api/v1/ops/mdm-bundle/linux?mode=extension_only');
      return /EXPECTED_SHA='(\w{64})'/.exec(kit.json().installScriptContent)![1];
    };
    return { app, vsixPath, changeOrg, get, kitHash };
  }

  it('keeps the VSIX bytes and heading immutable across org renames, and every place that names the file agrees on it', async () => {
    const { app, vsixPath, changeOrg, get, kitHash } = await openConsole();
    try {
      const initialBytes = fs.readFileSync(vsixPath);
      const initialDigest = sha256(initialBytes);
      const initialHeading = headingOf(initialBytes);
      for (const name of ['Acme Bank', 'ธนาคารตัวอย่าง']) {
        await changeOrg({ name });
        const [file, manifest, checksums] = await Promise.all(
          ['extension.vsix', 'manifest', 'checksums.txt'].map((part) => get(`/api/v1/setup/${part}`)),
        );
        expect(headingOf(file.rawPayload)).toBe(initialHeading);
        const digest = sha256(file.rawPayload);
        expect(digest).toBe(initialDigest);
        const { vsixSha256, artifacts, copilotModelHeading } = manifest.json();
        expect(copilotModelHeading).toBe(initialHeading);
        expect(vsixSha256).toBe(initialDigest);
        expect(artifacts[0]).toMatchObject({
          id: 'extension-vsix',
          sha256: initialDigest,
          sizeBytes: initialBytes.length,
        });
        expect(checksums.body).toContain(`${initialDigest}  agy-connect.vsix`);
        expect(await kitHash()).toBe(initialDigest);
      }
    } finally {
      await app.close();
    }
  });

  it('keeps the immutable VSIX heading across single- and multi-org changes while manifest matches the served file', async () => {
    const { app, vsixPath, changeOrg, get } = await openConsole();
    const initialDigest = sha256(fs.readFileSync(vsixPath));
    const checkUnchanged = async () => {
      const [file, manifest] = await Promise.all([get('/api/v1/setup/extension.vsix'), get('/api/v1/setup/manifest')]);
      expect(sha256(file.rawPayload)).toBe(initialDigest);
      expect(headingOf(file.rawPayload)).toBe('Company gateway');
      expect(manifest.json().copilotModelHeading).toBe('Company gateway');
      expect(manifest.json().vsixSha256).toBe(initialDigest);
    };
    try {
      await changeOrg({ name: 'Acme International Research and Development Holdings' });
      await checkUnchanged();
      await app.inject({ method: 'POST', url: '/api/v1/hierarchy/orgs', payload: { name: 'Beta Insurance' } });
      await checkUnchanged();
      await changeOrg({ active: false });
      await checkUnchanged();
    } finally {
      await app.close();
    }
  });

  it('stays immutable across org rename and only changes hash when a new release VSIX is written to disk', async () => {
    const { app, vsixPath, changeOrg, get, kitHash } = await openConsole();
    const fileHash = async () => sha256((await get('/api/v1/setup/extension.vsix')).rawPayload);
    try {
      const kit = await kitHash();
      expect(await fileHash()).toBe(kit);
      await changeOrg({ name: 'Acme Bank' });
      expect(await fileHash()).toBe(kit);
      expect(await kitHash()).toBe(kit);

      const nextRelease = upsertZipEntry(fs.readFileSync(vsixPath), 'extension/README.md', Buffer.from('Next release'));
      fs.writeFileSync(vsixPath, nextRelease);
      const upgradedHash = await fileHash();
      expect(upgradedHash).not.toBe(kit);
      expect(await kitHash()).toBe(upgradedHash);
    } finally {
      await app.close();
    }
  });
});
