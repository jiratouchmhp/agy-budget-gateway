import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import type { Redis } from 'ioredis';
import {
  DEFAULT_OPS_SETTINGS,
  MdmBundleResponseSchema,
  OpsCapabilitiesSchema,
  OpsSettingsSchema,
  type BrokerCodexSettings,
  type EcP256PublicJwk,
  type PortalMeResponse,
  type UserRole,
} from '@agy/shared';
import { DEFAULT_CLIENT_LATEST_VERSION } from '../config.js';
import { SqliteControlPlaneRepository } from '../db/repository.js';
import { clearSetupArtifactHashCache } from '../routes/setup.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

const tempDirs: string[] = [];
let built: BuiltApp | null = null;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      const existing = hashes.get(key) ?? {};
      hashes.set(key, { ...existing, ...fields });
      return Object.keys(fields).length;
    },
    hgetall: async (key: string) => ({ ...(hashes.get(key) ?? {}) }),
    set: async (key: string, val: string, ...args: Array<string | number>) => {
      const hasNx = args.some((a) => String(a).toUpperCase() === 'NX');
      if (hasNx && kv.has(key)) return null;
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    mget: async (...keys: string[]) => keys.map((k) => kv.get(k) ?? null),
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      return 1;
    },
    incr: async (key: string) => {
      const next = (Number.parseInt(kv.get(key) ?? '0', 10) || 0) + 1;
      kv.set(key, String(next));
      return next;
    },
    expire: async () => 1,
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => kv.set(key, val));
          return pipe;
        },
        del: (key: string) => {
          ops.push(() => {
            kv.delete(key);
            hashes.delete(key);
          });
          return pipe;
        },
        exec: async () => {
          for (const fn of ops) fn();
          return ops.map(() => [null, 'OK']);
        },
      };
      return pipe;
    },
  } as unknown as Redis;

  return { mockRedis, kv, hashes };
}

interface DeviceKeyPair {
  privateKey: crypto.KeyObject;
  publicJwk: EcP256PublicJwk;
  thumbprint: string;
}

function generateDeviceKeyPair(): DeviceKeyPair {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });
  const exported = publicKey.export({ format: 'jwk' });
  const publicJwk: EcP256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: String(exported.x),
    y: String(exported.y),
  };
  return { privateKey, publicJwk, thumbprint: computeJwkThumbprint(publicJwk) };
}

async function createDpopProof(params: {
  keyPair: DeviceKeyPair;
  method: string;
  url: string;
  ath?: string;
}): Promise<string> {
  const claims: Record<string, unknown> = {
    jti: crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: Math.floor(Date.now() / 1000),
  };
  if (params.ath) claims.ath = params.ath;
  return new SignJWT(claims)
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: params.keyPair.publicJwk })
    .sign(params.keyPair.privateKey);
}

