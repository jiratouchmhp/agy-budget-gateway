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
  SetupManifestResponseSchema,
  type BrokerClaudeCodeSettings,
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

const BINARY_FILENAMES = [
  'agy-connect-darwin-arm64',
  'agy-connect-darwin-amd64',
  'agy-connect-linux-amd64',
  'agy-connect-linux-arm64',
  'agy-connect-windows-amd64.exe',
  'agy-connect-windows-arm64.exe',
] as const;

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

describe('Release 1: Multi-tool Claude Code and optional terminal agent contracts', () => {
  it('defaults all seven ops_settings columns to off or null and keeps PG, schema.sql, and SQLite DDL in sync', async () => {
    expect(DEFAULT_CLIENT_LATEST_VERSION).toBe('1.9.0');
    const dockerfile = fs.readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
    expect(dockerfile.match(/ARG AGY_CONNECT_VERSION=1\.9\.0/g)).toHaveLength(2);

    expect(DEFAULT_OPS_SETTINGS.claudeCodeEnabled).toBe(false);
    expect(DEFAULT_OPS_SETTINGS.distTerminalAgentEnabled).toBe(false);
    expect(DEFAULT_OPS_SETTINGS.claudeCodeDefaultModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.claudeCodeSmallTaskModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.claudeCodeOpusModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.claudeCodeSonnetModelId).toBeNull();
    expect(DEFAULT_OPS_SETTINGS.claudeCodeDisableNonessentialTraffic).toBe(false);

    const schemaSql = fs.readFileSync(new URL('../../../../db/schema.sql', import.meta.url), 'utf8');
    const pgSrc = fs.readFileSync(new URL('../db/pgRepository.ts', import.meta.url), 'utf8');
    const sqliteSrc = fs.readFileSync(new URL('../db/repository.ts', import.meta.url), 'utf8');

    const pgAlters = [
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS dist_terminal_agent_enabled BOOLEAN NOT NULL DEFAULT FALSE;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_enabled BOOLEAN NOT NULL DEFAULT FALSE;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_default_model_id TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_small_task_model_id TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_opus_model_id TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_sonnet_model_id TEXT;',
      'ALTER TABLE ops_settings ADD COLUMN IF NOT EXISTS claude_code_disable_nonessential_traffic BOOLEAN NOT NULL DEFAULT FALSE;',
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
    expect(pgCols.length).toBe(pgPlaceholders.length + 2);

    const sqliteInsert = sqliteSrc.match(
      /INSERT INTO ops_settings \(([\s\S]*?)\) VALUES \(([\s\S]*?)\)\s*ON CONFLICT\(id\) DO UPDATE SET/,
    );
    expect(sqliteInsert).not.toBeNull();
    const sqliteCols = sqliteInsert![1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const sqliteMarks = (sqliteInsert![2].match(/\?/g) ?? []).length;
    expect(sqliteCols.length).toBe(sqliteMarks + 1);

    // SQLite fresh init + upgrade migration after dropping the 7 new columns
    const tmpDir = makeTempDir('agy-r1-cc-mig-');
    const dbPath = path.join(tmpDir, 'upgrade.db');
    const first = new SqliteControlPlaneRepository(dbPath);
    await first.init();
    const initial = await first.getOpsSettings();
    expect(OpsSettingsSchema.parse(initial)).toMatchObject({
      claudeCodeEnabled: false,
      distTerminalAgentEnabled: false,
      claudeCodeDefaultModelId: null,
      claudeCodeSmallTaskModelId: null,
      claudeCodeOpusModelId: null,
      claudeCodeSonnetModelId: null,
      claudeCodeDisableNonessentialTraffic: false,
    });
    await first.upsertOpsSettings({
      claudeCodeEnabled: true,
      distTerminalAgentEnabled: true,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeOpusModelId: 'claude-opus-4-5',
      claudeCodeSonnetModelId: 'claude-sonnet-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });
    await first.close();

    const rawDb = new DatabaseSync(dbPath);
    try {
      for (const col of [
        'dist_terminal_agent_enabled',
        'claude_code_enabled',
        'claude_code_default_model_id',
        'claude_code_small_task_model_id',
        'claude_code_opus_model_id',
        'claude_code_sonnet_model_id',
        'claude_code_disable_nonessential_traffic',
      ]) {
        rawDb.exec(`ALTER TABLE ops_settings DROP COLUMN ${col};`);
      }
    } finally {
      rawDb.close();
    }

    const upgraded = new SqliteControlPlaneRepository(dbPath);
    await upgraded.init();
    const afterUpgrade = await upgraded.getOpsSettings();
    expect(afterUpgrade).toMatchObject({
      claudeCodeEnabled: false,
      distTerminalAgentEnabled: false,
      claudeCodeDefaultModelId: null,
      claudeCodeSmallTaskModelId: null,
      claudeCodeOpusModelId: null,
      claudeCodeSonnetModelId: null,
      claudeCodeDisableNonessentialTraffic: false,
    });
    await upgraded.close();
  });

  it('validates models, persists partial updates, syncs Redis, audits diffs, and feeds broker, manifest, capabilities, portal, and MDM bundles', async () => {
    const tmpDir = makeTempDir('agy-r1-cc-api-');
    const dbPath = path.join(tmpDir, 'control-plane.db');
    const downloadsDir = path.join(tmpDir, 'downloads');
    fs.mkdirSync(downloadsDir, { recursive: true });

    const expectedBinaryHashes = new Map<string, string>();
    for (const filename of BINARY_FILENAMES) {
      const payload = Buffer.from(`mock-binary-payload-for-${filename}`, 'utf8');
      fs.writeFileSync(path.join(downloadsDir, filename), payload);
      expectedBinaryHashes.set(
        filename,
        crypto.createHash('sha256').update(payload).digest('hex'),
      );
    }

    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: dbPath,
        authMode: 'self_serve',
        seedMode: 'none',
        sessionSecret: 'test-session-secret-r1-cc-1234567890',
        citizenIdPepper: 'test-citizen-pepper-r1-cc-1234567890',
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

    for (const modelId of ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-5']) {
      await built.services.repo.createModel({
        modelId,
        displayName: modelId,
        provider: 'anthropic',
        tier: modelId.includes('haiku') ? 'flash' : 'pro',
        enabled: true,
        inputUsdPer1m: 1,
        outputUsdPer1m: 2,
      });
    }

    // Default manifest has channels.terminalAgent = false and all 6 binary artifacts with sha256 + downloadUrl
    const initialManifestRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(initialManifestRes.statusCode).toBe(200);
    const initialManifest = SetupManifestResponseSchema.parse(initialManifestRes.json());
    expect(initialManifest.channels.terminalAgent).toBe(false);
    expect(initialManifest.channels.pipeToShell).toBe(false);
    const binaryArtifacts = initialManifest.artifacts.filter((a) => a.kind === 'binary');
    expect(binaryArtifacts).toHaveLength(6);
    for (const artifact of binaryArtifacts) {
      expect(artifact.available).toBe(true);
      expect(artifact.sha256).toBe(expectedBinaryHashes.get(artifact.filename));
      expect(artifact.downloadUrl).toMatch(
        new RegExp(
          `^${initialManifest.controlPlaneUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/api/v1/setup/binary/(darwin|linux|windows)/(arm64|amd64)$`,
        ),
      );
    }

    // Validate all 4 claudeCode*ModelId fields fail with 400 MODEL_NOT_FOUND
    for (const field of [
      'claudeCodeDefaultModelId',
      'claudeCodeSmallTaskModelId',
      'claudeCodeOpusModelId',
      'claudeCodeSonnetModelId',
    ] as const) {
      const badRes = await built.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: { cookie: adminCookie },
        payload: { [field]: 'missing-model-id' },
      });
      expect(badRes.statusCode).toBe(400);
      expect(badRes.json().code).toBe('MODEL_NOT_FOUND');
    }

    // Enable Claude Code and terminal agent with model IDs
    const updateRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        claudeCodeEnabled: true,
        distTerminalAgentEnabled: true,
        claudeCodeDefaultModelId: ' claude-sonnet-4-5 ',
        claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
        claudeCodeOpusModelId: 'claude-opus-4-5',
        claudeCodeSonnetModelId: 'claude-sonnet-4-5',
        claudeCodeDisableNonessentialTraffic: true,
      },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json()).toMatchObject({
      claudeCodeEnabled: true,
      distTerminalAgentEnabled: true,
      allowPipeToShellInstallers: false,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeOpusModelId: 'claude-opus-4-5',
      claudeCodeSonnetModelId: 'claude-sonnet-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });

    // Partial update preserves omitted fields
    const partialRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: { cacheTargetPct: 73 },
    });
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.json()).toMatchObject({
      cacheTargetPct: 73,
      claudeCodeEnabled: true,
      distTerminalAgentEnabled: true,
      allowPipeToShellInstallers: false,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeOpusModelId: 'claude-opus-4-5',
      claudeCodeSonnetModelId: 'claude-sonnet-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });

    // Redis sync agy:ops:settings
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      claude_code_enabled: 'true',
      claude_code_default_model_id: 'claude-sonnet-4-5',
      claude_code_small_task_model_id: 'claude-haiku-4-5',
      claude_code_opus_model_id: 'claude-opus-4-5',
      claude_code_sonnet_model_id: 'claude-sonnet-4-5',
      claude_code_disable_nonessential_traffic: 'true',
      allow_pipe_to_shell_installers: 'false',
    });

    // Admin audit event ops.settings_update recorded with before/after diff
    const settingsAudit = await built.services.repo.listAdminAuditEvents({
      action: 'ops.settings_update',
      limit: 10,
    });
    const enableEvent = settingsAudit.events.find((e) => {
      const after = e.afterJson ? (JSON.parse(e.afterJson) as Record<string, unknown>) : {};
      return after.claudeCodeEnabled === true;
    });
    expect(enableEvent).toBeDefined();
    expect(JSON.parse(enableEvent!.beforeJson!)).toMatchObject({
      claudeCodeEnabled: false,
      distTerminalAgentEnabled: false,
      claudeCodeDefaultModelId: null,
      claudeCodeDisableNonessentialTraffic: false,
    });
    expect(JSON.parse(enableEvent!.afterJson!)).toMatchObject({
      claudeCodeEnabled: true,
      distTerminalAgentEnabled: true,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });

    // allowPipeToShellInstallers stays locked off (403 on install script)
    const pipeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/install.sh',
    });
    expect(pipeRes.statusCode).toBe(403);

    // Manifest channels.terminalAgent reflects true
    const enabledManifestRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/setup/manifest',
    });
    expect(enabledManifestRes.statusCode).toBe(200);
    const enabledManifest = SetupManifestResponseSchema.parse(enabledManifestRes.json());
    expect(enabledManifest.channels.terminalAgent).toBe(true);
    expect(enabledManifest.channels.pipeToShell).toBe(false);

    // Capabilities and portal/me expose claudeCodeEnabled and distTerminalAgentEnabled
    const capsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/capabilities',
      headers: { cookie: adminCookie },
    });
    expect(capsRes.statusCode).toBe(200);
    const caps = OpsCapabilitiesSchema.parse(capsRes.json());
    expect(caps.claudeCodeEnabled).toBe(true);
    expect(caps.distTerminalAgentEnabled).toBe(true);
    expect(caps.claudeCodeDefaultModelId).toBe('claude-sonnet-4-5');
    expect(caps.claudeCodeDisableNonessentialTraffic).toBe(true);

    const portalRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/portal/me',
      headers: { cookie: adminCookie },
    });
    expect(portalRes.statusCode).toBe(200);
    const portalMe = portalRes.json() as PortalMeResponse;
    expect(portalMe.claudeCodeEnabled).toBe(true);
    expect(portalMe.distTerminalAgentEnabled).toBe(true);

    // Config export includes the new fields
    const exportRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/export-config',
      headers: { cookie: adminCookie },
    });
    expect(exportRes.statusCode).toBe(200);
    expect(exportRes.json().opsSettings).toMatchObject({
      claudeCodeEnabled: true,
      distTerminalAgentEnabled: true,
      claudeCodeDefaultModelId: 'claude-sonnet-4-5',
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeOpusModelId: 'claude-opus-4-5',
      claudeCodeSonnetModelId: 'claude-sonnet-4-5',
      claudeCodeDisableNonessentialTraffic: true,
    });

    // Broker /bootstrap/complete, /token, and /me/usage return claudeCodeSettings
    const expectedClaudeCode: BrokerClaudeCodeSettings = {
      enabled: true,
      defaultModelId: 'claude-sonnet-4-5',
      smallTaskModelId: 'claude-haiku-4-5',
      opusModelId: 'claude-opus-4-5',
      sonnetModelId: 'claude-sonnet-4-5',
      disableNonessentialTraffic: true,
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
      claudeCodeSettings: BrokerClaudeCodeSettings;
    };
    expect(bootBody.claudeCodeSettings).toEqual(expectedClaudeCode);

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
      claudeCodeSettings: BrokerClaudeCodeSettings;
    };
    expect(tokenBody.claudeCodeSettings).toEqual(expectedClaudeCode);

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
    expect(usageRes.json().claudeCodeSettings).toEqual(expectedClaudeCode);

    // MDM bundle invalid mode error mentions extension_and_agent
    const invalidModeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos?mode=bogus',
      headers: { cookie: adminCookie },
    });
    expect(invalidModeRes.statusCode).toBe(400);
    expect(invalidModeRes.json().code).toBe('INVALID_MODE');
    expect(String(invalidModeRes.json().error)).toContain('extension_and_agent');

    // MDM bundle extension_and_agent across macOS, Windows, Linux
    for (const targetOs of ['macos', 'windows', 'linux'] as const) {
      const res = await built.app.inject({
        method: 'GET',
        url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=extension_and_agent&teamId=${encodeURIComponent(team.teamId)}`,
        headers: { cookie: adminCookie },
      });
      expect(res.statusCode, res.body).toBe(200);
      const bundle = MdmBundleResponseSchema.parse(res.json());
      expect(bundle.mode).toBe('extension_and_agent');

      const script = bundle.installScriptContent;
      expect(script).toContain('managed_extension_settings.json');
      expect(script).toContain('/extension.vsix');
      expect(script).toContain('checksums.txt');
      expect(script).toContain('failing closed');
      expect(script).not.toMatch(/(?<![a-zA-Z0-9_])settings\.json/);
      expect(script).not.toContain('chown');
      expect(script).not.toContain('admin_settings.json');

      const detect = bundle.detectOrServiceContent ?? '';
      expect(detect).toContain('Installed:extension_and_agent:antigravity-gateway.agy-connect');

      if (targetOs === 'macos') {
        expect(script).toContain('chmod 0755 "${TMP_DIR}"');
        expect(script).toContain(
          'launchctl asuser "${CONSOLE_UID}" sudo -H -u "${CONSOLE_USER}" -- "$cli_bin" --install-extension "${VSIX_PATH}" --force',
        );
        expect(script).toContain('/binary/darwin/');
        expect(script).toContain('shasum -a 256');
        expect(script).toContain('/usr/local/bin/agy-connect');
        expect(script).not.toContain('service install');
        expect(script).toContain(
          'Background service setup runs when the user completes agy-connect login.',
        );
        expect(bundle.notes.join(' ')).not.toContain('service install');
        expect(detect).toContain('managed_extension_settings.json');
        expect(detect).toContain('/usr/local/bin/agy-connect');
        const installFile = path.join(tmpDir, bundle.installScriptFilename);
        const detectFile = path.join(tmpDir, bundle.detectOrServiceFilename ?? 'detect-macos.sh');
        fs.writeFileSync(installFile, script, 'utf8');
        fs.writeFileSync(detectFile, detect, 'utf8');
        execFileSync('bash', ['-n', installFile]);
        execFileSync('bash', ['-n', detectFile]);
      } else if (targetOs === 'windows') {
        expect(script).toContain('/binary/windows/');
        expect(script).toContain(
          "$env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64'",
        );
        expect(script).toContain('Get-FileHash');
        expect(script).toContain("$InstallBinDir = 'C:\\Program Files\\Antigravity'");
        expect(script).toContain('C:\\Program Files\\Antigravity\\agy-connect.exe');
        expect(script).toContain("[Environment]::GetEnvironmentVariable('Path', 'Machine')");
        expect(script).toContain('if ($PathParts -notcontains $InstallBinDir)');
        expect(script).toContain(
          "[Environment]::SetEnvironmentVariable('Path', $UpdatedPath, 'Machine')",
        );
        expect(script).not.toContain('service install');
        expect(script).toContain(
          'Background service setup runs when the user completes agy-connect login.',
        );
        expect(bundle.notes.join(' ')).not.toContain('service install');
        expect(detect).toContain('managed_extension_settings.json');
        expect(detect).toContain('C:\\Program Files\\Antigravity\\agy-connect.exe');
      } else {
        expect(script).toContain('chmod 0755 "${TMP_DIR}"');
        expect(script).toContain(
          'runuser -u "${TARGET_USER}" -- "${CLI_BIN}" --install-extension "${VSIX_PATH}" --force',
        );
        expect(script).toContain('/binary/linux/');
        expect(script).toContain('sha256sum');
        expect(script).toContain('/usr/local/bin/agy-connect');
        expect(script).not.toContain('service install');
        expect(script).toContain(
          'Background service setup runs when the user completes agy-connect login.',
        );
        expect(bundle.notes.join(' ')).not.toContain('service install');
        expect(script).not.toContain('`');
        expect(detect).toContain('managed_extension_settings.json');
        expect(detect).toContain('/usr/local/bin/agy-connect');
        const installFile = path.join(tmpDir, bundle.installScriptFilename);
        const detectFile = path.join(tmpDir, bundle.detectOrServiceFilename ?? 'detect-linux.sh');
        fs.writeFileSync(installFile, script, 'utf8');
        fs.writeFileSync(detectFile, detect, 'utf8');
        execFileSync('bash', ['-n', installFile]);
        execFileSync('bash', ['-n', detectFile]);
      }
    }

    // Also verify broker MDM bundle records audit event with includeSafety
    const brokerBundleRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/linux?mode=broker&includeSafety=false',
      headers: { cookie: adminCookie },
    });
    expect(brokerBundleRes.statusCode, brokerBundleRes.body).toBe(200);

    const mdmAudits = await built.services.repo.listAdminAuditEvents({
      action: 'ops.mdm_bundle_download',
      limit: 20,
    });
    expect(mdmAudits.events).toHaveLength(4);
    const macAudit = mdmAudits.events.find((e) => e.targetId === 'macos:extension_and_agent');
    expect(macAudit).toBeDefined();
    expect(macAudit!.targetType).toBe('mdm_bundle');
    expect(JSON.parse(macAudit!.afterJson!)).toEqual({
      os: 'macos',
      mode: 'extension_and_agent',
      teamId: team.teamId,
      buId: bu.buId,
      includeSafety: false,
      includeToolPolicies: false,
    });

    const brokerAudit = mdmAudits.events.find((e) => e.targetId === 'linux:broker');
    expect(brokerAudit).toBeDefined();
    expect(JSON.parse(brokerAudit!.afterJson!)).toEqual({
      os: 'linux',
      mode: 'broker',
      teamId: null,
      buId: null,
      includeSafety: false,
      includeToolPolicies: false,
    });

    // Clearing a Claude Code model ID via blank string or null persists and syncs empty string to Redis
    const clearRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      headers: { cookie: adminCookie },
      payload: {
        claudeCodeEnabled: false,
        claudeCodeDefaultModelId: '   ',
        claudeCodeOpusModelId: null,
        claudeCodeDisableNonessentialTraffic: false,
      },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json()).toMatchObject({
      claudeCodeEnabled: false,
      claudeCodeDefaultModelId: null,
      claudeCodeOpusModelId: null,
      claudeCodeSmallTaskModelId: 'claude-haiku-4-5',
      claudeCodeDisableNonessentialTraffic: false,
    });
    expect(hashes.get('agy:ops:settings')).toMatchObject({
      claude_code_enabled: 'false',
      claude_code_default_model_id: '',
      claude_code_opus_model_id: '',
      claude_code_small_task_model_id: 'claude-haiku-4-5',
      claude_code_disable_nonessential_traffic: 'false',
    });
  });
});
