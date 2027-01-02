import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Redis } from 'ioredis';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LAPTOP_SAFETY_POLICY,
  LaptopSafetyPolicySchema,
  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
  PROJECT_TEAM_ID_HEADER,
  PersonalUsageTeamOptionSchema,
  type BrokerPersonalUsageResponse,
  type EcP256PublicJwk,
  type LaptopSafetyPolicy,
  type MdmBundleResponse,
  type PortalMeResponse,
  type User,
} from '@agy/shared';
import {
  renderUnixAdminSettingsMergeSnippet,
  renderWindowsAdminSettingsMergeSnippet,
} from '../routes/setup.js';
import { computeAccessTokenHash, computeJwkThumbprint } from '../services/brokerCrypto.js';
import { getPeriodKeys } from '../services/budgetEngine.js';
import {
  buildBrokerPersonalUsage,
  readRequestedProjectTeamId,
  resolvePersonalUsageTeams,
} from '../services/personalUsageService.js';
import { SESSION_COOKIE_NAME, createSessionToken } from '../services/sessionAuth.js';
import { buildApp, type BuiltApp } from '../server.js';

function assertValidBash32(script: string): void {
  expect(script).not.toMatch(/\$\{[A-Za-z0-9_]+(?:,,|\^\^)\}/);
  expect(script).not.toContain('sed -i');
  expect(script).not.toMatch(/\b(?:readarray|mapfile)\b/);
  execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'pipe', 'pipe'] });
}

function createMockRedis() {
  const kv = new Map<string, string>();
  const hashes = new Map<string, Record<string, string>>();

  const mockRedis = {
    hset: async (key: string, fields: Record<string, string>) => {
      hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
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
          ops.push(() => hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields }));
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

  return { mockRedis, kv };
}

function generateDeviceKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const exported = publicKey.export({ format: 'jwk' });
  const publicJwk: EcP256PublicJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: String(exported.x),
    y: String(exported.y),
  };
  return { privateKey, publicKey, publicJwk, thumbprint: computeJwkThumbprint(publicJwk) };
}

async function createDpopProof(params: {
  keyPair: ReturnType<typeof generateDeviceKeyPair>;
  method: string;
  url: string;
  ath: string;
}): Promise<string> {
  return new SignJWT({
    jti: crypto.randomUUID(),
    htm: params.method.toUpperCase(),
    htu: params.url,
    iat: Math.floor(Date.now() / 1000),
    ath: params.ath,
  })
    .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk: params.keyPair.publicJwk })
    .sign(params.keyPair.privateKey);
}

async function buildSessionCookie(
  built: BuiltApp,
  user: Pick<User, 'userId' | 'email' | 'role'>,
): Promise<string> {
  const token = await createSessionToken(user, built.services.sessionSecret);
  return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
}

async function enrollDeviceDirectly(built: BuiltApp, user: User) {
  const keyPair = generateDeviceKeyPair();
  const refreshExpiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
  const device = await built.services.repo.createEnrolledDevice({
    userId: user.userId,
    deviceName: `${user.userId}-laptop`,
    os: 'linux',
    arch: 'amd64',
    clientVersion: '1.3.0',
    publicJwkJson: JSON.stringify(keyPair.publicJwk),
    jwkThumbprint: keyPair.thumbprint,
    refreshTokenHash: built.services.brokerCrypto.hashOpaqueToken(
      `rt_${crypto.randomBytes(24).toString('base64url')}`,
    ),
    refreshExpiresAt,
  });
  const accessToken = await built.services.brokerCrypto.signBrokerAccessToken({
    user,
    deviceId: device.deviceId,
    jwkThumbprint: keyPair.thumbprint,
    ttlSeconds: 900,
    cohortExpiresAt: null,
  });
  return { device, keyPair, accessToken };
}

function makeFakeBinDir(tempDirs: string[], includeTools: Array<'jq' | 'python3'>): string {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-merge-bin-'));
  tempDirs.push(binDir);
  const coreBins = ['bash', 'mkdir', 'printf', 'base64', 'grep', 'tr', 'wc', 'cp', 'rm', 'mktemp'];
  for (const name of [...coreBins, ...includeTools]) {
    const resolved = spawnSync('which', [name], { encoding: 'utf8' }).stdout.trim();
    if (resolved) {
      fs.symlinkSync(resolved, path.join(binDir, name));
    }
  }
  // Stub `install` so tests can run unprivileged without chown to root.
  const installStub = `#!/usr/bin/env bash
set -euo pipefail
src=""
dst=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|-g|-m) shift 2 ;;
    *) src="$1"; dst="$2"; shift 2 ;;
  esac
done
cp "$src" "$dst"
`;
  const installPath = path.join(binDir, 'install');
  fs.writeFileSync(installPath, installStub, { mode: 0o755 });
  return binDir;
}

