import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MdmBundleResponseSchema,
  OpsSettingsSchema,
  PendingDeviceEnrollmentResponseSchema,
  SetupManifestResponseSchema,
} from '@agy/shared';
import { makeDefaultOpsSettings } from '../db/repository.js';
import { clearSetupArtifactHashCache } from '../routes/setup.js';
import { buildApp, type BuiltApp } from '../server.js';
import { createSessionToken, SESSION_COOKIE_NAME } from '../services/sessionAuth.js';
import {
  clearStampedVsixCache,
  getCachedStampedVsix,
  parseZipEntries,
  readZipEntryBuffer,
  stampVsixWithDefaults,
} from '../services/vsixStamper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../../../..');
const EXT_ROOT = path.join(REPO_ROOT, 'client', 'agy-connect-vscode');
const EXT_VERSION = (
  JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8')) as { version: string }
).version;
const BUILD_VSIX_URL = pathToFileURL(path.join(EXT_ROOT, 'scripts', 'build_vsix.mjs')).href;

function makePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

async function generateDeviceKeyPair(): Promise<{
  privateKey: Parameters<SignJWT['sign']>[0];
  publicJwk: JWK;
}> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const exported = await exportJWK(publicKey);
  return {
    privateKey,
    publicJwk: {
      kty: exported.kty,
      crv: exported.crv,
      x: exported.x,
      y: exported.y,
    },
  };
}

async function buildDpopProof(params: {
  privateKey: Parameters<SignJWT['sign']>[0];
  publicJwk: JWK;
  method: string;
  url: string;
}): Promise<string> {
  return new SignJWT({
    htm: params.method.toUpperCase(),
    htu: params.url,
    jti: crypto.randomUUID(),
  })
    .setProtectedHeader({
      alg: 'ES256',
      typ: 'dpop+jwt',
      jwk: params.publicJwk,
    })
    .setIssuedAt()
    .sign(params.privateKey);
}

async function buildRealBaseVsix(outPath: string): Promise<{
  outPath: string;
  buffer: Buffer;
}> {
  const mod = (await import(BUILD_VSIX_URL)) as {
    buildVsix: (opts: { rootDir: string; outPath: string }) => {
      outPath: string;
      entryNames: string[];
    };
  };
  const result = mod.buildVsix({ rootDir: EXT_ROOT, outPath });
  return {
    outPath: result.outPath,
    buffer: fs.readFileSync(result.outPath),
  };
}