async function makeSessionCookie(
  appCtx: BuiltApp,
  user: { userId: string; email: string; role: UserRole },
): Promise<string> {
  const token = await createSessionToken(user, appCtx.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

afterEach(async () => {
  if (built) {
    await built.app.close();
    built = null;
  }
  clearSetupArtifactHashCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Release 2: OpenAI Codex settings, broker payloads, and MDM managed tool policies', () => {
  it('defaults Codex ops_settings to off or null and keeps PG, schema.sql, and SQLite DDL in sync', async () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('2.0.0');
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile.match(/ARG AGY_CONNECT_VERSION=2\.0\.0/g)).toHaveLength(2);

    expect(DEFAULT_OPS_SETTINGS.codexEnabled).toBe(false);
    expect(DEFAULT_OPS_SETTINGS.codexDefaultModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.codexReasoningEffort).toBeNull();

    const schemaSql = fs.readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');
    const pgSrc = fs.readFileSync(new URL('../db/pgRepository.ts', import.meta.url), 'utf8');
    const sqliteSrc = fs.readFileSync(new URL('../db/repository.ts', import.meta.url), 'utf8');

    const pgAlters = [
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_enabled BOOLEAN NOT NULL DEFAULT FALSE;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_default_model_id TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS codex_reasoning_effort TEXT;',
    ];
    for (const stmt of pgAlters) {
      expect(schemaSql).toContain(stmt);
      expect(pgSrc).toContain(stmt);
    }

    const pgInsert = pgSrc.match(
      /INSERT INTO ops_settings \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT \(id\) DO UPDATE SET[\s\S]*?RETURNING \*`,\s*\[([\s\S]*?)\],\s*\);/,
    );
    expect(pgInsert).not.toBeNull();
    const pgCols = pgInsert![1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const pgPlaceholders = Array.from(pgInsert![2].matchAll(/\$(\d+)/g)).map((m) => Number(m[1]));
    expect(pgPlaceholders).toEqual(Array.from({ length: 72 }, (_, i) => i + 1));
    expect(pgCols.length).toBe(74);

    const sqliteInsert = sqliteSrc.match(
      /INSERT INTO ops_settings \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT\(id\) DO UPDATE SET/,
    );
    expect(sqliteInsert).not.toBeNull();
    const sqliteCols = sqliteInsert![1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const sqliteMarks = (sqliteInsert![2].match(/\?/g) ?? []).length;
    expect(sqliteMarks).toBe(73);
    expect(sqliteCols.length).toBe(74);

    const tmpDir = makeTempDir('agy-r2-codex-mig-');
    const dbPath = path.join(tmpDir, 'upgrade.db');
    const first = new SqliteControlPlaneRepository(dbPath);
    await first.init();
    const initial = await first.getOpsSettings();
    expect(OpsSettingsSchema.parse(initial)).toMatchObject({
      codexEnabled: false,
      codexDefaultModelId: null,
      codexReasoningEffort: null,
    });

    await first.upsertOpsSettings({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });
    expect(await first.getOpsSettings()).toMatchObject({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });
    await first.close();

    const rawDb = new DatabaseSync(dbPath);
    try {
      for (const col of ['codex_enabled', 'codex_default_model_id', 'codex_reasoning_effort']) {
        rawDb.exec(`ALTER TABLE ops_settings DROP COLUMN ${col};`);
      }
    } finally {
      rawDb.close();
    }

    const upgraded = new SqliteControlPlaneRepository(dbPath);
    await upgraded.init();
    expect(await upgraded.getOpsSettings()).toMatchObject({
      codexEnabled: false,
      codexDefaultModelId: null,
      codexReasoningEffort: null,
    });
    await upgraded.close();
  });

  it('validates Codex settings, syncs Redis, records audit diffs, feeds broker/capabilities/portal/export, and embeds optional MDM tool policies', async () => {
    const tmpDir = makeTempDir('agy-r2-codex-api-');
    const dbPath = path.join(tmpDir, 'control-plane.db');
    const downloadsDir = path.join(tmpDir, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });

    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: dbPath,
        authMode: 'self_serve',
        seedMode: 'none',
        sessionSecret: 'test-session-secret-r2-codex-1234567890',
        citizenIdPepper: 'test-citizen-pepper-r2-codex-1234567890',
        gatewayPublicHost: 'https://gateway.example.test',
        controlPlaneHost: 'https://portal.example.test',
        clientDownloadsDir: downloadsDir,
      },
      { redisClient: mockRedis },
    );

    const org = await built.services.repo.createOrganization({ name: 'Acme' });
    const bu = await built.services.repo.createBusinessUnit({ orgId: org.orgId, name: 'Eng' });
    const team = await built.services.repo.createTeam({
      orgId: org.orgId,
      buId: bu.buId,
      name: 'Core',
      managerEmail: 'mgr@example.test',
    });
    const admin = await built.services.repo.createUser({
      email: 'admin@example.test',
      displayName: 'Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: team.teamId,
      role: 'org_admin',
    });
    const adminCookie = await makeSessionCookie(built, admin);

    await built.services.repo.createModel({
      modelId: 'gpt-6.3-astra',
      displayName: 'GPT-6.3 Astra',
      provider: 'openai',
      tier: 'frontier',
      enabled: true,
      inputUsdPer1m: 8,
      outputUsdPer1m: 40,
    });

    // Reject unknown codexDefaultModelId with 400 MODEL_NOT_FOUND
    const missingModelRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { codexDefaultModelId: 'missing-codex-model' },
    });
    expect(missingModelRes.statusCode).toBe(400);
    expect(missingModelRes.json().code).toBe('MODEL_NOT_FOUND');

    // Reject invalid codexReasoningEffort with 400
    for (const invalidEffort of ['ultra', 'minimal', '']) {
      const badEffortRes = await built.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: { cookie: adminCookie },
        payload: { codexReasoningEffort: invalidEffort },
      });
      expect(badEffortRes.statusCode).toBe(400);
    }

    // Enable Codex with trimmed model ID and xhigh reasoning effort
    const updateRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        codexEnabled: true,
        codexDefaultModelId: '  gpt-6.3-astra  ',
        codexReasoningEffort: 'xhigh',
      },
    });
    expect(updateRes.statusCode, updateRes.body).toBe(200);
    expect(updateRes.json()).toMatchObject({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });

    // Partial update preserves omitted Codex fields
    const partialRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { cacheTargetPct: 77 },
    });
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.json()).toMatchObject({
      cacheTargetPct: 77,
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });

    // Redis sync agy:ops:settings
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      codex_enabled: 'true',
      codex_default_model_id: 'gpt-6.3-astra',
      codex_reasoning_effort: 'xhigh',
    });

    // Admin audit event ops.settings_update records before/after diff
    const settingsAudit = await built.services.repo.listAdminAuditEvents({
      action: 'ops.settings_update',
      limit: 10,
    });
    const enableEvent = settingsAudit.events.find((e) => {
      const after = e.afterJson ? (JSON.parse(e.afterJson) as Record<string, unknown>) : {};
      return after.codexEnabled === true;
    });
    expect(enableEvent).toBeDefined();
    expect(JSON.parse(enableEvent!.beforeJson!)).toMatchObject({
      codexEnabled: false,
      codexDefaultModelId: null,
      codexReasoningEffort: null,
    });
    expect(JSON.parse(enableEvent!.afterJson!)).toMatchObject({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });

    // Capabilities, portal/me, and export-config expose Codex fields
    const capsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/capabilities',
      headers: { cookie: adminCookie },
    });
    expect(capsRes.statusCode).toBe(200);
    const caps = OpsCapabilitiesSchema.parse(capsRes.json());
    expect(caps.codexEnabled).toBe(true);
    expect(caps.codexDefaultModelId).toBe('gpt-6.3-astra');
    expect(caps.codexReasoningEffort).toBe('xhigh');

    const portalRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: adminCookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portalMe = portalRes.json() as PortalMeResponse;
    expect(portalMe.codexEnabled).toBe(true);

    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.json().opsSettings).toMatchObject({
      codexEnabled: true,
      codexDefaultModelId: 'gpt-6.3-astra',
      codexReasoningEffort: 'xhigh',
    });

    // Broker /bootstrap/complete, /token, and /me/usage return codexSettings
    const expectedCodex: BrokerCodexSettings = {
      enabled: true,
      defaultModelId: 'gpt-6.3-astra',
      reasoningEffort: 'xhigh',
    };

    const bootStartRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie: adminCookie },
      payload: {},
    });
    expect(bootStartRes.statusCode).toBe(200);
    const { bootstrapCode } = bootStartRes.json() as { bootstrapCode: string };

    const kp = generateDeviceKeyPair();
    const bootCompleteRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/bootstrap/complete',
      headers: {
        dpop: await createDpopProof({
          keyPair: kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/bootstrap/complete',
        }),
      },
      payload: {
        bootstrapCode,
        deviceName: 'Dev Laptop',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.9.0',
        publicJwk: kp.publicJwk,
      },
    });
    expect(bootCompleteRes.statusCode, bootCompleteRes.body).toBe(200);
    const bootBody = bootCompleteRes.json() as {
      deviceId: string;
      refreshToken: string;
      codexSettings: BrokerCodexSettings;
    };
    expect(bootBody.codexSettings).toEqual(expectedCodex);

    const tokenRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/token',
      headers: {
        dpop: await createDpopProof({
          keyPair: kp,
          method: 'POST',
          url: 'https://portal.example.test/api/v1/broker/token',
        }),
      },
      payload: {
        deviceId: bootBody.deviceId,
        refreshToken: bootBody.refreshToken,
      },
    });
    expect(tokenRes.statusCode, tokenRes.body).toBe(200);
    const tokenBody = tokenRes.json() as {
      accessToken: string;
      codexSettings: BrokerCodexSettings;
    };
    expect(tokenBody.codexSettings).toEqual(expectedCodex);

    const usageRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/broker/me/usage',
      headers: {
        authorization: `Bearer ${tokenBody.accessToken}`,
        dpop: await createDpopProof({
          keyPair: kp,
          method: 'GET',
          url: 'https://portal.example.test/api/v1/broker/me/usage',
          ath: computeAccessTokenHash(tokenBody.accessToken),
        }),
      },
    });
    expect(usageRes.statusCode, usageRes.body).toBe(200);
    expect(usageRes.json().codexSettings).toEqual(expectedCodex);

    // Clear Codex settings and verify null persistence and empty-string Redis sync
    const clearRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        codexEnabled: false,
        codexDefaultModelId: '   ',
        codexReasoningEffort: null,
      },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toMatchObject({
      codexEnabled: false,
      codexDefaultModelId: null,
      codexReasoningEffort: null,
    });
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      codex_enabled: 'false',
      codex_default_model_id: '',
      codex_reasoning_effort: '',
    });

    // MDM bundles: omitted when includeToolPolicies is absent or false
    for (const suffix of ['', '&includeToolPolicies=false']) {
      const omitRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/ops/mdm-bundle/macos?mode=extension_only${suffix}`,
        headers: { cookie: adminCookie },
      });
      expect(omitRes.statusCode, omitRes.body).toBe(200);
      const omitBody = MdmBundleResponseSchema.parse(omitRes.json());
      expect(omitBody.managedToolPolicies).toBeUndefined();
      expect(omitBody.installScriptContent).not.toContain('managed-settings.json');
      expect(omitBody.installScriptContent).not.toContain('requirements.toml');
    }

    // MDM bundles: populated and embedded when includeToolPolicies=true or 1
    const expectedClaudePaths = {
      macos: '/Library/Application Support/ClaudeCode/managed-settings.json',
      windows: 'C:\\Program Files\\ClaudeCode\\managed-settings.json',
      linux: '/etc/claude-code/managed-settings.json',
    } as const;
    const expectedCodexPaths = {
      macos: '/etc/codex/requirements.toml',
      windows: '%ProgramData%\\OpenAI\\Codex\\requirements.toml',
      linux: '/etc/codex/requirements.toml',
    } as const;

    for (const mode of ['extension_only', 'extension_and_agent'] as const) {
      const flagValue = mode === 'extension_only' ? 'true' : '1';
      for (const targetOs of ['macos', 'windows', 'linux'] as const) {
        const res = await built.app.inject({
          method: 'GET',
          url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=${mode}&includeToolPolicies=${flagValue}`,
          headers: { cookie: adminCookie },
        });
        expect(res.statusCode, res.body).toBe(200);
        const bundle = MdmBundleResponseSchema.parse(res.json());
        expect(bundle.managedToolPolicies).toHaveLength(2);

        const claudeFile = bundle.managedToolPolicies!.find((f) => f.tool === 'claude-code');
        const codexFile = bundle.managedToolPolicies!.find((f) => f.tool === 'codex');
        expect(claudeFile).toBeDefined();
        expect(codexFile).toBeDefined();

        expect(claudeFile!.filename).toBe('managed-settings.json');
        expect(claudeFile!.format).toBe('json');
        expect(claudeFile!.targetPath).toBe(expectedClaudePaths[targetOs]);
        expect(claudeFile!.targetPath).not.toContain('ProgramData');
        const parsedClaude = JSON.parse(claudeFile!.content) as {
          env: Record<string, string>;
          permissions: { deny: string[]; disableBypassPermissionsMode: string };
          allowManagedMcpServersOnly?: boolean;
          allowedMcpServers?: unknown[];
        };
        expect(parsedClaude.env).toEqual({
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        });
        expect(parsedClaude.permissions.deny).toEqual([
          'Read(./.env)',
          'Read(./.env.*)',
          'Read(**/.env)',
          'Read(**/.env.*)',
          'Read(./secrets/**)',
          'Read(**/secrets/**)',
          'Read(~/.config/antigravity/*.key)',
          'Read(~/.gemini/config/config.json)',
          'Read(~/.config/antigravity/gateway.env)',
          'Read(~/.config/antigravity/credentials.enc)',
          'Read(%LOCALAPPDATA%\\Antigravity\\**)',
          'Read(~/.ssh/**)',
          'Read(/etc/shadow)',
        ]);
        expect(parsedClaude.permissions.disableBypassPermissionsMode).toBe('disable');
        expect(parsedClaude.allowManagedMcpServersOnly).toBeUndefined();
        expect(parsedClaude.allowedMcpServers).toBeUndefined();

        expect(codexFile!.filename).toBe('requirements.toml');
        expect(codexFile!.format).toBe('toml');
        expect(codexFile!.targetPath).toBe(expectedCodexPaths[targetOs]);
        expect(codexFile!.content).not.toContain('\u2014');
        expect(codexFile!.content).toContain('allowed_approval_policies = ["on-request"]');
        expect(codexFile!.content).toContain('[permissions.filesystem]');
        expect(codexFile!.content).toContain('deny_read = [');
        expect(codexFile!.content).not.toContain('deny_read_paths');
        expect(codexFile!.content).toContain('"~/.config/antigravity/*.key"');
        expect(codexFile!.content).toContain('"~/.gemini/config/config.json"');
        expect(codexFile!.content).toContain('"~/.config/antigravity/gateway.env"');
        expect(codexFile!.content).toContain('"~/.config/antigravity/credentials.enc"');
        expect(codexFile!.content).toContain('"%LOCALAPPDATA%\\\\Antigravity\\\\**"');
        expect(codexFile!.content).toContain('"/etc/shadow"');

        const claudeB64 = Buffer.from(claudeFile!.content, 'utf8').toString('base64');
        const codexB64 = Buffer.from(codexFile!.content, 'utf8').toString('base64');
        const script = bundle.installScriptContent;
        expect(script).toContain(claudeB64);
        expect(script).toContain(codexB64);
        expect(script).not.toMatch(/(?<![a-zA-Z0-9_-])settings\.json/);
        expect(script).not.toContain('.claude/settings.json');
        expect(script).not.toContain('.codex/config.toml');
        expect(script).not.toContain('config.toml');
        expect(script).not.toContain('chown');
        expect(script).not.toContain('admin_settings.json');

        if (targetOs === 'macos') {
          expect(script).toContain('chmod 0755 "${TMP_DIR}"');
          expect(script).toContain('install -o root -g wheel -m 0644');
          expect(script).toContain(expectedClaudePaths.macos);
          expect(script).toContain(expectedCodexPaths.macos);
          expect(script).toContain(`${expectedClaudePaths.macos}.agy-recommended`);
          expect(script).toContain(`${expectedCodexPaths.macos}.agy-recommended`);
          expect(script).toContain('[WARN] Existing file preserved; review and merge');
          const scriptFile = path.join(tmpDir, `${mode}-macos.sh`);
          fs.writeFileSync(scriptFile, script, 'utf8');
          execFileSync('bash', ['-n', scriptFile]);
        } else if (targetOs === 'linux') {
          expect(script).toContain('chmod 0755 "${TMP_DIR}"');
          expect(script).toContain('install -o root -g root -m 0644');
          expect(script).toContain(expectedClaudePaths.linux);
          expect(script).toContain(expectedCodexPaths.linux);
          expect(script).toContain(`${expectedClaudePaths.linux}.agy-recommended`);
          expect(script).toContain(`${expectedCodexPaths.linux}.agy-recommended`);
          expect(script).toContain('[WARN] Existing file preserved; review and merge');
          expect(script).not.toContain('`');
          const scriptFile = path.join(tmpDir, `${mode}-linux.sh`);
          fs.writeFileSync(scriptFile, script, 'utf8');
          execFileSync('bash', ['-n', scriptFile]);
        } else {
          expect(script).toContain("Join-Path $env:ProgramFiles 'ClaudeCode'");
          expect(script).toContain("Join-Path $ClaudePolicyDir 'managed-settings.json'");
          expect(script).toContain("Join-Path $env:ProgramData 'OpenAI\\Codex\\requirements.toml'");
          expect(script).toContain('.agy-recommended');
          expect(script).toContain('[WARN] Existing file preserved; review and merge');
          expect(script).toContain('if ($LASTEXITCODE -ne 0)');
          expect(script).toContain('New-Item -ItemType Directory');
          expect(script).toContain('UTF8Encoding($false)');
        }
      }
    }

    // Legacy broker mode records includeToolPolicies in audit, notes separate deployment, and omits write snippet from script
    const nonExtensionPolicyNote =
      'Optional managed tool policy files (managed-settings.json and requirements.toml) are returned in managedToolPolicies; deploy them to their targetPath locations separately or switch to extension_only or extension_and_agent mode to write them automatically from the install script.';
    const brokerWithPoliciesRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=broker&includeSafety=false&includeToolPolicies=true',
      headers: { cookie: adminCookie },
    });
    expect(brokerWithPoliciesRes.statusCode, brokerWithPoliciesRes.body).toBe(200);
    const brokerWithPolicies = MdmBundleResponseSchema.parse(brokerWithPoliciesRes.json());
    expect(brokerWithPolicies.managedToolPolicies).toHaveLength(2);
    expect(brokerWithPolicies.installScriptContent).not.toContain('managed-settings.json');
    expect(brokerWithPolicies.notes).toContain(nonExtensionPolicyNote);

    const brokerWithoutPoliciesRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=broker&includeSafety=false',
      headers: { cookie: adminCookie },
    });
    expect(brokerWithoutPoliciesRes.statusCode, brokerWithoutPoliciesRes.body).toBe(200);
    const brokerWithoutPolicies = MdmBundleResponseSchema.parse(brokerWithoutPoliciesRes.json());
    expect(brokerWithoutPolicies.managedToolPolicies).toBeUndefined();
    expect(brokerWithoutPolicies.notes).not.toContain(nonExtensionPolicyNote);

    const mdmAudits = await built.services.repo.listAdminAuditEvents({
      action: 'ops.mdm_bundle_download',
      limit: 20,
    });
    expect(mdmAudits.events).toHaveLength(10);

    const parsedAfters = mdmAudits.events.map((e) => ({
      targetId: e.targetId,
      after: JSON.parse(e.afterJson!) as Record<string, unknown>,
    }));
    const falseMac = parsedAfters.filter(
      (entry) =>
        entry.targetId === 'macos:extension_only' && entry.after.includeToolPolicies === false,
    );
    expect(falseMac).toHaveLength(2);
    const trueMac = parsedAfters.find(
      (entry) =>
        entry.targetId === 'macos:extension_only' && entry.after.includeToolPolicies === true,
    );
    expect(trueMac?.after).toEqual({
      os: 'macos',
      mode: 'extension_only',
      teamId: null,
      buId: null,
      includeSafety: false,
      includeToolPolicies: true,
    });
    const trueBroker = parsedAfters.find(
      (entry) => entry.targetId === 'linux:broker' && entry.after.includeToolPolicies === true,
    );
    expect(trueBroker?.after).toEqual({
      os: 'linux',
      mode: 'broker',
      teamId: null,
      buId: null,
      includeSafety: false,
      includeToolPolicies: true,
    });
    const falseBroker = parsedAfters.find(
      (entry) => entry.targetId === 'linux:broker' && entry.after.includeToolPolicies === false,
    );
    expect(falseBroker?.after).toEqual({
      os: 'linux',
      mode: 'broker',
      teamId: null,
      buId: null,
      includeSafety: false,
      includeToolPolicies: false,
    });
  });
});
