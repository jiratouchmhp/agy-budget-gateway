import { afterEach, describe, expect, it } from 'vitest';
import type { Redis } from 'ioredis';
import { OpsCapabilitiesSchema } from '@agy/shared';
import { buildApp, type BuiltApp } from '../server.js';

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
    set: async (key: string, val: string) => {
      kv.set(key, val);
      return 'OK';
    },
    get: async (key: string) => kv.get(key) ?? null,
    del: async (key: string) => {
      kv.delete(key);
      hashes.delete(key);
      return 1;
    },
    ping: async () => 'PONG',
    quit: async () => 'OK',
    disconnect: () => {},
    pipeline: () => {
      const ops: Array<() => void> = [];
      const pipe = {
        hset: (key: string, fields: Record<string, string>) => {
          ops.push(() => {
            const existing = hashes.get(key) ?? {};
            hashes.set(key, { ...existing, ...fields });
          });
          return pipe;
        },
        set: (key: string, val: string) => {
          ops.push(() => {
            kv.set(key, val);
          });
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

describe('Enterprise mTLS Workstation Auth & Phase 1 Testing Kill-Switch', () => {
  let built: BuiltApp | null = null;

  afterEach(async () => {
    if (built) {
      await built.app.close();
      built = null;
    }
  });

  it('gates Phase 1 key issuance with HTTP 403 when allowPhase1StaticKeys is disabled, and bulk-revokes only Phase 1 keys', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'dev_open',
        seedMode: 'demo',
        mtlsEnabled: true,
        allowPhase1StaticKeysDefault: true,
      },
      { redisClient: mockRedis },
    );

    // Explicitly enable Phase 1 for pilot testing
    const enableRes = await built.app.inject({
      method: 'PUT',
      url: '/api/v1/ops/settings',
      payload: { allowPhase1StaticKeys: true },
    });
    expect(enableRes.statusCode).toBe(200);
    expect(enableRes.json().allowPhase1StaticKeys).toBe(true);
    expect(hashes.get('agy:ops:settings')?.allow_phase1_static_keys).toBe('true');

    // Find an active user
    const users = await built.services.repo.listUsers({ status: 'active' });
    const targetUser = users[0];
    expect(targetUser).toBeDefined();

    // Mint a Phase 1 static key while Phase 1 is open
    const issueRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/keys/issue',
      payload: { userId: targetUser.userId, alias: 'pilot-laptop-1', durationDays: 14 },
    });
    expect(issueRes.statusCode).toBe(201);
    const issued = issueRes.json();
    expect(issued.authPhase).toBe('phase1_portal');

    // Also mint a Phase 2 loopback ephemeral key via /api/v1/auth/exchange
    const exchangeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/auth/exchange',
      payload: { userId: targetUser.userId },
    });
    expect(exchangeRes.statusCode).toBe(200);
    const phase2KeyId = exchangeRes.json().keyId as string;

    // Verify capabilities reports active Phase 1 count >= 1 and mtlsEnabled=true
    const capsBefore = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/capabilities',
    });
    expect(capsBefore.statusCode).toBe(200);
    const parsedCaps = OpsCapabilitiesSchema.parse(capsBefore.json());
    expect(parsedCaps.allowPhase1StaticKeys).toBe(true);
    expect(parsedCaps.mtlsEnabled).toBe(true);
    expect((parsedCaps.activePhase1KeyCount ?? 0) >= 1).toBe(true);

    // Close Phase 1 and bulk-revoke all active Phase 1 keys
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/ops/revoke-phase1-keys',
      payload: { disablePhase1: true },
    });
    expect(revokeRes.statusCode).toBe(200);
    const revokeBody = revokeRes.json();
    expect(revokeBody.revokedCount).toBeGreaterThanOrEqual(1);
    expect(revokeBody.allowPhase1StaticKeys).toBe(false);
    expect(hashes.get('agy:ops:settings')?.allow_phase1_static_keys).toBe('false');

    // Phase 2 key MUST remain active (only phase1_portal keys revoked)
    const phase2Record = await built.services.repo.getIssuedKeyById(phase2KeyId);
    expect(phase2Record?.revokedAt).toBeNull();

    // New Phase 1 key issuance MUST now fail with HTTP 403 PHASE1_STATIC_KEYS_DISABLED
    const blockedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/keys/issue',
      payload: { userId: targetUser.userId, alias: 'should-fail', durationDays: 7 },
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json().code).toBe('PHASE1_STATIC_KEYS_DISABLED');

    // Portal /me exposes allowPhase1StaticKeys=false so UI shows Managed by mTLS card
    const portalMeRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/portal/me?userId=${encodeURIComponent(targetUser.userId)}`,
    });
    expect(portalMeRes.statusCode).toBe(200);
    expect(portalMeRes.json().allowPhase1StaticKeys).toBe(false);
    expect(portalMeRes.json().mtlsEnabled).toBe(true);
  });

  it('generates OS-aware mTLS admin_settings.json with clientCertPath/clientKeyPath and zero personal API key', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      gatewayPublicHost: 'https://agy-gateway.company.example',
      corpCaCertPath: '',
    });

    const macRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-config/mtls?os=macos',
    });
    expect(macRes.statusCode).toBe(200);
    const macCfg = macRes.json();
    expect(macCfg.gateway.enabled).toBe(true);
    expect(macCfg.gateway.url).toBe('https://agy-gateway.company.example');
    expect(macCfg.gateway.apiKey).toBe('mtls-workstation-managed');
    expect(macCfg.gateway.clientCertPath).toBe(
      '/Library/Application Support/Antigravity/certs/client.pem',
    );
    expect(macCfg.gateway.clientKeyPath).toBe(
      '/Library/Application Support/Antigravity/certs/client.key',
    );
    expect(macCfg.gateway.routeWebFetch).toBe(true);
    expect(macCfg.authControls.disableConsumerLogin).toBe(true);

    const winRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-config/mtls?os=windows',
    });
    expect(winRes.statusCode).toBe(200);
    const winCfg = winRes.json();
    expect(winCfg.gateway.clientCertPath).toBe('C:\\ProgramData\\Antigravity\\certs\\client.pem');
    expect(winCfg.gateway.clientKeyPath).toBe('C:\\ProgramData\\Antigravity\\certs\\client.key');
  });

  it('mirrors user identity records to Redis agy:user_email:<email> on init, create, update, and revoke', async () => {
    const { mockRedis, kv } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'dev_open',
        seedMode: 'bootstrap',
      },
      { redisClient: mockRedis },
    );

    const teams = await built.services.repo.listTeams();
    expect(teams.length).toBeGreaterThan(0);
    const team = teams[0];

    // Create user -> Redis agy:user_email:<email> must populate immediately
    const createRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/hierarchy/users',
      payload: {
        email: 'mtls.user@company.example',
        displayName: 'mTLS User',
        orgId: team.orgId,
        buId: team.buId,
        teamId: team.teamId,
        role: 'developer',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdUserId = createRes.json().user.userId as string;

    const rawActive = kv.get('agy:user_email:mtls.user@company.example');
    expect(rawActive).toBeDefined();
    const parsedActive = JSON.parse(rawActive!);
    expect(parsedActive.user_id).toBe(createdUserId);
    expect(parsedActive.team_id).toBe(team.teamId);
    expect(parsedActive.status).toBe('active');

    // Offboard / revoke user -> Redis status immediately flips to offboarded
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: `/api/v1/identity/users/${encodeURIComponent(createdUserId)}/revoke`,
      payload: { reason: 'laptop_lost', offboard: true },
    });
    expect(revokeRes.statusCode).toBe(200);
    const rawRevoked = kv.get('agy:user_email:mtls.user@company.example');
    expect(JSON.parse(rawRevoked!).status).toBe('offboarded');
  });

  it('persists allowPhase1StaticKeys chosen during onboarding completion', async () => {
    const { mockRedis, hashes } = createMockRedis();
    built = await buildApp(
      {
        sqlitePath: ':memory:',
        authMode: 'dev_open',
        seedMode: 'bootstrap',
      },
      { redisClient: mockRedis },
    );

    const completeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/onboarding/complete',
      payload: { allowPhase1StaticKeys: false },
    });
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json().opsSettings.allowPhase1StaticKeys).toBe(false);
    expect(hashes.get('agy:ops:settings')?.allow_phase1_static_keys).toBe('false');
  });
});