async function registerAndSignInAdmin(built: BuiltApp): Promise<{
  cookie: string;
  userId: string;
  email: string;
}> {
  const user = await built.services.repo.getUserByEmail('admin@acme.example');
  expect(user).toBeTruthy();
  const token = await createSessionToken(user!, built.services.sessionSecret);
  const cookie = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`;
  return { cookie, userId: user!.userId, email: user!.email };
}

describe('Worker 2A: Control Plane API Security Hardening, VSIX Build Hash, Extension-Only MDM & Zero Static Keys Defaults', () => {
  let built: BuiltApp | null = null;
  const tempDirs: string[] = [];

  afterEach(async () => {
    clearStampedVsixCache();
    clearSetupArtifactHashCache();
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

  it('enforces 5-attempt wrong-userCode lockout on /device/approve (410 ENROLLMENT_LOCKED + DB expiry + device.approval_locked audit)', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'local_pilot',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
      bootstrapAdminPassword: 'Hardened-Password-2026!',
      bootstrapForcePasswordChange: false,
      sessionSecret: 'test-session-secret-lockout-9876543210',
    });
    const admin = await registerAndSignInAdmin(built);
    const kp = await generateDeviceKeyPair();
    const pkce = makePkcePair();

    const startRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-forwarded-for': '203.0.113.10' },
      payload: {
        deviceName: 'Alice MacBook Pro',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.2.0',
        publicJwk: kp.publicJwk,
        codeChallenge: pkce.codeChallenge,
      },
    });
    expect(startRes.statusCode).toBe(200);
    const { enrollmentId, userCode } = startRes.json() as {
      enrollmentId: string;
      userCode: string;
    };
    const wrongCode = userCode === 'AAAA-BBBB' ? 'CCCC-DDDD' : 'AAAA-BBBB';

    // Attempts 1..4 return 403 USER_CODE_MISMATCH
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: {
          cookie: admin.cookie,
          'x-forwarded-for': '203.0.113.10',
        },
        payload: { enrollmentId, userCode: wrongCode },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().code).toBe('USER_CODE_MISMATCH');
    }

    // Attempt 5 locks the enrollment permanently (410 ENROLLMENT_LOCKED)
    const lockRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: {
        cookie: admin.cookie,
        'x-forwarded-for': '203.0.113.10',
      },
      payload: { enrollmentId, userCode: wrongCode },
    });
    expect(lockRes.statusCode).toBe(410);
    expect(lockRes.json()).toEqual({
      error:
        'Too many incorrect verification codes. This sign-in request has been locked — start a new sign-in from your editor.',
      code: 'ENROLLMENT_LOCKED',
    });

    // Even supplying the exact correct userCode afterwards MUST fail (enrollment expired in DB)
    const retryCorrectRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: {
        cookie: admin.cookie,
        'x-forwarded-for': '203.0.113.10',
      },
      payload: { enrollmentId, userCode },
    });
    expect(retryCorrectRes.statusCode).toBe(410);
    expect(retryCorrectRes.json().code).toBe('ENROLLMENT_EXPIRED');

    // Device poll immediately sees status=expired
    const pollRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
    });
    expect(pollRes.statusCode).toBe(200);
    expect(pollRes.json()).toEqual({ status: 'expired' });

    // Audit log recorded device.approval_locked without leaking userCode
    const audits = await built.services.repo.listAdminAuditEvents({
      action: 'device.approval_locked',
    });
    const lockAudit = audits.events.find((e) => e.targetId === enrollmentId);
    expect(lockAudit).toBeDefined();
    expect(lockAudit?.actorEmail).toBe(admin.email);
    expect(JSON.stringify(lockAudit)).not.toContain(userCode);
  });

  it('enforces per-user and per-IP rate limiting (10 req / 60s -> 429) on /device/approve', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'local_pilot',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
      bootstrapAdminPassword: 'Hardened-Password-2026!',
      bootstrapForcePasswordChange: false,
      sessionSecret: 'test-session-secret-ratelimit-1234567890',
    });
    const admin = await registerAndSignInAdmin(built);

    // Rotate IPs across 10 calls to trigger the per-user rate limit (10/60s)
    for (let i = 1; i <= 10; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: {
          cookie: admin.cookie,
          'x-forwarded-for': `198.51.100.${i}`,
        },
        payload: { enrollmentId: `nonexistent-${i}`, userCode: 'ABCD-1234' },
      });
      expect(res.statusCode).toBe(404);
    }

    const userLimitedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: {
        cookie: admin.cookie,
        'x-forwarded-for': '198.51.100.99',
      },
      payload: { enrollmentId: 'nonexistent-11', userCode: 'ABCD-1234' },
    });
    expect(userLimitedRes.statusCode).toBe(429);
    expect(userLimitedRes.json().code).toBe('RATE_LIMITED');
    expect(Number(userLimitedRes.headers['retry-after'])).toBeGreaterThan(0);

    // Also verify per-IP rate limit independently of per-user limit:
    // User B (6 req) + User C (4 req) from the same IP -> 11th req hits broker-device-approve-ip
    const teams = await built.services.repo.listTeams();
    const team = teams[0]!;
    const userB = await built.services.repo.createUser({
      email: 'user-b@acme.example',
      displayName: 'User B',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:user-b',
    });
    const userC = await built.services.repo.createUser({
      email: 'user-c@acme.example',
      displayName: 'User C',
      orgId: team.orgId,
      buId: team.buId,
      teamId: team.teamId,
      role: 'developer',
      status: 'active',
      idpProvider: 'standalone_local',
      idpSubject: 'local:user-c',
    });
    const cookieB = `${SESSION_COOKIE_NAME}=${encodeURIComponent(await createSessionToken(userB, built.services.sessionSecret))}`;
    const cookieC = `${SESSION_COOKIE_NAME}=${encodeURIComponent(await createSessionToken(userC, built.services.sessionSecret))}`;

    for (let i = 1; i <= 6; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: { cookie: cookieB, 'x-forwarded-for': '203.0.113.200' },
        payload: { enrollmentId: `shared-ip-b-${i}`, userCode: 'ABCD-1234' },
      });
      expect(res.statusCode).toBe(404);
    }
    for (let i = 1; i <= 4; i += 1) {
      const res = await built.app.inject({
        method: 'POST',
        url: '/api/v1/broker/device/approve',
        headers: { cookie: cookieC, 'x-forwarded-for': '203.0.113.200' },
        payload: { enrollmentId: `shared-ip-c-${i}`, userCode: 'ABCD-1234' },
      });
      expect(res.statusCode).toBe(404);
    }

    // Verify 11th request from a different user on the same IP is NOT blocked by the old 10/60s IP limit (now 300/60s office-safe cap)
    const ipAllowedRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: cookieC, 'x-forwarded-for': '203.0.113.200' },
      payload: { enrollmentId: 'shared-ip-11', userCode: 'ABCD-1234' },
    });
    expect(ipAllowedRes.statusCode).toBe(404);
  });

  it('detects anti-phishing IP prefix mismatch on /device/pending and records device.enrolled & device.revoked audit events', async () => {
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'local_pilot',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
      bootstrapAdminPassword: 'Hardened-Password-2026!',
      bootstrapForcePasswordChange: false,
      sessionSecret: 'test-session-secret-ip-audit-1234567890',
    });
    const admin = await registerAndSignInAdmin(built);
    const kp1 = await generateDeviceKeyPair();
    const pkce1 = makePkcePair();

    const startRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/start',
      headers: { 'x-forwarded-for': '203.0.113.15' },
      payload: {
        deviceName: 'Dev Workstation 1',
        os: 'darwin',
        arch: 'arm64',
        clientVersion: '1.2.0',
        publicJwk: kp1.publicJwk,
        codeChallenge: pkce1.codeChallenge,
      },
    });
    expect(startRes.statusCode).toBe(200);
    const { enrollmentId, userCode } = startRes.json() as {
      enrollmentId: string;
      userCode: string;
    };

    // Same /24 prefix -> ipPrefixMismatch: false
    const sameIpPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(enrollmentId)}`,
      headers: {
        cookie: admin.cookie,
        'x-forwarded-for': '203.0.113.88',
      },
    });
    expect(sameIpPending.statusCode).toBe(200);
    const parsedSame = PendingDeviceEnrollmentResponseSchema.parse(sameIpPending.json());
    expect(parsedSame.requestIpPrefix).toBe('203.0.113.0/24');
    expect(parsedSame.approverIpPrefix).toBe('203.0.113.0/24');
    expect(parsedSame.ipPrefixMismatch).toBe(false);

    // Different /24 prefix -> ipPrefixMismatch: true
    const diffIpPending = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/pending?enrollmentId=${encodeURIComponent(enrollmentId)}`,
      headers: {
        cookie: admin.cookie,
        'x-forwarded-for': '198.51.100.42',
      },
    });
    expect(diffIpPending.statusCode).toBe(200);
    const parsedDiff = PendingDeviceEnrollmentResponseSchema.parse(diffIpPending.json());
    expect(parsedDiff.requestIpPrefix).toBe('203.0.113.0/24');
    expect(parsedDiff.approverIpPrefix).toBe('198.51.100.0/24');
    expect(parsedDiff.ipPrefixMismatch).toBe(true);

    // Approve + complete enrollment -> device.enrolled audit entry (zero tokens/secrets)
    const approveRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/approve',
      headers: { cookie: admin.cookie, 'x-forwarded-for': '203.0.113.88' },
      payload: { enrollmentId, userCode },
    });
    expect(approveRes.statusCode).toBe(200);

    const pollRes = await built.app.inject({
      method: 'GET',
      url: `/api/v1/broker/device/poll?enrollmentId=${encodeURIComponent(enrollmentId)}`,
    });
    const { exchangeCode } = pollRes.json() as { exchangeCode: string };

    const completeDpop = await buildDpopProof({
      privateKey: kp1.privateKey,
      publicJwk: kp1.publicJwk,
      method: 'POST',
      url: 'https://ai-portal.corp.internal/api/v1/broker/device/complete',
    });
    const completeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/device/complete',
      headers: { dpop: completeDpop },
      payload: {
        enrollmentId,
        exchangeCode,
        codeVerifier: pkce1.codeVerifier,
      },
    });
    expect(completeRes.statusCode).toBe(200);
    const { deviceId: device1Id, accessToken, refreshToken } = completeRes.json() as {
      deviceId: string;
      accessToken: string;
      refreshToken: string;
    };

    const enrolledAudits = await built.services.repo.listAdminAuditEvents({
      action: 'device.enrolled',
    });
    const enrollEvt = enrolledAudits.events.find((e) => e.targetId === device1Id);
    expect(enrollEvt).toBeDefined();
    const enrollAfter = enrollEvt?.afterJson
      ? (JSON.parse(enrollEvt.afterJson) as Record<string, unknown>)
      : null;
    expect(enrollAfter).toMatchObject({
      deviceId: device1Id,
      deviceName: 'Dev Workstation 1',
      os: 'darwin',
      arch: 'arm64',
      clientVersion: '1.2.0',
    });
    expect(typeof enrollAfter?.jwkThumbprintPrefix).toBe('string');
    expect((enrollAfter?.jwkThumbprintPrefix as string).length).toBe(12);
    const serializedEnrollEvt = JSON.stringify(enrollEvt);
    expect(serializedEnrollEvt).not.toContain(accessToken);
    expect(serializedEnrollEvt).not.toContain(refreshToken);

    // Revoke via POST /api/v1/broker/revoke -> device.revoked audit entry
    const revokeDpop = await buildDpopProof({
      privateKey: kp1.privateKey,
      publicJwk: kp1.publicJwk,
      method: 'POST',
      url: 'https://ai-portal.corp.internal/api/v1/broker/revoke',
    });
    const revokeRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/revoke',
      headers: { dpop: revokeDpop },
      payload: { deviceId: device1Id, refreshToken },
    });
    expect(revokeRes.statusCode).toBe(200);

    // Enroll a second device and revoke via DELETE /api/v1/broker/devices/:deviceId -> device.revoked
    const kp2 = await generateDeviceKeyPair();
    const bootRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/self-bootstrap',
      headers: { cookie: admin.cookie },
    });
    expect(bootRes.statusCode).toBe(200);
    const { bootstrapCode } = bootRes.json() as { bootstrapCode: string };

    const bootDpop = await buildDpopProof({
      privateKey: kp2.privateKey,
      publicJwk: kp2.publicJwk,
      method: 'POST',
      url: 'https://ai-portal.corp.internal/api/v1/broker/bootstrap/complete',
    });
    const dev2Res = await built.app.inject({
      method: 'POST',
      url: '/api/v1/broker/bootstrap/complete',
      headers: { dpop: bootDpop },
      payload: {
        bootstrapCode,
        deviceName: 'Dev Workstation 2',
        os: 'linux',
        arch: 'amd64',
        clientVersion: '1.2.0',
        publicJwk: kp2.publicJwk,
      },
    });
    expect(dev2Res.statusCode).toBe(200);
    const device2Id = dev2Res.json().deviceId as string;

    const delRes = await built.app.inject({
      method: 'DELETE',
      url: `/api/v1/broker/devices/${encodeURIComponent(device2Id)}`,
      headers: { cookie: admin.cookie },
    });
    expect(delRes.statusCode).toBe(200);

    const revokedAudits = await built.services.repo.listAdminAuditEvents({
      action: 'device.revoked',
    });
    expect(revokedAudits.events.some((e) => e.targetId === device1Id)).toBe(true);
    expect(revokedAudits.events.some((e) => e.targetId === device2Id)).toBe(true);
  });

  it('stamps requirePinnedHost: true + extensionBuildHash, exposes auto-update fields on /setup/manifest, and generates extension_only MDM bundles for macOS/Windows/Linux', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sec-hardening-'));
    tempDirs.push(tmpDir);

    const vsixPath = path.join(tmpDir, 'agy-connect.vsix');
    const base = await buildRealBaseVsix(vsixPath);
    const baseSha256 = crypto.createHash('sha256').update(base.buffer).digest('hex');
    const expectedBuildHash = baseSha256.slice(0, 16);

    // Direct vsixStamper unit check: forces requirePinnedHost=true even when caller passes false with non-empty trustedBrokerHosts
    const directStamped = stampVsixWithDefaults(base.buffer, {
      defaultPortalUrl: 'https://portal.acme-ai.cloud/me',
      defaultBrokerUrl: 'https://gw.acme-ai.cloud/agy-broker',
      defaultGatewayUrl: 'https://gw.acme-ai.cloud',
      trustedBrokerHosts: ['gw.acme-ai.cloud', 'portal.acme-ai.cloud'],
      preconfiguredHost: 'portal.acme-ai.cloud',
      requirePinnedHost: false,
    });
    expect(directStamped.baseVsixSha256).toBe(baseSha256);
    expect(directStamped.extensionBuildHash).toBe(expectedBuildHash);
    expect(directStamped.extensionVersion).toBe(EXT_VERSION);

    const directEntries = parseZipEntries(directStamped.buffer);
    const directDefaults = JSON.parse(
      readZipEntryBuffer(directEntries.find((e) => e.name === 'extension/defaults.json')!).toString(
        'utf8',
      ),
    );
    expect(directDefaults.requirePinnedHost).toBe(true);
    expect(directDefaults.extensionBuildHash).toBe(expectedBuildHash);

    const cachedRes = await getCachedStampedVsix(vsixPath, fs.statSync(vsixPath), {
      defaultPortalUrl: 'https://portal.acme-ai.cloud/me',
      defaultBrokerUrl: 'https://gw.acme-ai.cloud/agy-broker',
      defaultGatewayUrl: 'https://gw.acme-ai.cloud',
      trustedBrokerHosts: ['gw.acme-ai.cloud', 'portal.acme-ai.cloud'],
      preconfiguredHost: 'portal.acme-ai.cloud',
      requirePinnedHost: true,
    });
    expect(cachedRes.stamped).toBe(true);
    expect(cachedRes.baseVsixSha256).toBe(baseSha256);
    expect(cachedRes.extensionBuildHash).toBe(expectedBuildHash);
    expect(cachedRes.extensionVersion).toBe(EXT_VERSION);

    // Live API checks for /setup/manifest and /ops/mdm-bundle/:os
    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      trustIapHeaders: true,
      gatewayPublicHost: 'https://gw.acme-ai.cloud',
      controlPlaneHost: 'https://portal.acme-ai.cloud',
      clientDownloadsDir: tmpDir,
    });

    await built.services.repo.upsertOpsSettings({ minClientVersion: '1.1.5' });

    const [vsixRes, manifestRes] = await Promise.all([
      built.app.inject({ method: 'GET', url: '/api/v1/setup/extension.vsix' }),
      built.app.inject({ method: 'GET', url: '/api/v1/setup/manifest' }),
    ]);
    expect(vsixRes.statusCode).toBe(200);
    expect(manifestRes.statusCode).toBe(200);

    // CLI-01: /setup/extension.vsix serves the immutable release VSIX verbatim (no runtime stamping)
    const liveSha = crypto.createHash('sha256').update(vsixRes.rawPayload).digest('hex');
    expect(liveSha).toBe(baseSha256);
    expect(vsixRes.rawPayload.equals(base.buffer)).toBe(true);
    expect(parseZipEntries(vsixRes.rawPayload).some((e) => e.name === 'extension/defaults.json')).toBe(
      false,
    );

    const manifest = SetupManifestResponseSchema.parse(manifestRes.json());
    expect(manifest.extensionVersion).toBe(EXT_VERSION);
    expect(manifest.extensionBuildHash).toBe(expectedBuildHash);
    expect(manifest.minClientVersion).toBe('1.1.5');
    expect(manifest.vsixSha256).toBe(baseSha256);
    expect(manifest.autoUpdateSupported).toBe(true);
    expect(manifest.channels.ideExtension).toBe(true);
    expect(manifest.channels.desktopInstaller).toBe(false);
    expect(manifest.channels.browserWorkspace).toBe(false);
    expect(manifest.channels.pipeToShell).toBe(false);

    // Cross-verify immutable .vsix against the extension's autoUpdater integrity verifier
    // (host pinning is delivered via MDM managed_extension_settings.json rather than inside the VSIX).
    const autoUpdaterMod = (await import(
      pathToFileURL(path.join(EXT_ROOT, 'src', 'autoUpdater.js')).href
    )) as {
      verifyVsixPackageIntegrity: (
        buf: Buffer,
        opts: {
          expectedSha256: string;
          requiredTrustedHosts: string[];
          requirePinnedHost: boolean;
        },
      ) => {
        sha256: string;
        version: string;
        buildHash: string | null;
      };
    };
    const verifiedPkg = autoUpdaterMod.verifyVsixPackageIntegrity(vsixRes.rawPayload, {
      expectedSha256: manifest.vsixSha256!,
      requiredTrustedHosts: [],
      requirePinnedHost: false,
    });
    expect(verifiedPkg.sha256).toBe(baseSha256);
    expect(verifiedPkg.version).toBe(EXT_VERSION);

    // Omitting ?mode defaults cleanly to extension_only
    const defaultModeRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/mdm-bundle/macos',
    });
    expect(defaultModeRes.statusCode).toBe(200);
    expect(MdmBundleResponseSchema.parse(defaultModeRes.json()).mode).toBe('extension_only');

    // Explicit ?mode=extension_only across macOS, Windows, Linux
    for (const targetOs of ['macos', 'windows', 'linux'] as const) {
      const mdmRes = await built.app.inject({
        method: 'GET',
        url: `/api/v1/ops/mdm-bundle/${targetOs}?mode=extension_only`,
      });
      expect(mdmRes.statusCode).toBe(200);
      const bundle = MdmBundleResponseSchema.parse(mdmRes.json());
      expect(bundle.os).toBe(targetOs);
      expect(bundle.mode).toBe('extension_only');

      // Minimal pinned-host managed policy JSON
      const managedJson = JSON.parse(bundle.adminSettingsJson);
      expect(managedJson).toEqual({
        'agyConnect.defaultPortalUrl': 'https://portal.acme-ai.cloud/me',
        'agyConnect.defaultBrokerUrl': 'https://gw.acme-ai.cloud/agy-broker',
        'agyConnect.defaultGatewayUrl': 'https://gw.acme-ai.cloud',
        'agyConnect.trustedBrokerHosts': ['gw.acme-ai.cloud', 'portal.acme-ai.cloud'],
        'agyConnect.requirePinnedHost': true,
        'agyConnect.autoUpdate': 'notify',
      });

      // Exact immutable SHA-256 verification + --install-extension + zero daemon/bypass
      expect(bundle.installScriptContent).toContain('/extension.vsix');
      expect(bundle.installScriptContent).toContain(baseSha256);
      expect(bundle.installScriptContent).toContain('--install-extension');
      expect(bundle.installScriptContent).not.toContain('LaunchAgents');
      expect(bundle.installScriptContent).not.toContain('systemd');
      expect(bundle.installScriptContent).not.toContain('Register-ScheduledTask');
      expect(bundle.installScriptContent).not.toContain('direct_paygo');
      expect(bundle.installScriptContent).not.toContain('agy-connect-darwin');
      expect(bundle.installScriptContent).not.toContain('agy-connect-linux');
      expect(bundle.installScriptContent).not.toContain('agy-connect-windows');

      // Bash syntax validation for macOS and Linux scripts
      if (targetOs === 'macos' || targetOs === 'linux') {
        const scriptPath = path.join(tmpDir, bundle.installScriptFilename);
        fs.writeFileSync(scriptPath, bundle.installScriptContent, 'utf8');
        execFileSync('bash', ['-n', scriptPath]);
      }
    }
  });

  it('ships hardened Day-0 defaults (zero static keys, extension-only primary, 14d refresh tokens) and blocks static key issuance by default', async () => {
    const rawDefaults = makeDefaultOpsSettings(new Date().toISOString());
    expect(rawDefaults.allowPhase1StaticKeys).toBe(false);
    expect(rawDefaults.distIdeExtensionEnabled).toBe(true);
    expect(rawDefaults.distDesktopInstallerEnabled).toBe(false);
    expect(rawDefaults.distBrowserWorkspaceEnabled).toBe(false);
    expect(rawDefaults.allowPipeToShellInstallers).toBe(false);
    expect(rawDefaults.primaryDistributionChannel).toBe('ide_extension');
    expect(rawDefaults.brokerRefreshTokenTtlDays).toBe(14);

    built = await buildApp({
      sqlitePath: ':memory:',
      authMode: 'dev_open',
      seedMode: 'bootstrap',
      bootstrapAdminEmail: 'admin@acme.example',
    });

    const opsRes = await built.app.inject({
      method: 'GET',
      url: '/api/v1/ops/settings',
    });
    expect(opsRes.statusCode).toBe(200);
    const ops = OpsSettingsSchema.parse(opsRes.json());
    expect(ops.allowPhase1StaticKeys).toBe(false);
    expect(ops.distIdeExtensionEnabled).toBe(true);
    expect(ops.distDesktopInstallerEnabled).toBe(false);
    expect(ops.distBrowserWorkspaceEnabled).toBe(false);
    expect(ops.allowPipeToShellInstallers).toBe(false);
    expect(ops.primaryDistributionChannel).toBe('ide_extension');
    expect(ops.brokerRefreshTokenTtlDays).toBe(14);

    // Static key issuance is blocked by default with HTTP 403
    const admin = await built.services.repo.getUserByEmail('admin@acme.example');
    expect(admin).toBeTruthy();
    const keyIssueRes = await built.app.inject({
      method: 'POST',
      url: '/api/v1/portal/keys/issue',
      payload: { userId: admin!.userId, alias: 'blocked-by-default', durationDays: 7 },
    });
    expect(keyIssueRes.statusCode).toBe(403);
  });
});