function runUnixMergeSnippet(params: {
  tempDirs: string[];
  existingContent?: string | Buffer | null;
  incomingObj: unknown;
  tools: Array<'jq' | 'python3'>;
}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-merge-work-'));
  params.tempDirs.push(workDir);
  const targetDir = path.join(workDir, 'etc-antigravity');
  const targetFile = path.join(targetDir, 'admin_settings.json');
  const tmpDir = path.join(workDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  if (params.existingContent !== undefined && params.existingContent !== null) {
    fs.mkdirSync(targetDir, { recursive: true });
    if (Buffer.isBuffer(params.existingContent)) {
      fs.writeFileSync(targetFile, params.existingContent);
    } else {
      fs.writeFileSync(targetFile, params.existingContent, 'utf8');
    }
  }
  const b64 = Buffer.from(`${JSON.stringify(params.incomingObj, null, 2)}\n`, 'utf8').toString(
    'base64',
  );
  const snippet = renderUnixAdminSettingsMergeSnippet({
    os: 'linux',
    adminSettingsJsonB64: b64,
  });
  const binDir = makeFakeBinDir(params.tempDirs, params.tools);
  const fullScript = `#!/usr/bin/env bash
set -euo pipefail
export PATH="${binDir}"
TARGET_DIR="${targetDir}"
TARGET_FILE="${targetFile}"
TMP_DIR="${tmpDir}"
${snippet}
`;
  const result = spawnSync('bash', ['-c', fullScript], {
    encoding: 'utf8',
    env: { PATH: binDir },
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    targetFile,
  };
}

describe('#92 Laptop safety & #93 Project budgets', () => {
  let built: BuiltApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    if (built) {
      await built.app.close();
      built = null;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  async function createApp(opts?: {
    sqlitePath?: string;
    authMode?: 'self_serve' | 'dev_open' | 'gcp_identity';
    trustIapHeaders?: boolean;
    oidcEnforce?: boolean;
    redis?: Redis;
  }) {
    built = await buildApp(
      {
        sqlitePath: opts?.sqlitePath ?? ':memory:',
        authMode: opts?.authMode ?? 'self_serve',
        trustIapHeaders: opts?.trustIapHeaders ?? false,
        oidcEnforce: opts?.oidcEnforce ?? false,
        seedMode: 'bootstrap',
        sessionSecret: 'test-session-secret-laptop-safety-and-projects-01',
        citizenIdPepper: 'test-pepper-laptop-safety-and-projects-01',
        controlPlaneHost: 'https://cp.example.test',
        gatewayPublicHost: 'https://gw.example.test',
        logLevel: 'silent',
      },
      opts?.redis ? { redisClient: opts.redis } : undefined,
    );
    const orgs = await built.services.repo.listOrganizations();
    const bus = await built.services.repo.listBusinessUnits();
    const teams = await built.services.repo.listTeams();
    const org = orgs[0];
    const bu = bus[0];
    const primaryTeam = teams[0];
    const orgAdmin = await built.services.repo.createUser({
      email: 'admin@example.test',
      displayName: 'Org Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: primaryTeam.teamId,
      role: 'org_admin',
      status: 'active',
    });
    const buAdmin = await built.services.repo.createUser({
      email: 'buadmin@example.test',
      displayName: 'BU Admin',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: primaryTeam.teamId,
      role: 'bu_admin',
      status: 'active',
    });
    const manager = await built.services.repo.createUser({
      email: 'manager@example.test',
      displayName: 'Team Manager',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: primaryTeam.teamId,
      role: 'team_manager',
      status: 'active',
    });
    const developer = await built.services.repo.createUser({
      email: 'dev@example.test',
      displayName: 'Developer One',
      orgId: org.orgId,
      buId: bu.buId,
      teamId: primaryTeam.teamId,
      role: 'developer',
      status: 'active',
    });
    return { built, org, bu, primaryTeam, orgAdmin, buAdmin, manager, developer };
  }

  describe('#92 Laptop safety standalone download and policy updates', () => {
    it('enforces admin authentication and RBAC on GET /api/v1/setup/admin-settings.json', async () => {
      const { built: appCtx, orgAdmin, buAdmin, manager, developer } = await createApp({
        authMode: 'self_serve',
      });

      const unauth = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/setup/admin-settings.json',
      });
      expect(unauth.statusCode).toBe(401);

      const devCookie = await buildSessionCookie(appCtx, developer);
      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: { cookie: devCookie },
          })
        ).statusCode,
      ).toBe(403);

      const mgrCookie = await buildSessionCookie(appCtx, manager);
      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: { cookie: mgrCookie },
          })
        ).statusCode,
      ).toBe(403);

      const buCookie = await buildSessionCookie(appCtx, buAdmin);
      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: { cookie: buCookie },
          })
        ).statusCode,
      ).toBe(200);

      const adminCookie = await buildSessionCookie(appCtx, orgAdmin);
      const okRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/setup/admin-settings.json',
        headers: { cookie: adminCookie },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.headers['content-disposition']).toBe('attachment; filename="admin_settings.json"');
      expect(okRes.headers['cache-control']).toBe('no-store');
      expect(okRes.headers['x-content-type-options']).toBe('nosniff');
      expect(String(okRes.headers['content-type'])).toContain('application/json');

      const body = JSON.parse(okRes.body);
      expect(Object.keys(body).sort()).toEqual([
        'agentControls',
        'browserControls',
        'mcpControls',
        'pluginControls',
      ]);
      expect(body.agentControls).toEqual({ permissionPreset: 'default' });
      expect(body.browserControls).toEqual({
        browserEnabled: true,
        javascriptExecutionPolicy: 'not_enforced',
        actuationAllowedUrls: [],
      });
      expect(body.mcpControls).toEqual({ mcpEnabled: true });
      expect('mcpAllowlist' in body.mcpControls).toBe(false);
      expect(body.pluginControls).toEqual({
        pluginsDisabled: false,
        marketplaceDisabled: false,
      });
    });

    it('accepts trusted IAP admin identity and rejects inactive IAP accounts', async () => {
      const { built: appCtx, org, bu, primaryTeam, orgAdmin } = await createApp({
        authMode: 'gcp_identity',
        trustIapHeaders: true,
        oidcEnforce: true,
      });
      const suspended = await appCtx.services.repo.createUser({
        email: 'suspended-admin@example.test',
        displayName: 'Suspended Admin',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: primaryTeam.teamId,
        role: 'org_admin',
        status: 'suspended',
      });

      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
          })
        ).statusCode,
      ).toBe(401);

      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: {
              'x-goog-authenticated-user-email': `accounts.google.com:${suspended.email}`,
            },
          })
        ).statusCode,
      ).toBe(403);

      expect(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: {
              'x-goog-authenticated-user-email': `accounts.google.com:${orgAdmin.email}`,
            },
          })
        ).statusCode,
      ).toBe(200);
    });

    it('updates via PUT /api/v1/ops/settings, records audit events, validates inputs, and fails closed on corrupt policy', async () => {
      const { built: appCtx, orgAdmin } = await createApp({ authMode: 'self_serve' });
      const adminCookie = await buildSessionCookie(appCtx, orgAdmin);
      const csrfHeaders = {
        cookie: adminCookie,
        host: 'cp.example.test',
        origin: 'https://cp.example.test',
        'x-forwarded-proto': 'https',
      };

      const customPolicy: LaptopSafetyPolicy = {
        agentControls: {
          permissionPreset: 'request_review',
          remotePermissionPreset: 'default',
        },
        browserControls: {
          browserEnabled: false,
          javascriptExecutionPolicy: 'disabled',
          actuationAllowedUrls: ['https://*.example.com/*', 'http://localhost:3000/*'],
        },
        mcpControls: {
          mcpEnabled: true,
          mcpAllowlist: {
            mcpServers: {
              local_servers: [{ id: 'git-local', command: 'npx', args: ['-y', 'mcp-git'] }],
              remote_servers: [{ id: 'docs-remote', url: 'https://mcp.example.com/sse' }],
            },
          },
        },
        pluginControls: {
          pluginsDisabled: true,
          marketplaceDisabled: false,
        },
      };

      const putRes = await appCtx.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: csrfHeaders,
        payload: { laptopSafetyPolicy: customPolicy },
      });
      expect(putRes.statusCode).toBe(200);

      const dlRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/setup/admin-settings.json',
        headers: { cookie: adminCookie },
      });
      expect(dlRes.statusCode).toBe(200);
      expect(JSON.parse(dlRes.body)).toEqual({
        agentControls: {
          permissionPreset: 'request_review',
          remotePermissionPreset: 'default',
        },
        browserControls: {
          browserEnabled: false,
          javascriptExecutionPolicy: 'disabled',
          actuationAllowedUrls: ['https://*.example.com/*', 'http://localhost:3000/*'],
        },
        mcpControls: {
          mcpEnabled: true,
          mcpAllowlist: {
            mcpServers: {
              local_servers: [{ id: 'git-local', command: 'npx', args: ['-y', 'mcp-git'] }],
              remote_servers: [{ id: 'docs-remote', url: 'https://mcp.example.com/sse' }],
            },
          },
        },
        pluginControls: {
          pluginsDisabled: true,
          marketplaceDisabled: true,
        },
      });

      const audit = await appCtx.services.repo.listAdminAuditEvents({
        action: 'ops.settings_update',
        limit: 5,
      });
      expect(audit.events.some((ev) => ev.summary.includes('laptopSafetyPolicy'))).toBe(true);

      // Disabling MCP omits mcpAllowlist from the rendered download.
      const disableMcpRes = await appCtx.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: csrfHeaders,
        payload: {
          laptopSafetyPolicy: {
            ...customPolicy,
            mcpControls: {
              mcpEnabled: false,
              mcpAllowlist: customPolicy.mcpControls.mcpAllowlist,
            },
          },
        },
      });
      expect(disableMcpRes.statusCode).toBe(200);
      const afterDisable = JSON.parse(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: { cookie: adminCookie },
          })
        ).body,
      );
      expect(afterDisable.mcpControls).toEqual({ mcpEnabled: false });

      // Invalid values are rejected with 400 (no 'off' preset, no duplicate IDs, no bad URLs,
      // no unknown keys, and no ASCII control chars in server IDs or line breaks/NULs in args).
      for (const badPolicy of [
        { agentControls: { permissionPreset: 'off' } },
        { browserControls: { actuationAllowedUrls: ['javascript:alert(1)'] } },
        {
          mcpControls: {
            mcpAllowlist: { mcpServers: { local_servers: [{ id: 'dup' }, { id: 'dup' }] } },
          },
        },
        { blockedDomains: ['evil.example'] },
        { agentControls: { permissionPreset: 'default', extraField: true } },
        {
          mcpControls: {
            mcpAllowlist: { mcpServers: { local_servers: [{ id: 'bad\x1bid' }] } },
          },
        },
        {
          mcpControls: {
            mcpAllowlist: { mcpServers: { remote_servers: [{ id: 'bad\tid' }] } },
          },
        },
        {
          mcpControls: {
            mcpAllowlist: {
              mcpServers: { local_servers: [{ id: 'ok', args: ['--flag\nvalue'] }] },
            },
          },
        },
      ]) {
        expect(LaptopSafetyPolicySchema.safeParse(badPolicy).success).toBe(false);
        const badRes = await appCtx.app.inject({
          method: 'PUT',
          url: '/api/v1/ops/settings',
          headers: csrfHeaders,
          payload: { laptopSafetyPolicy: badPolicy },
        });
        expect(badRes.statusCode).toBe(400);
      }

      // Reset via null restores default permissionPreset='default'.
      const resetRes = await appCtx.app.inject({
        method: 'PUT',
        url: '/api/v1/ops/settings',
        headers: csrfHeaders,
        payload: { laptopSafetyPolicy: null },
      });
      expect(resetRes.statusCode).toBe(200);
      const afterReset = JSON.parse(
        (
          await appCtx.app.inject({
            method: 'GET',
            url: '/api/v1/setup/admin-settings.json',
            headers: { cookie: adminCookie },
          })
        ).body,
      );
      expect(afterReset.agentControls.permissionPreset).toBe(
        DEFAULT_LAPTOP_SAFETY_POLICY.agentControls.permissionPreset,
      );

      // Corrupt policy injected below repo layer fails closed instead of serving invalid JSON.
      const realGetOps = appCtx.services.repo.getOpsSettings.bind(appCtx.services.repo);
      vi.spyOn(appCtx.services.repo, 'getOpsSettings').mockResolvedValueOnce({
        ...(await realGetOps()),
        laptopSafetyPolicy: {
          agentControls: { permissionPreset: 'off' },
        } as unknown as LaptopSafetyPolicy,
      });
      const failClosedRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/setup/admin-settings.json',
        headers: { cookie: adminCookie },
      });
      expect(failClosedRes.statusCode).toBe(500);
      expect(failClosedRes.json().code).toBe('INVALID_LAPTOP_SAFETY_POLICY');
    });

    it('fails closed with HTTP 500 on direct SQLite laptop_safety_policy_json corruption (B2)', async () => {
      const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-corrupt-safety-'));
      tempDirs.push(dbDir);
      const dbPath = path.join(dbDir, 'control-plane.db');
      const { built: appCtx, orgAdmin } = await createApp({
        sqlitePath: dbPath,
        authMode: 'self_serve',
      });
      const adminCookie = await buildSessionCookie(appCtx, orgAdmin);
      await appCtx.services.repo.getOpsSettings();

      const setRawPolicy = (raw: string) => {
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE ops_settings SET laptop_safety_policy_json = ? WHERE id = 'default'")
            .run(raw);
        } finally {
          rawDb.close();
        }
      };

      for (const corruptRaw of [
        '{not-json',
        '{"agentControls":{"permissionPreset":"bogus"}}',
        '{"blockedDomains":["evil.example"]}',
        'null',
        '[]',
      ]) {
        setRawPolicy(corruptRaw);

        const dlRes = await appCtx.app.inject({
          method: 'GET',
          url: '/api/v1/setup/admin-settings.json',
          headers: { cookie: adminCookie },
        });
        expect(dlRes.statusCode, `raw=${corruptRaw}`).toBe(500);
        expect(dlRes.json().code).toBe('INVALID_LAPTOP_SAFETY_POLICY');

        const mdmRes = await appCtx.app.inject({
          method: 'GET',
          url: '/api/v1/ops/mdm-bundle/linux?mode=broker',
          headers: { cookie: adminCookie },
        });
        expect(mdmRes.statusCode, `mdm raw=${corruptRaw}`).toBe(500);
        expect(mdmRes.json().code).toBe('INVALID_LAPTOP_SAFETY_POLICY');

        // Unrelated callers still get safe defaults without crashing.
        expect((await appCtx.services.repo.getOpsSettings()).laptopSafetyPolicy).toEqual(
          DEFAULT_LAPTOP_SAFETY_POLICY,
        );
      }

      // direct_paygo without includeSafety still succeeds.
      const paygoRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-bundle/linux?mode=direct_paygo&gcpProjectId=sample-proj-01&gcpLocation=global',
        headers: { cookie: adminCookie },
      });
      expect(paygoRes.statusCode).toBe(200);
    });

    it('permits dev_open access without a cookie', async () => {
      const { built: appCtx } = await createApp({ authMode: 'dev_open' });
      const res = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/setup/admin-settings.json',
      });
      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).agentControls.permissionPreset).toBe('default');
    });
  });

  describe('#92 MDM kit generation and safe admin_settings.json merge', () => {
    it('includes safety keys in broker/mtls bundles, preserves direct_paygo default, and emits valid merge scripts', async () => {
      const { built: appCtx } = await createApp({ authMode: 'dev_open' });
      await appCtx.services.repo.upsertOpsSettings({
        laptopSafetyPolicy: {
          ...DEFAULT_LAPTOP_SAFETY_POLICY,
          agentControls: { permissionPreset: 'request_review' },
          pluginControls: { pluginsDisabled: false, marketplaceDisabled: true },
        },
      });

      for (const osName of ['macos', 'windows', 'linux'] as const) {
        for (const mode of ['broker', 'mtls'] as const) {
          const res = await appCtx.app.inject({
            method: 'GET',
            url: `/api/v1/ops/mdm-bundle/${osName}?mode=${mode}`,
          });
          expect(res.statusCode).toBe(200);
          const bundle = res.json() as MdmBundleResponse;
          const parsed = JSON.parse(bundle.adminSettingsJson);
          expect(parsed.agentControls).toEqual({ permissionPreset: 'request_review' });
          expect(parsed.browserControls).toBeDefined();
          expect(parsed.mcpControls).toEqual({ mcpEnabled: true });
          expect(parsed.pluginControls).toEqual({
            pluginsDisabled: false,
            marketplaceDisabled: true,
          });
          if (osName === 'windows') {
            const script = bundle.installScriptContent;
            expect(script).toContain('ConvertFrom-Json');
            expect(script).toContain('ConvertTo-Json -Depth 20');
            expect(script).toContain('Move-Item -LiteralPath $TempMerged');
            expect(script).toContain('refusing to overwrite');
            expect(script).not.toContain('WriteAllBytes($TargetFile');
            expect(script).toContain('icacls $TargetDir');
            const icaclsTempIdx = script.indexOf('icacls $TempMerged');
            const moveIdx = script.indexOf('Move-Item -LiteralPath $TempMerged');
            expect(icaclsTempIdx).toBeGreaterThan(-1);
            expect(moveIdx).toBeGreaterThan(icaclsTempIdx);
            expect(script.match(/if \(\$LASTEXITCODE -ne 0\)/g)?.length ?? 0).toBeGreaterThanOrEqual(
              2,
            );
          } else {
            assertValidBash32(bundle.installScriptContent);
            expect(bundle.installScriptContent).toContain('command -v jq');
            expect(bundle.installScriptContent).toContain('python3');
            expect(bundle.installScriptContent).toContain('refusing to overwrite');
            if (osName === 'macos') {
              expect(bundle.installScriptContent).toContain('base64 -D');
              expect(bundle.installScriptContent).toContain('xcode-select -p');
              expect(bundle.installScriptContent).toContain('install -o root -g wheel -m 0644');
              if (mode === 'broker') {
                expect(bundle.notes.join(' ')).toContain(
                  MINIMUM_ANTIGRAVITY_CLI_VERSION_FOR_LAPTOP_SAFETY,
                );
              }
            } else {
              expect(bundle.installScriptContent).toContain('base64 -d');
              expect(bundle.installScriptContent).toContain('install -o root -g root -m 0644');
            }
          }
        }
      }

      // direct_paygo stays backwards compatible unless includeSafety=true, and still merges safely.
      const paygoDefaultRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-bundle/linux?mode=direct_paygo&gcpProjectId=sample-proj-01&gcpLocation=global',
      });
      expect(paygoDefaultRes.statusCode).toBe(200);
      const paygoDefault = paygoDefaultRes.json() as MdmBundleResponse;
      expect(JSON.parse(paygoDefault.adminSettingsJson)).toEqual({
        gateway: { enabled: false },
        authControls: {
          disableConsumerLogin: true,
          gcpProjectId: 'sample-proj-01',
          gcpLocation: 'global',
          licenseType: 'paygo',
        },
      });
      assertValidBash32(paygoDefault.installScriptContent);
      expect(paygoDefault.installScriptContent).toContain('command -v jq');

      const paygoSafetyRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-bundle/linux?mode=direct_paygo&gcpProjectId=sample-proj-01&gcpLocation=global&includeSafety=true',
      });
      expect(paygoSafetyRes.statusCode).toBe(200);
      expect(JSON.parse(paygoSafetyRes.json().adminSettingsJson).agentControls).toEqual({
        permissionPreset: 'request_review',
      });

      // extension_only must not write admin_settings.json.
      const extRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/ops/mdm-bundle/macos?mode=extension_only',
      });
      expect(extRes.statusCode).toBe(200);
      expect(extRes.json().installScriptContent).not.toContain('admin_settings.json');
    });

    it('merges existing admin_settings.json cleanly with jq and python3, and fails closed otherwise', () => {
      const existing = {
        proxy: 'http://proxy.corp.example:8080',
        caCertPath: '/etc/ssl/certs/corp-ca.pem',
        featureControls: { experimentalFlag: false },
        gateway: { enabled: true, url: 'http://old.example' },
        agentControls: { permissionPreset: 'turbo', staleKey: true },
        mcpControls: {
          mcpEnabled: true,
          mcpAllowlist: { mcpServers: { local_servers: [{ id: 'old-server' }] } },
        },
      };
      const incoming = {
        gateway: { enabled: true, url: 'http://127.0.0.1:8787' },
        agentControls: { permissionPreset: 'default' },
        browserControls: {
          browserEnabled: true,
          javascriptExecutionPolicy: 'not_enforced',
          actuationAllowedUrls: [],
        },
        mcpControls: { mcpEnabled: true },
        pluginControls: { pluginsDisabled: false, marketplaceDisabled: false },
      };

      for (const tools of [['jq'] as Array<'jq' | 'python3'>, ['python3'] as Array<'jq' | 'python3'>]) {
        const res = runUnixMergeSnippet({
          tempDirs,
          existingContent: `${JSON.stringify(existing, null, 2)}\n`,
          incomingObj: incoming,
          tools,
        });
        expect(res.status, `tools=${tools.join(',')} stderr=${res.stderr}`).toBe(0);
        const merged = JSON.parse(fs.readFileSync(res.targetFile, 'utf8'));
        expect(merged).toEqual({
          proxy: 'http://proxy.corp.example:8080',
          caCertPath: '/etc/ssl/certs/corp-ca.pem',
          featureControls: { experimentalFlag: false },
          ...incoming,
        });
        expect('staleKey' in merged.agentControls).toBe(false);
        expect('mcpAllowlist' in merged.mcpControls).toBe(false);
      }

      // Fresh install and whitespace-only file succeed without jq or python3.
      const fresh = runUnixMergeSnippet({
        tempDirs,
        existingContent: null,
        incomingObj: incoming,
        tools: [],
      });
      expect(fresh.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(fresh.targetFile, 'utf8'))).toEqual(incoming);

      const blank = runUnixMergeSnippet({
        tempDirs,
        existingContent: '   \n\t\n',
        incomingObj: incoming,
        tools: [],
      });
      expect(blank.status).toBe(0);
      expect(JSON.parse(fs.readFileSync(blank.targetFile, 'utf8'))).toEqual(incoming);

      // Existing non-empty file with neither jq nor python3 fails closed and keeps original intact.
      const rawExisting = `${JSON.stringify(existing)}\n`;
      const noTools = runUnixMergeSnippet({
        tempDirs,
        existingContent: rawExisting,
        incomingObj: incoming,
        tools: [],
      });
      expect(noTools.status).not.toBe(0);
      expect(fs.readFileSync(noTools.targetFile, 'utf8')).toBe(rawExisting);

      // NUL-only file must fail closed (not be treated as blank and overwritten).
      const nulBytes = Buffer.from([0x00, 0x00, 0x00]);
      for (const tools of [['jq'] as Array<'jq' | 'python3'>, ['python3'] as Array<'jq' | 'python3'>]) {
        const nulRes = runUnixMergeSnippet({
          tempDirs,
          existingContent: nulBytes,
          incomingObj: incoming,
          tools,
        });
        expect(nulRes.status, `nul tools=${tools.join(',')}`).not.toBe(0);
        expect(fs.readFileSync(nulRes.targetFile).equals(nulBytes)).toBe(true);
      }

      // Invalid base64 payloads are rejected by both Unix and Windows merge snippet renderers (M3).
      for (const badB64 of ["abc'def", 'abc def', 'abc\ndef', 'abc===']) {
        expect(() =>
          renderUnixAdminSettingsMergeSnippet({ os: 'linux', adminSettingsJsonB64: badB64 }),
        ).toThrow('Invalid base64 payload for admin_settings.json');
        expect(() => renderWindowsAdminSettingsMergeSnippet(badB64)).toThrow(
          'Invalid base64 payload for admin_settings.json',
        );
      }

      // Invalid JSON or non-object JSON fails closed for both jq and python3.
      for (const badContent of ['{not-valid-json', '["array-not-object"]\n']) {
        for (const tools of [['jq'] as Array<'jq' | 'python3'>, ['python3'] as Array<'jq' | 'python3'>]) {
          const bad = runUnixMergeSnippet({
            tempDirs,
            existingContent: badContent,
            incomingObj: incoming,
            tools,
          });
          expect(bad.status, `bad=${badContent} tools=${tools.join(',')}`).not.toBe(0);
          expect(fs.readFileSync(bad.targetFile, 'utf8')).toBe(badContent);
        }
      }
    });
  });

  describe('#93 Project budgets personal usage selection and broker endpoint', () => {
    it('validates and prioritizes X-AGY-Team-Id header over query parameter', () => {
      expect(
        readRequestedProjectTeamId({
          headerValue: ' team-alpha:v1 ',
          queryValue: 'team-beta',
        }),
      ).toBe('team-alpha:v1');
      expect(
        readRequestedProjectTeamId({
          headerValue: '   ',
          queryValue: 'team-beta.2',
        }),
      ).toBe('team-beta.2');
      expect(readRequestedProjectTeamId({ headerValue: 'bad team id!' })).toBeNull();
      expect(readRequestedProjectTeamId({ queryValue: 'a'.repeat(65) })).toBeNull();
      expect(readRequestedProjectTeamId({})).toBeNull();
    });

    it('returns active primary + secondary teams, enforces membership, updates active team scope, and redacts developer dollars', async () => {
      const { mockRedis, kv } = createMockRedis();
      const { built: appCtx, org, bu, primaryTeam, orgAdmin, developer } = await createApp({
        authMode: 'self_serve',
        redis: mockRedis,
      });

      const projectsBu = await appCtx.services.repo.createBusinessUnit({
        buId: 'bu-client-projects',
        orgId: org.orgId,
        name: 'Client Projects',
      });
      await appCtx.services.repo.upsertBudgetPolicy('bu', projectsBu.buId, {
        monthlyUsdLimit: 50_000,
        dailyUsdLimit: null,
      });

      const projectTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-payments-rewrite',
        orgId: org.orgId,
        buId: projectsBu.buId,
        name: 'Payments Rewrite',
        managerEmail: orgAdmin.email,
        expiresAt: new Date(Date.now() + 60 * 86_400_000).toISOString(),
      });
      await appCtx.services.repo.upsertBudgetPolicy('team', projectTeam.teamId, {
        monthlyUsdLimit: 1000,
        dailyUsdLimit: null,
        downgradePct: 80,
        hardStopPct: 100,
      });

      const inactiveTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-archived',
        orgId: org.orgId,
        buId: projectsBu.buId,
        name: 'Archived Project',
        managerEmail: orgAdmin.email,
      });
      await appCtx.services.repo.updateTeam(inactiveTeam.teamId, { active: false });

      const expiredTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-expired',
        orgId: org.orgId,
        buId: projectsBu.buId,
        name: 'Expired Project',
        managerEmail: orgAdmin.email,
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      });

      const secretOtherTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-secret-other',
        orgId: org.orgId,
        buId: projectsBu.buId,
        name: 'Secret Unassigned Project',
        managerEmail: orgAdmin.email,
      });

      // Seed live Redis spend for projectTeam ($850 -> 85% downgraded) and projectsBu ($2,000).
      const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
      kv.set(`agy:spend:team_monthly:${projectTeam.teamId}:${monthKey}`, String(850 * 1_000_000));
      kv.set(`agy:spend:bu_monthly:${projectsBu.buId}:${monthKey}`, String(2000 * 1_000_000));

      for (const member of [developer, orgAdmin]) {
        await appCtx.services.repo.upsertUserMembership({
          userId: member.userId,
          orgId: org.orgId,
          buId: projectsBu.buId,
          teamId: projectTeam.teamId,
          membershipType: 'secondary',
        });
        await appCtx.services.repo.upsertUserMembership({
          userId: member.userId,
          orgId: org.orgId,
          buId: projectsBu.buId,
          teamId: inactiveTeam.teamId,
          membershipType: 'secondary',
        });
        await appCtx.services.repo.upsertUserMembership({
          userId: member.userId,
          orgId: org.orgId,
          buId: projectsBu.buId,
          teamId: expiredTeam.teamId,
          membershipType: 'secondary',
        });
      }

      const devCreds = await enrollDeviceDirectly(appCtx, developer);
      const adminCreds = await enrollDeviceDirectly(appCtx, orgAdmin);

      async function callUsage(
        creds: typeof devCreds,
        opts?: { query?: string; headers?: Record<string, string> },
      ): Promise<BrokerPersonalUsageResponse> {
        const urlPath = `/api/v1/broker/me/usage${opts?.query ?? ''}`;
        const ath = computeAccessTokenHash(creds.accessToken);
        const dpop = await createDpopProof({
          keyPair: creds.keyPair,
          method: 'GET',
          url: `https://cp.example.test/api/v1/broker/me/usage`,
          ath,
        });
        const res = await appCtx.app.inject({
          method: 'GET',
          url: urlPath,
          headers: {
            authorization: `DPoP ${creds.accessToken}`,
            dpop,
            ...(opts?.headers ?? {}),
          },
        });
        expect(res.statusCode).toBe(200);
        return res.json() as BrokerPersonalUsageResponse;
      }

      // 1. Developer default: primary selected, only active non-expired teams listed, dollars redacted.
      const devDefault = await callUsage(devCreds);
      expect(devDefault.selectedTeamId).toBe(primaryTeam.teamId);
      expect(devDefault.selectedTeamName).toBe(primaryTeam.name);
      expect(devDefault.availableTeams?.map((t) => t.teamId)).toEqual([
        primaryTeam.teamId,
        projectTeam.teamId,
      ]);
      for (const opt of devDefault.availableTeams ?? []) {
        expect(() => PersonalUsageTeamOptionSchema.parse(opt)).not.toThrow();
        expect(opt.redacted).toBe(true);
        expect(opt.monthlyLimitUsd).toBeNull();
        expect(opt.monthlySpentUsd).toBeNull();
        expect(opt.utilizationPct).toBeNull();
      }
      expect(devDefault.availableTeams?.[0].isPrimary).toBe(true);
      expect(devDefault.availableTeams?.[1].isPrimary).toBe(false);
      expect(devDefault.availableTeams?.[1].buId).toBe(projectsBu.buId);
      expect(devDefault.availableTeams?.[1].buName).toBe(projectsBu.name);

      // 2. Developer with valid X-AGY-Team-Id header selects secondary project team.
      const devProject = await callUsage(devCreds, {
        headers: { [PROJECT_TEAM_ID_HEADER]: projectTeam.teamId },
      });
      expect(devProject.selectedTeamId).toBe(projectTeam.teamId);
      expect(devProject.selectedTeamName).toBe(projectTeam.name);
      expect(devProject.user.teamName).toBe(primaryTeam.name);
      expect(devProject.limits.teamMonthly.status).toBe('downgraded');
      expect(devProject.limits.teamMonthly.redacted).toBe(true);
      expect(devProject.sharedPoolNotice?.scope).toBe('team');
      expect(devProject.sharedPoolNotice?.scopeName).toBe(projectTeam.name);
      expect(devProject.sharedPoolNotice?.state).toBe('downgraded');

      // 3. Query param fallback works, and header overrides query param.
      const devQuery = await callUsage(devCreds, {
        query: `?teamId=${encodeURIComponent(projectTeam.teamId)}`,
      });
      expect(devQuery.selectedTeamId).toBe(projectTeam.teamId);

      const devHeaderWins = await callUsage(devCreds, {
        query: `?teamId=${encodeURIComponent(projectTeam.teamId)}`,
        headers: { [PROJECT_TEAM_ID_HEADER]: primaryTeam.teamId },
      });
      expect(devHeaderWins.selectedTeamId).toBe(primaryTeam.teamId);

      // 4. Unauthorized, inactive, expired, unknown, and malformed team IDs fall back to primary.
      for (const badId of [
        secretOtherTeam.teamId,
        inactiveTeam.teamId,
        expiredTeam.teamId,
        'team-does-not-exist',
        'bad team;id',
      ]) {
        const res = await callUsage(devCreds, {
          headers: { [PROJECT_TEAM_ID_HEADER]: badId },
        });
        expect(res.selectedTeamId).toBe(primaryTeam.teamId);
        expect(res.selectedTeamName).toBe(primaryTeam.name);
        expect(res.availableTeams?.some((t) => t.teamId === secretOtherTeam.teamId)).toBe(false);
      }

      // 5. Org admin sees unredacted limits, spend, and utilization on availableTeams and selected BU scope.
      const adminProject = await callUsage(adminCreds, {
        headers: { [PROJECT_TEAM_ID_HEADER]: projectTeam.teamId },
      });
      expect(adminProject.selectedTeamId).toBe(projectTeam.teamId);
      const projOpt = adminProject.availableTeams?.find((t) => t.teamId === projectTeam.teamId);
      expect(projOpt).toBeDefined();
      expect(projOpt?.redacted).toBeUndefined();
      expect(projOpt?.monthlyLimitUsd).toBe(1000);
      expect(projOpt?.monthlySpentUsd).toBe(850);
      expect(projOpt?.utilizationPct).toBe(85);
      expect(adminProject.limits.teamMonthly.limitUsd).toBe(1000);
      expect(adminProject.limits.teamMonthly.spendUsd).toBe(850);
      expect(adminProject.limits.buMonthly.limitUsd).toBe(50_000);
      expect(adminProject.limits.buMonthly.spendUsd).toBe(2000);

      // 6. Helper can be called standalone (e.g. from /api/v1/portal/me) without preloaded primary data.
      const standalone = await resolvePersonalUsageTeams(appCtx.services, orgAdmin, {
        requestedTeamId: projectTeam.teamId,
      });
      expect(standalone.selectedTeamId).toBe(projectTeam.teamId);
      expect(standalone.availableTeams.map((t) => t.buId)).toEqual([bu.buId, projectsBu.buId]);
    });

    it('enforces viewer-scoped redaction and omission for bu_admin and team_manager across /portal/me and /broker/me/usage (B1, I3)', async () => {
      const { mockRedis, kv } = createMockRedis();
      const { built: appCtx, org, bu, primaryTeam, buAdmin, manager, developer } = await createApp({
        authMode: 'self_serve',
        redis: mockRedis,
      });

      const sameBuSecondary = await appCtx.services.repo.createTeam({
        teamId: 'team-same-bu-proj',
        orgId: org.orgId,
        buId: bu.buId,
        name: 'Same BU Project',
        managerEmail: buAdmin.email,
      });
      await appCtx.services.repo.upsertBudgetPolicy('team', sameBuSecondary.teamId, {
        monthlyUsdLimit: 2000,
        dailyUsdLimit: null,
      });

      const foreignBu = await appCtx.services.repo.createBusinessUnit({
        buId: 'bu-foreign',
        orgId: org.orgId,
        name: 'Foreign BU',
      });
      await appCtx.services.repo.upsertBudgetPolicy('bu', foreignBu.buId, {
        monthlyUsdLimit: 90_000,
        dailyUsdLimit: null,
      });
      const foreignTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-foreign-proj',
        orgId: org.orgId,
        buId: foreignBu.buId,
        name: 'Foreign BU Project',
        managerEmail: 'other@example.test',
      });
      await appCtx.services.repo.upsertBudgetPolicy('team', foreignTeam.teamId, {
        monthlyUsdLimit: 1000,
        dailyUsdLimit: null,
        downgradePct: 80,
        hardStopPct: 100,
      });

      const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
      kv.set(`agy:spend:team_monthly:${sameBuSecondary.teamId}:${monthKey}`, String(400 * 1_000_000));
      kv.set(`agy:spend:team_monthly:${foreignTeam.teamId}:${monthKey}`, String(850 * 1_000_000));
      kv.set(`agy:spend:bu_monthly:${foreignBu.buId}:${monthKey}`, String(12_345 * 1_000_000));

      for (const member of [developer, buAdmin, manager]) {
        await appCtx.services.repo.upsertUserMembership({
          userId: member.userId,
          orgId: org.orgId,
          buId: bu.buId,
          teamId: sameBuSecondary.teamId,
          membershipType: 'secondary',
        });
        await appCtx.services.repo.upsertUserMembership({
          userId: member.userId,
          orgId: org.orgId,
          buId: foreignBu.buId,
          teamId: foreignTeam.teamId,
          membershipType: 'secondary',
        });
      }

      const buAdminCookie = await buildSessionCookie(appCtx, buAdmin);
      const mgrCookie = await buildSessionCookie(appCtx, manager);

      // bu_admin inspecting developer in own BU: foreign-BU team omitted and cannot be selected;
      // primary team is reused without redundant repo.getTeam(primaryTeam.teamId) calls (I3).
      const getTeamSpy = vi.spyOn(appCtx.services.repo, 'getTeam');
      const buAdminViewsDevRes = await appCtx.app.inject({
        method: 'GET',
        url: `/api/v1/portal/me?userId=${encodeURIComponent(developer.userId)}&teamId=${encodeURIComponent(foreignTeam.teamId)}`,
        headers: {
          cookie: buAdminCookie,
          [PROJECT_TEAM_ID_HEADER]: foreignTeam.teamId,
        },
      });
      expect(buAdminViewsDevRes.statusCode).toBe(200);
      const buAdminViewsDev = buAdminViewsDevRes.json() as PortalMeResponse;
      expect(buAdminViewsDev.availableTeams?.map((t) => t.teamId)).toEqual([
        primaryTeam.teamId,
        sameBuSecondary.teamId,
      ]);
      expect(buAdminViewsDev.selectedTeamId).toBe(primaryTeam.teamId);
      const sameBuOpt = buAdminViewsDev.availableTeams?.find(
        (t) => t.teamId === sameBuSecondary.teamId,
      );
      expect(sameBuOpt?.redacted).toBeUndefined();
      expect(sameBuOpt?.monthlyLimitUsd).toBe(2000);
      expect(sameBuOpt?.monthlySpentUsd).toBe(400);
      // resolvePersonalUsageTeams itself reuses the preloaded primary team without re-querying it (I3);
      // pre-existing /portal/me auth/hierarchy checks may still fetch primaryTeam once.
      const primaryTeamCalls = getTeamSpy.mock.calls.filter(([tid]) => tid === primaryTeam.teamId);
      expect(primaryTeamCalls.length).toBeLessThanOrEqual(2);
      getTeamSpy.mockClear();
      const getBuSpy = vi.spyOn(appCtx.services.repo, 'getBusinessUnit');
      await resolvePersonalUsageTeams(appCtx.services, developer, {
        viewer: buAdmin,
        primaryTeam,
        primaryBu: bu,
        primaryTeamMonthlySpendUsd: 0,
      });
      expect(getTeamSpy.mock.calls.some(([tid]) => tid === primaryTeam.teamId)).toBe(false);
      expect(getBuSpy.mock.calls.some(([bid]) => bid === bu.buId)).toBe(false);
      getBuSpy.mockRestore();
      getTeamSpy.mockRestore();

      // bu_admin inspecting self on /portal/me: keeps foreign membership, redacts its dollars.
      const buAdminSelfPortalRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/portal/me',
        headers: { cookie: buAdminCookie },
      });
      expect(buAdminSelfPortalRes.statusCode).toBe(200);
      const buAdminSelfPortal = buAdminSelfPortalRes.json() as PortalMeResponse;
      expect(buAdminSelfPortal.availableTeams?.map((t) => t.teamId)).toEqual([
        primaryTeam.teamId,
        foreignTeam.teamId,
        sameBuSecondary.teamId,
      ]);
      const foreignOptForBuAdmin = buAdminSelfPortal.availableTeams?.find(
        (t) => t.teamId === foreignTeam.teamId,
      );
      expect(foreignOptForBuAdmin).toMatchObject({
        redacted: true,
        monthlyLimitUsd: null,
        monthlySpentUsd: null,
        utilizationPct: null,
      });
      expect(
        buAdminSelfPortal.availableTeams?.find((t) => t.teamId === sameBuSecondary.teamId)
          ?.monthlySpentUsd,
      ).toBe(400);

      // bu_admin on /broker/me/usage with foreign team header: redacts both teamMonthly and buMonthly.
      const buAdminCreds = await enrollDeviceDirectly(appCtx, buAdmin);
      const mgrCreds = await enrollDeviceDirectly(appCtx, manager);
      const callBroker = async (
        creds: typeof buAdminCreds,
        headers?: Record<string, string>,
      ): Promise<BrokerPersonalUsageResponse> => {
        const dpop = await createDpopProof({
          keyPair: creds.keyPair,
          method: 'GET',
          url: 'https://cp.example.test/api/v1/broker/me/usage',
          ath: computeAccessTokenHash(creds.accessToken),
        });
        const res = await appCtx.app.inject({
          method: 'GET',
          url: '/api/v1/broker/me/usage',
          headers: { authorization: `DPoP ${creds.accessToken}`, dpop, ...(headers ?? {}) },
        });
        expect(res.statusCode).toBe(200);
        return res.json() as BrokerPersonalUsageResponse;
      };

      const buAdminBrokerForeign = await callBroker(buAdminCreds, {
        [PROJECT_TEAM_ID_HEADER]: foreignTeam.teamId,
      });
      expect(buAdminBrokerForeign.limits.teamMonthly).toMatchObject({
        redacted: true,
        spendUsd: 0,
        limitUsd: null,
        status: 'downgraded',
      });
      expect(buAdminBrokerForeign.limits.buMonthly).toMatchObject({
        redacted: true,
        spendUsd: 0,
        limitUsd: null,
      });
      expect(
        buAdminBrokerForeign.availableTeams?.find((t) => t.teamId === foreignTeam.teamId),
      ).toMatchObject({
        redacted: true,
        monthlyLimitUsd: null,
        monthlySpentUsd: null,
        utilizationPct: null,
      });

      const buAdminBrokerOwn = await callBroker(buAdminCreds);
      expect(buAdminBrokerOwn.limits.teamMonthly.redacted).toBeUndefined();
      expect(buAdminBrokerOwn.limits.buMonthly.redacted).toBeUndefined();

      // team_manager inspecting self on /portal/me: only own managed team is unredacted.
      const mgrSelfPortalRes = await appCtx.app.inject({
        method: 'GET',
        url: '/api/v1/portal/me',
        headers: { cookie: mgrCookie },
      });
      expect(mgrSelfPortalRes.statusCode).toBe(200);
      const mgrSelfPortal = mgrSelfPortalRes.json() as PortalMeResponse;
      expect(
        mgrSelfPortal.availableTeams?.find((t) => t.teamId === primaryTeam.teamId)?.redacted,
      ).toBeUndefined();
      for (const otherId of [sameBuSecondary.teamId, foreignTeam.teamId]) {
        expect(mgrSelfPortal.availableTeams?.find((t) => t.teamId === otherId)).toMatchObject({
          redacted: true,
          monthlyLimitUsd: null,
          monthlySpentUsd: null,
          utilizationPct: null,
        });
      }

      // team_manager on /broker/me/usage: secondary team and foreign BU are redacted.
      for (const otherId of [sameBuSecondary.teamId, foreignTeam.teamId]) {
        const mgrBroker = await callBroker(mgrCreds, { [PROJECT_TEAM_ID_HEADER]: otherId });
        expect(mgrBroker.limits.teamMonthly).toMatchObject({
          redacted: true,
          spendUsd: 0,
          limitUsd: null,
        });
        expect(mgrBroker.limits.buMonthly).toMatchObject({
          redacted: true,
          spendUsd: 0,
          limitUsd: null,
        });
      }

      // team_manager inspecting another user directly via helper: omits teams outside manager.teamId.
      const mgrInspectOther = await resolvePersonalUsageTeams(appCtx.services, developer, {
        viewer: manager,
        requestedTeamId: sameBuSecondary.teamId,
      });
      expect(mgrInspectOther.availableTeams.map((t) => t.teamId)).toEqual([primaryTeam.teamId]);
      expect(mgrInspectOther.selectedTeamId).toBe(primaryTeam.teamId);
    });

    it('computes real unredacted status on secondary fallback when a redacted developer primary team is inactive (I6)', async () => {
      const { mockRedis, kv } = createMockRedis();
      const { built: appCtx, org, bu, developer } = await createApp({
        authMode: 'self_serve',
        redis: mockRedis,
      });

      const inactivePrimary = await appCtx.services.repo.createTeam({
        teamId: 'team-inactive-primary',
        orgId: org.orgId,
        buId: bu.buId,
        name: 'Inactive Primary',
        managerEmail: 'lead@example.test',
      });
      await appCtx.services.repo.updateTeam(inactivePrimary.teamId, { active: false });

      const overBudgetFallback = await appCtx.services.repo.createTeam({
        teamId: 'team-alpha-fallback',
        orgId: org.orgId,
        buId: bu.buId,
        name: 'Alpha Fallback',
        managerEmail: developer.email,
      });
      await appCtx.services.repo.upsertBudgetPolicy('team', overBudgetFallback.teamId, {
        monthlyUsdLimit: 1000,
        dailyUsdLimit: null,
        downgradePct: 80,
        hardStopPct: 100,
      });
      const laterSortedTeam = await appCtx.services.repo.createTeam({
        teamId: 'team-zeta-other',
        orgId: org.orgId,
        buId: bu.buId,
        name: 'Zeta Other',
        managerEmail: developer.email,
      });
      await appCtx.services.repo.upsertBudgetPolicy('team', laterSortedTeam.teamId, {
        monthlyUsdLimit: 1000,
        dailyUsdLimit: null,
      });

      const { monthKey } = getPeriodKeys(new Date(), 'UTC', 1);
      kv.set(
        `agy:spend:team_monthly:${overBudgetFallback.teamId}:${monthKey}`,
        String(1200 * 1_000_000),
      );

      const fallbackDev = await appCtx.services.repo.createUser({
        email: 'fallback-dev@example.test',
        displayName: 'Fallback Dev',
        orgId: org.orgId,
        buId: bu.buId,
        teamId: inactivePrimary.teamId,
        role: 'developer',
        status: 'active',
      });
      // Insert in reverse alphabetical order to ensure fallback matches sorted availableTeams[0].
      await appCtx.services.repo.upsertUserMembership({
        userId: fallbackDev.userId,
        orgId: org.orgId,
        buId: bu.buId,
        teamId: laterSortedTeam.teamId,
        membershipType: 'secondary',
      });
      await appCtx.services.repo.upsertUserMembership({
        userId: fallbackDev.userId,
        orgId: org.orgId,
        buId: bu.buId,
        teamId: overBudgetFallback.teamId,
        membershipType: 'secondary',
      });

      const resolved = await resolvePersonalUsageTeams(appCtx.services, fallbackDev);
      expect(resolved.selectedTeamId).toBe(overBudgetFallback.teamId);
      expect(resolved.selectedTeamMonthlySpendUsd).toBe(1200);
      expect(resolved.availableTeams[0]).toMatchObject({
        teamId: overBudgetFallback.teamId,
        redacted: true,
        monthlyLimitUsd: null,
        monthlySpentUsd: null,
        utilizationPct: null,
      });

      const usage = await buildBrokerPersonalUsage(appCtx.services, fallbackDev, null);
      expect(usage.selectedTeamId).toBe(overBudgetFallback.teamId);
      expect(usage.limits.teamMonthly).toMatchObject({
        status: 'blocked',
        redacted: true,
        spendUsd: 0,
        limitUsd: null,
      });
      expect(usage.sharedPoolNotice).toMatchObject({
        scope: 'team',
        scopeName: overBudgetFallback.name,
        state: 'blocked',
      });
    });
  });

  describe('Documentation checks', () => {
    it('keeps docs/laptop-safety.md and docs/project-budgets.md accurate and free of forbidden copy', () => {
      const repoRoot = path.resolve(import.meta.dirname, '../../../..');
      const laptopDoc = fs.readFileSync(path.join(repoRoot, 'docs/laptop-safety.md'), 'utf8');
      const projectDoc = fs.readFileSync(path.join(repoRoot, 'docs/project-budgets.md'), 'utf8');

      for (const content of [laptopDoc, projectDoc]) {
        expect(content).not.toContain('\u2014');
        expect(content).not.toContain('!');
      }

      expect(laptopDoc).toContain('1.5.30');
      expect(laptopDoc).toContain('`default`');
      expect(laptopDoc).toContain('`request_review`');
      expect(laptopDoc).toContain('`off`');
      expect(laptopDoc).toContain('/Library/Application Support/Antigravity/admin_settings.json');
      expect(laptopDoc).toContain('C:\\ProgramData\\Antigravity\\admin_settings.json');
      expect(laptopDoc).toContain('/etc/antigravity/admin_settings.json');
      expect(laptopDoc).toContain('GET /api/v1/setup/admin-settings.json');

      expect(projectDoc).toContain('X-AGY-Team-Id');
      expect(projectDoc).toContain('.agy-project');
      expect(projectDoc).toContain('team:');
      expect(projectDoc).toContain('teamId=');
      expect(projectDoc.toLowerCase()).toContain('monthly');
    });
  });
});
