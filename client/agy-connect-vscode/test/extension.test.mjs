import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const antigravityBridge = require('../src/antigravityBridge.js');
const autoUpdater = require('../src/autoUpdater.js');
const dpopCrypto = require('../src/dpopCrypto.js');
const uriValidator = require('../src/uriValidator.js');
const configBackup = require('../src/configBackup.js');
const loopbackProxy = require('../src/loopbackProxy.js');
const modelVisuals = require('../src/modelVisuals.js');
const sessionLease = require('../src/sessionLease.js');
const uninstallHook = require('../src/uninstallHook.js');
const usageTracker = require('../src/usageTracker.js');
const usageWebview = require('../src/usageWebview.js');
const workspaceAttribution = require('../src/workspaceAttribution.js');
import { buildVsix, createZipBuffer } from '../scripts/build_vsix.mjs';
import './own_home.mjs';

/**
 * Helper to mint a synthetic `agy_bt_<jwt>` broker token for local stub tests.
 */
function makeStubBrokerAccessToken(expSec, label = 'tok') {
  const hdr = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid: 'stub-1' })).toString(
    'base64url',
  );
  const payload = Buffer.from(
    JSON.stringify({
      iss: 'agy-control-plane',
      aud: 'agy-gateway',
      sub: 'user-citizen-1',
      exp: expSec,
      iat: expSec - 900,
      jti: `${label}-${crypto.randomUUID()}`,
    }),
  ).toString('base64url');
  const sig = crypto.randomBytes(64).toString('base64url');
  return `agy_bt_${hdr}.${payload}.${sig}`;
}

/**
 * Helper to perform a raw HTTP request against a local loopback server.
 */
function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const bodyBuf =
      body === null || body === undefined
        ? null
        : Buffer.isBuffer(body)
          ? body
          : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');

    const finalHeaders = {
      ...(bodyBuf ? { 'Content-Length': String(bodyBuf.length) } : {}),
      ...headers,
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: finalHeaders,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text.trim() ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

/**
 * Helper for local daemon `/healthz` stubs supporting Wave 3 HMAC challenge-response (`CLI-04`).
 * Never leaks daemon metadata until `X-AGY-Local-Secret` matches `secret`.
 */
function writeHmacHealth(req, res, secret, body) {
  const headers = { 'Content-Type': 'application/json' };
  const nonce = req.headers['x-agy-health-nonce'];
  if (typeof nonce === 'string' && nonce && typeof secret === 'string' && secret) {
    headers['X-AGY-Health-Proof'] = loopbackProxy.computeHealthProof(secret, nonce);
  }
  const supplied = req.headers['x-agy-local-secret'];
  const authed =
    typeof secret === 'string' &&
    secret.length > 0 &&
    typeof supplied === 'string' &&
    supplied === secret;
  res.writeHead(200, headers);
  res.end(JSON.stringify(authed ? body : { ok: true }));
}

// ---------------------------------------------------------------------------
// 1. ES256 Keygen, RFC 7638 Thumbprint & RFC 9449 DPoP Proof Tests
// ---------------------------------------------------------------------------
describe('dpopCrypto (ES256 + RFC 7638 + RFC 9449)', () => {
  it('generates valid EC P-256 keypair and exact RFC 7638 canonical thumbprint', () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    assert.equal(kp.publicJwk.kty, 'EC');
    assert.equal(kp.publicJwk.crv, 'P-256');
    assert.equal('d' in kp.publicJwk, false, 'publicJwk must never expose private parameter d');
    assert.equal(Buffer.from(kp.publicJwk.x, 'base64url').length, 32);
    assert.equal(Buffer.from(kp.publicJwk.y, 'base64url').length, 32);
    assert.equal(typeof kp.privateJwk.d, 'string');
    assert.equal(Buffer.from(kp.privateJwk.d, 'base64url').length, 32);

    const canonical = `{"crv":"P-256","kty":"EC","x":"${kp.publicJwk.x}","y":"${kp.publicJwk.y}"}`;
    const expectedThumbprint = crypto
      .createHash('sha256')
      .update(canonical, 'utf8')
      .digest('base64url');
    assert.equal(kp.jwkThumbprint, expectedThumbprint);
    assert.equal(dpopCrypto.computeJwkThumbprint(kp.publicJwk), expectedThumbprint);
  });

  it('signs and verifies RFC 9449 ES256 DPoP proofs with 64-byte raw R||S signature and ath', () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const accessToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900);
    const urlWithQuery = 'https://gateway.example.go.th/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse#frag';

    const proof = dpopCrypto.createDpopProof({
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      method: 'post',
      url: urlWithQuery,
      accessToken,
    });

    const parts = proof.split('.');
    assert.equal(parts.length, 3);
    assert.equal(
      Buffer.from(parts[2], 'base64url').length,
      64,
      'ES256 signature must be exact 64-byte IEEE P1363 R||S',
    );

    const verified = dpopCrypto.verifyDpopProofForTest(proof, {
      expectedMethod: 'POST',
      expectedUrl: 'https://gateway.example.go.th/v1beta/models/gemini-4-hydrogen:streamGenerateContent',
      expectedThumbprint: kp.jwkThumbprint,
      expectedAccessToken: accessToken,
    });

    assert.equal(verified.header.typ, 'dpop+jwt');
    assert.equal(verified.header.alg, 'ES256');
    assert.equal('d' in verified.header.jwk, false);
    assert.equal(verified.payload.htm, 'POST');
    assert.equal(
      verified.payload.htu,
      'https://gateway.example.go.th/v1beta/models/gemini-4-hydrogen:streamGenerateContent',
    );
    assert.equal(
      verified.payload.ath,
      crypto.createHash('sha256').update(accessToken, 'utf8').digest('base64url'),
    );

    // Proof without accessToken must omit `ath`
    const tokenProof = dpopCrypto.createDpopProof({
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      method: 'POST',
      url: 'https://broker.example.go.th/api/v1/broker/token',
    });
    const verifiedNoAth = dpopCrypto.verifyDpopProofForTest(tokenProof, {
      expectedMethod: 'POST',
      expectedUrl: 'https://broker.example.go.th/api/v1/broker/token',
      expectedThumbprint: kp.jwkThumbprint,
    });
    assert.equal('ath' in verifiedNoAth.payload, false);

    // Reject wrong ath, wrong method, wrong URL, wrong thumbprint, and tampered signature
    assert.throws(() =>
      dpopCrypto.verifyDpopProofForTest(proof, {
        expectedMethod: 'POST',
        expectedUrl: 'https://gateway.example.go.th/v1beta/models/gemini-4-hydrogen:streamGenerateContent',
        expectedAccessToken: 'agy_bt_wrong.token.here',
      }),
    );
    assert.throws(() =>
      dpopCrypto.verifyDpopProofForTest(proof, {
        expectedMethod: 'GET',
        expectedUrl: 'https://gateway.example.go.th/v1beta/models/gemini-4-hydrogen:streamGenerateContent',
      }),
    );
    const sigBytes = Buffer.from(parts[2], 'base64url');
    sigBytes[0] ^= 0xff;
    const tampered = `${parts[0]}.${parts[1]}.${sigBytes.toString('base64url')}`;
    assert.throws(() => dpopCrypto.verifyDpopProofForTest(tampered));

    // Reject stale iat (> 120s)
    const oldProof = dpopCrypto.createDpopProof({
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      method: 'POST',
      url: 'https://broker.example.go.th/api/v1/broker/token',
      nowSec: Math.floor(Date.now() / 1000) - 300,
    });
    assert.throws(() => dpopCrypto.verifyDpopProofForTest(oldProof));
  });
});

// ---------------------------------------------------------------------------
// 2. URI Validator & Trusted Host Pinning Tests
// ---------------------------------------------------------------------------
describe('uriValidator', () => {
  it('accepts valid antigravity:// and vscode:// enrollment URIs (new and legacy publisher authorities)', () => {
    const uri =
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_AbCdEf1234567890&broker=https%3A%2F%2Fai.dga.go.th%2Fapi%2Fv1%2Fbroker&gateway=https%3A%2F%2Fgw.dga.go.th&controlPlane=https%3A%2F%2Fportal.dga.go.th';
    const parsed = uriValidator.parseEnrollUri(uri);
    assert.equal(parsed.code, 'boot_AbCdEf1234567890');
    assert.equal(parsed.brokerUrl, 'https://ai.dga.go.th/api/v1/broker');
    assert.equal(parsed.gatewayUrl, 'https://gw.dga.go.th');
    assert.equal(parsed.controlPlaneUrl, 'https://portal.dga.go.th');
    assert.equal(parsed.brokerHost, 'ai.dga.go.th');
    assert.equal(parsed.hostPinned, false);
    assert.equal(parsed.trustedHostMatch, false);

    const vscodeParsed = uriValidator.parseEnrollUri(
      'vscode://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://portal.example.org/api/v1/broker',
    );
    assert.equal(vscodeParsed.brokerHost, 'portal.example.org');
    assert.equal(vscodeParsed.gatewayUrl, null);

    // Legacy gov-agy.agy-connect publisher authority and path-only /enroll remain supported cleanly
    const legacyAntigravity = uriValidator.parseEnrollUri(
      'antigravity://gov-agy.agy-connect/enroll?code=boot_Legacy1234&broker=https://portal.example.org/api/v1/broker',
    );
    assert.equal(legacyAntigravity.code, 'boot_Legacy1234');
    assert.equal(legacyAntigravity.brokerHost, 'portal.example.org');

    const legacyVscode = uriValidator.parseEnrollUri(
      'vscode://gov-agy.agy-connect/enroll?code=boot_Legacy5678&broker=https://portal.example.org/api/v1/broker',
    );
    assert.equal(legacyVscode.code, 'boot_Legacy5678');

    const pathOnly = uriValidator.parseEnrollUri(
      '/enroll?code=boot_PathOnly99&broker=https://portal.example.org/api/v1/broker',
    );
    assert.equal(pathOnly.code, 'boot_PathOnly99');
    assert.equal(pathOnly.brokerHost, 'portal.example.org');
  });

  it('rejects insecure http:// URLs, embedded credentials, bad codes, and control characters', () => {
    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=http://ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'INSECURE_URL',
    );

    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://user:pass@ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'EMBEDDED_CREDENTIALS_FORBIDDEN',
    );

    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=short&broker=https://ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'INVALID_ENROLLMENT_CODE',
    );

    assert.throws(() =>
      uriValidator.parseEnrollUri(
        'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://ai.dga.go.th/api/v1/broker\r\nX-Inject:1',
      ),
    );

    // Localhost http:// allowed ONLY when allowInsecureLocalhost=true
    const localParsed = uriValidator.parseEnrollUri(
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=http://127.0.0.1:4000/api/v1/broker',
      { allowInsecureLocalhost: true },
    );
    assert.equal(localParsed.brokerUrl, 'http://127.0.0.1:4000/api/v1/broker');
    assert.equal(localParsed.brokerHost, '127.0.0.1');
  });

  it('enforces trustedBrokerHosts exact match and *.go.th wildcard pinning', () => {
    const goodSub = uriValidator.parseEnrollUri(
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://AI.DGA.GO.TH/api/v1/broker',
      { trustedBrokerHosts: ['*.go.th'] },
    );
    assert.equal(goodSub.hostPinned, true);
    assert.equal(goodSub.trustedHostMatch, true);
    assert.equal(goodSub.brokerHost, 'ai.dga.go.th');

    const goodExact = uriValidator.parseEnrollUri(
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://portal.agency.gov/api/v1/broker',
      { trustedBrokerHosts: ['portal.agency.gov'] },
    );
    assert.equal(goodExact.trustedHostMatch, true);

    // Reject apex, suffix spoofing, and unrelated domains with UNTRUSTED_BROKER_HOST
    for (const badHost of ['go.th', 'evil-go.th', 'ai.go.th.evil.com', 'evil.example.com']) {
      assert.throws(
        () =>
          uriValidator.parseEnrollUri(
            `antigravity://antigravity-gateway.agy-connect/enroll?code=boot_12345678&broker=https://${badHost}/api/v1/broker`,
            { trustedBrokerHosts: ['*.go.th'] },
          ),
        (err) => err.code === 'UNTRUSTED_BROKER_HOST',
        `Expected UNTRUSTED_BROKER_HOST for ${badHost}`,
      );
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Config Backup, Apply & Smart Surgical Revert Tests
// ---------------------------------------------------------------------------
describe('configBackup', () => {
  it('backs up existing config once, applies gateway with 0600 perms, and restores byte-for-byte', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-cfg-exact-'));
    try {
      const paths = configBackup.getBackupPaths(homeDir);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      const originalRaw =
        '{\n  "theme": "light-minimal",\n  "mcpServers": { "fs": { "command": "npx" } }\n}\n';
      fs.writeFileSync(paths.configPath, originalRaw, { mode: 0o600 });

      const first = configBackup.applyGatewayConfig({
        homeDir,
        port: 18789,
        localSecret: 'sec-one-123',
        gatewayUrl: 'https://gw.dga.go.th',
      });
      assert.equal(first.createdBackup, true);
      assert.equal(fs.readFileSync(paths.originalConfigBackup, 'utf8'), originalRaw);

      if (process.platform !== 'win32') {
        const mode = fs.statSync(paths.configPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const applied = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
      assert.equal(applied.theme, 'light-minimal');
      assert.deepEqual(applied.mcpServers, { fs: { command: 'npx' } });
      assert.equal(applied.gateway.enabled, true);
      assert.equal(applied.gateway.url, 'http://127.0.0.1:18789');
      assert.equal(applied.gateway.apiKey, 'local-broker-managed');
      assert.equal(applied.gateway.wireProtocol, 'genai');
      assert.equal(applied.gateway.headers['X-AGY-Local-Secret'], 'sec-one-123');
      assert.equal(applied.gateway.customHeaders['X-AGY-Local-Secret'], 'sec-one-123');

      // Re-applying MUST NOT overwrite original-config.json
      const second = configBackup.applyGatewayConfig({
        homeDir,
        port: 18790,
        localSecret: 'sec-two-456',
      });
      assert.equal(second.createdBackup, false);
      assert.equal(fs.readFileSync(paths.originalConfigBackup, 'utf8'), originalRaw);

      // Revert restores original-config.json byte-for-byte and removes backup manifest
      const reverted = configBackup.revertGatewayConfig({ homeDir });
      assert.equal(reverted.action, 'restored_exact');
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), originalRaw);
      assert.equal(fs.existsSync(paths.manifestPath), false);
      assert.equal(fs.existsSync(paths.originalConfigBackup), false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('removes config.json cleanly on revert when it did not exist prior to enrollment', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-cfg-new-'));
    try {
      const paths = configBackup.getBackupPaths(homeDir);
      configBackup.applyGatewayConfig({
        homeDir,
        port: 18789,
        localSecret: 'sec-fresh',
      });
      assert.equal(fs.existsSync(paths.configPath), true);
      assert.equal(fs.existsSync(paths.originalConfigBackup), false);

      const reverted = configBackup.revertGatewayConfig({ homeDir });
      assert.equal(reverted.action, 'removed_created_config');
      assert.equal(fs.existsSync(paths.configPath), false);
      assert.equal(fs.existsSync(paths.manifestPath), false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('keeps a plugin that was installed before we wrote the file for the last time', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-cfg-again-'));
    const { configPath } = configBackup.getBackupPaths(homeDir);
    const connect = (port) => configBackup.applyGatewayConfig({ homeDir, port, localSecret: 'sec' });
    try {
      const original = '{ "theme":"light",\n "plugins": {} }';
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, original);
      connect(18789);
      connect(18790);
      configBackup.revertGatewayConfig({ homeDir });
      assert.equal(fs.readFileSync(configPath, 'utf8'), original);

      connect(18789);
      const current = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      fs.writeFileSync(configPath, JSON.stringify({ ...current, plugins: { reviewer: { enabled: true } } }));
      connect(18790);
      configBackup.revertGatewayConfig({ homeDir });
      assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')), {
        theme: 'light',
        plugins: { reviewer: { enabled: true } },
      });
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('surgically reverts gateway & models while preserving newer user/agy keys like plugins', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-cfg-surgical-'));
    try {
      const paths = configBackup.getBackupPaths(homeDir);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      const originalWithCustomGateway = JSON.stringify(
        {
          theme: 'light',
          gateway: { enabled: false, url: 'https://personal.example.com' },
        },
        null,
        2,
      );
      fs.writeFileSync(paths.configPath, `${originalWithCustomGateway}\n`, { mode: 0o600 });

      configBackup.applyGatewayConfig({
        homeDir,
        port: 18789,
        localSecret: 'sec-surgical',
      });

      // Simulate user / agy adding a `plugins` key after enrollment
      const current = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
      current.plugins = { enabled: ['code-search', 'git-helper'] };
      current.theme = 'dark';
      fs.writeFileSync(paths.configPath, `${JSON.stringify(current, null, 2)}\n`, { mode: 0o600 });

      const reverted = configBackup.revertGatewayConfig({ homeDir });
      assert.equal(reverted.action, 'surgical_revert');

      const after = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
      // Preserves newer user keys
      assert.deepEqual(after.plugins, { enabled: ['code-search', 'git-helper'] });
      assert.equal(after.theme, 'dark');
      // Restores original gateway from backup and removes added models
      assert.deepEqual(after.gateway, { enabled: false, url: 'https://personal.example.com' });
      assert.equal('models' in after, false);
      assert.equal(fs.existsSync(paths.manifestPath), false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Loopback Proxy End-to-End Tests (Stub Broker + Gateway + SSE + OTLP + Refresh Lock)
// ---------------------------------------------------------------------------
describe('loopbackProxy end-to-end', () => {
  it('enforces X-AGY-Local-Secret, strips it upstream, signs verifiable ES256 DPoP, streams SSE, proxies OTLP, and single-flight rotates refresh token', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(32);

    let fakeNowMs = Date.now();
    let currentRefreshToken = 'rt_initial_secret_token_123456';
    let refreshCallCount = 0;
    let mintedTokenCounter = 0;
    let activeExpectedAccessToken = null;
    const seenGatewayRequests = [];
    const seenDpopJtis = new Set();

    // Real local stub HTTP server acting as both Broker (/api/v1/broker/*) and Gateway
    const stubServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        // Keep stub server Date header synchronized with simulated fakeNowMs clock
        res.setHeader('Date', new Date(fakeNowMs).toUTCString());

        // Broker token refresh endpoint
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          refreshCallCount += 1;
          assert.equal(
            req.headers['x-agy-client-version'],
            '2.0.0',
            'Broker token refresh must include X-AGY-Client-Version header',
          );
          // Small delay so concurrent requests genuinely overlap on the single-flight lock
          await new Promise((r) => setTimeout(r, 40));

          const dpopHeader = req.headers.dpop;
          const verified = dpopCrypto.verifyDpopProofForTest(dpopHeader, {
            expectedMethod: 'POST',
            expectedUrl: `http://127.0.0.1:${stubPort}/api/v1/broker/token`,
            expectedThumbprint: kp.jwkThumbprint,
            nowSec: Math.floor(fakeNowMs / 1000),
          });
          assert.equal('ath' in verified.payload, false, 'ath must be omitted on /token');
          assert.equal(seenDpopJtis.has(verified.payload.jti), false, 'DPoP jti must be unique');
          seenDpopJtis.add(verified.payload.jti);

          const body = JSON.parse(bodyText);
          assert.equal(body.deviceId, 'dev-test-01');
          assert.equal(body.refreshToken, currentRefreshToken);

          mintedTokenCounter += 1;
          currentRefreshToken = `rt_rotated_secret_token_${mintedTokenCounter}`;
          const newExpSec = Math.floor(fakeNowMs / 1000) + 900;
          activeExpectedAccessToken = makeStubBrokerAccessToken(newExpSec, `mint${mintedTokenCounter}`);

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-test-01',
              accessToken: activeExpectedAccessToken,
              refreshToken: currentRefreshToken,
              expiresIn: 900,
              gatewayUrl: `http://127.0.0.1:${stubPort}`,
            }),
          );
          return;
        }

        // Upstream Gateway endpoints (LLM inference, SSE streaming, OTLP telemetry)
        assert.equal(
          req.headers['x-agy-local-secret'],
          undefined,
          'X-AGY-Local-Secret must NEVER be forwarded upstream',
        );
        const auth = String(req.headers.authorization || '');
        assert.equal(auth, `Bearer ${activeExpectedAccessToken}`);

        const verified = dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
          expectedMethod: req.method,
          expectedUrl: `http://127.0.0.1:${stubPort}${reqUrl.pathname}`,
          expectedThumbprint: kp.jwkThumbprint,
          expectedAccessToken: activeExpectedAccessToken,
          nowSec: Math.floor(fakeNowMs / 1000),
        });
        assert.equal(seenDpopJtis.has(verified.payload.jti), false, 'DPoP jti must be unique per request');
        seenDpopJtis.add(verified.payload.jti);

        seenGatewayRequests.push({
          method: req.method,
          pathname: reqUrl.pathname,
          search: reqUrl.search,
          bodyText,
          token: activeExpectedAccessToken,
        });

        // Streaming SSE route
        if (reqUrl.pathname.endsWith(':streamGenerateContent')) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
          });
          res.write('data: {"chunk":1,"text":"hello"}\n\n');
          setTimeout(() => {
            res.write('data: {"chunk":2,"text":" world"}\n\n');
            res.end();
          }, 50);
          return;
        }

        // OTLP telemetry route
        if (reqUrl.pathname === '/agy-otel/v1/logs') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accepted: true, bytes: Buffer.byteLength(bodyText) }));
          return;
        }

        // Standard inference route
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, echoedPath: reqUrl.pathname, tokenUsed: activeExpectedAccessToken }));
      });
    });

    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    const savedCredentialsHistory = [];
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-test-01',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: currentRefreshToken,
      userEmail: 'citizen@dga.go.th',
      teamName: 'Citizen AI Cohort 2026',
      nowFn: () => fakeNowMs,
      secretStore: {
        async saveCredentials(updated) {
          savedCredentialsHistory.push(updated);
        },
      },
    });

    const { port: proxyPort } = await proxy.start();
    try {
      // 1. /healthz returns only { ok: true } without X-AGY-Local-Secret, and full non-secret metadata with it
      const unauthHealth = await rawHttpRequest({ port: proxyPort, method: 'GET', path: '/healthz' });
      assert.equal(unauthHealth.statusCode, 200);
      assert.deepEqual(unauthHealth.json, { ok: true });

      const health = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/healthz',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json.ok, true);
      assert.equal(health.json.mode, 'vscode_extension_dpop');
      assert.equal(health.json.deviceId, 'dev-test-01');
      assert.equal(health.json.userEmail, 'citizen@dga.go.th');
      assert.equal(health.json.teamName, 'Citizen AI Cohort 2026');
      assert.equal(health.json.port, proxyPort);
      assert.equal(health.text.includes(localSecret), false);
      assert.equal(health.text.includes('rt_'), false);
      assert.equal(health.text.includes(kp.privateJwk.d), false);

      // 2. Reject missing or wrong X-AGY-Local-Secret with 403
      const noSecret = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        body: { contents: [] },
      });
      assert.equal(noSecret.statusCode, 403);

      const wrongSecret = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: { 'X-AGY-Local-Secret': 'wrong-secret' },
        body: { contents: [] },
      });
      assert.equal(wrongSecret.statusCode, 403);

      // 3. DNS-rebinding Host and path traversal checks
      const badHost = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/healthz',
        headers: { Host: 'evil.example.com' },
      });
      assert.equal(badHost.statusCode, 403);

      const traversal = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/../secret',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(traversal.statusCode, 400);

      // 4. Standard inference triggers initial token fetch, strips local secret, injects Bearer + DPoP
      const inferResp = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'Content-Type': 'application/json',
          'X-AGY-Local-Secret': localSecret,
        },
        body: { contents: [{ parts: [{ text: '2+2' }] }] },
      });
      assert.equal(inferResp.statusCode, 200);
      assert.equal(inferResp.json.ok, true);
      assert.equal(refreshCallCount, 1);
      assert.equal(savedCredentialsHistory.length, 1);
      assert.equal(savedCredentialsHistory[0].refreshToken, 'rt_rotated_secret_token_1');
      assert.equal('accessToken' in savedCredentialsHistory[0], false, 'accessToken must NEVER be persisted');

      // 5. Streaming SSE delivers chunk 1 immediately BEFORE chunk 2 arrives (zero buffering!)
      const sseArrivalTimes = [];
      const sseChunks = [];
      await new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: proxyPort,
            method: 'POST',
            path: '/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse',
            headers: {
              'Content-Type': 'application/json',
              'X-AGY-Local-Secret': localSecret,
            },
          },
          (res) => {
            assert.equal(res.statusCode, 200);
            res.on('data', (c) => {
              sseArrivalTimes.push(Date.now());
              sseChunks.push(c.toString('utf8'));
            });
            res.on('end', resolve);
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify({ contents: [] }));
      });
      assert.ok(sseChunks.join('').includes('"chunk":1'));
      assert.ok(sseChunks.join('').includes('"chunk":2'));
      assert.ok(sseChunks.length >= 2, `Expected incremental SSE chunks, got ${sseChunks.length}`);
      assert.ok(
        sseArrivalTimes[sseArrivalTimes.length - 1] - sseArrivalTimes[0] >= 25,
        'Expected SSE chunk 1 to flush before delayed chunk 2',
      );

      // 6. OTLP telemetry route /agy-otel/v1/logs
      const otelResp = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/agy-otel/v1/logs',
        headers: {
          'Content-Type': 'application/json',
          'X-AGY-Local-Secret': localSecret,
        },
        body: { resourceLogs: [] },
      });
      assert.equal(otelResp.statusCode, 200);
      assert.equal(otelResp.json.accepted, true);

      // 7. Single-flight refresh lock under 5 concurrent requests after expiry (within 5s safety margin)
      fakeNowMs += 896 * 1000; // Within the 5s expiry safety margin (900 - 896 = 4s remaining)
      const beforeRefreshCount = refreshCallCount;
      const concurrentResults = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          rawHttpRequest({
            port: proxyPort,
            method: 'POST',
            path: `/v1beta/models/gemini-4-hydrogen:generateContent`,
            headers: {
              'Content-Type': 'application/json',
              'X-AGY-Local-Secret': localSecret,
            },
            body: { idx },
          }),
        ),
      );
      for (const r of concurrentResults) {
        assert.equal(r.statusCode, 200);
        assert.equal(r.json.tokenUsed, activeExpectedAccessToken);
      }
      assert.equal(
        refreshCallCount,
        beforeRefreshCount + 1,
        'Single-flight lock must trigger EXACTLY ONE refresh across 5 concurrent requests',
      );
      assert.equal(savedCredentialsHistory.length, 2);
      assert.equal(savedCredentialsHistory[1].refreshToken, 'rt_rotated_secret_token_2');
      assert.equal('accessToken' in savedCredentialsHistory[1], false);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubServer.close(resolve));
    }
  });

  it('supports fallback to POST <brokerUrl>/token/refresh when /token returns 404', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(16);
    const token = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'fallback');
    let hitRefreshFallback = false;

    const stubServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/broker/token/refresh') {
          hitRefreshFallback = true;
          dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'POST',
            expectedUrl: `http://127.0.0.1:${stubPort}/broker/token/refresh`,
            expectedThumbprint: kp.jwkThumbprint,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-fb-1',
              accessToken: token,
              refreshToken: 'rt_fallback_rotated_123456',
              expiresIn: 900,
            }),
          );
          return;
        }
        if (reqUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
      });
    });

    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-fb-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_initial_fb_123456',
    });

    const { port: proxyPort } = await proxy.start();
    try {
      const res = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(hitRefreshFallback, true);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubServer.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
// 5. VSIX Zero-Dependency Packager Verification
// ---------------------------------------------------------------------------
describe('build_vsix.mjs', () => {
  it('builds a valid PKZIP .vsix archive with extension.vsixmanifest and all src/*.js files', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-vsix-'));
    try {
      const outPath = path.join(tmpDir, 'agy-connect-test.vsix');
      const result = buildVsix({ rootDir: EXT_ROOT, outPath });

      assert.equal(result.publisher, 'antigravity-gateway');
      assert.equal(result.id, 'agy-connect');
      assert.equal(result.version, '2.0.0');
      assert.ok(fs.existsSync(outPath));

      const raw = fs.readFileSync(outPath);
      assert.equal(raw.readUInt32LE(0), 0x04034b50, 'VSIX must begin with PKZIP local header signature');

      // Pure Node.js PKZIP Central Directory + CRC-32 + DEFLATE integrity verification
      const eocdSig = 0x06054b50;
      let eocdPos = -1;
      for (let i = raw.length - 22; i >= Math.max(0, raw.length - 65557); i--) {
        if (raw.readUInt32LE(i) === eocdSig) {
          eocdPos = i;
          break;
        }
      }
      assert.ok(eocdPos >= 0, 'VSIX missing End of Central Directory record');
      const totalEntries = raw.readUInt16LE(eocdPos + 10);
      const cdOffset = raw.readUInt32LE(eocdPos + 16);
      const entries = new Map();
      let ptr = cdOffset;
      for (let idx = 0; idx < totalEntries; idx++) {
        assert.equal(raw.readUInt32LE(ptr), 0x02014b50, 'Invalid Central Directory signature');
        const method = raw.readUInt16LE(ptr + 10);
        const expectedCrc = raw.readUInt32LE(ptr + 16);
        const compSize = raw.readUInt32LE(ptr + 20);
        const uncompSize = raw.readUInt32LE(ptr + 24);
        const nameLen = raw.readUInt16LE(ptr + 28);
        const extraLen = raw.readUInt16LE(ptr + 30);
        const commentLen = raw.readUInt16LE(ptr + 32);
        const localHeaderOffset = raw.readUInt32LE(ptr + 42);
        const name = raw.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8');
        ptr += 46 + nameLen + extraLen + commentLen;

        assert.equal(raw.readUInt32LE(localHeaderOffset), 0x04034b50, `Invalid local header for ${name}`);
        const lNameLen = raw.readUInt16LE(localHeaderOffset + 26);
        const lExtraLen = raw.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
        const compressed = raw.subarray(dataStart, dataStart + compSize);
        const content =
          method === 0
            ? compressed
            : method === 8
              ? zlib.inflateRawSync(compressed)
              : (() => {
                  throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
                })();
        assert.equal(content.length, uncompSize, `Size mismatch for ${name}`);
        if (typeof zlib.crc32 === 'function') {
          assert.equal(zlib.crc32(content) >>> 0, expectedCrc, `CRC-32 mismatch for ${name}`);
        }
        entries.set(name, content.toString('utf8'));
      }

      const inspected = {
        names: [...entries.keys()],
        manifest: entries.get('extension.vsixmanifest') || '',
        ct: entries.get('[Content_Types].xml') || '',
        pkg: JSON.parse(entries.get('extension/package.json') || '{}'),
      };
      for (const expectedEntry of [
        '[Content_Types].xml',
        'extension.vsixmanifest',
        'extension/package.json',
        'extension/README.md',
        'extension/src/antigravityBridge.js',
        'extension/src/autoUpdater.js',
        'extension/src/brand.js',
        'extension/src/claudeCode.js',
        'extension/src/codexCli.js',
        'extension/src/configBackup.js',
        'extension/src/dpopCrypto.js',
        'extension/src/extension.js',
        'extension/src/loopbackProxy.js',
        'extension/src/modelVisuals.js',
        'extension/src/netTransport.js',
        'extension/src/sessionLease.js',
        'extension/src/uninstallHook.js',
        'extension/src/uriValidator.js',
        'extension/src/usageTracker.js',
        'extension/src/usageWebview.js',
        'extension/src/workspaceAttribution.js',
        'extension/assets/gateway-activitybar.svg',
        'extension/assets/gateway-icon.svg',
        'extension/assets/icon.png',
      ]) {
        assert.ok(
          inspected.names.includes(expectedEntry),
          `VSIX missing required entry: ${expectedEntry}`,
        );
      }

      assert.ok(inspected.manifest.includes('Publisher="antigravity-gateway"'));
      assert.ok(inspected.manifest.includes('Id="agy-connect"'));
      assert.ok(inspected.manifest.includes('Version="2.0.0"'));
      assert.ok(inspected.manifest.includes('<Icon>extension/assets/icon.png</Icon>'));
      assert.ok(inspected.manifest.includes('Microsoft.VisualStudio.Services.Icons.Default'));
      assert.ok(inspected.ct.includes('Extension=".vsixmanifest"'));
      assert.ok(inspected.ct.includes('Extension=".svg"'));
      assert.ok(inspected.ct.includes('Extension=".png"'));
      assert.equal(inspected.pkg.icon, 'assets/icon.png');
      assert.equal(inspected.pkg.name, 'agy-connect');
      assert.equal(inspected.pkg.publisher, 'antigravity-gateway');
      assert.equal(inspected.pkg.version, '2.0.0');
      assert.equal(inspected.pkg.dependencies, undefined, 'VSIX must have zero external npm dependencies');
      assert.equal(
        inspected.pkg.scripts && inspected.pkg.scripts['vscode:uninstall'],
        'node ./src/uninstallHook.js',
      );
      assert.equal(
        inspected.pkg.contributes?.viewsContainers?.activitybar?.[0]?.id,
        'agyConnect',
      );
      assert.equal(
        inspected.pkg.contributes?.views?.agyConnect?.[0]?.id,
        'agyConnect.usageView',
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Extension Entrypoint Smoke Test (Mocked VS Code Host)
// ---------------------------------------------------------------------------
describe('extension.js lifecycle & secret hygiene', () => {
  it('registers URI handler + 4 commands, persists credentials without accessToken, and reverts cleanly', async () => {
    const registeredCommands = new Map();
    let registeredUriHandler = null;
    const secretMap = new Map();
    const infoMessages = [];
    const statusBar = { text: '', tooltip: '', command: '', show() {}, dispose() {} };

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'trustedBrokerHosts') return [];
            if (key === 'localPort') return 8787;
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: (handler) => {
          registeredUriHandler = handler;
          return { dispose() {} };
        },
        showInformationMessage: async (msg) => {
          infoMessages.push(msg);
          return 'Connect';
        },
        showWarningMessage: async () => 'Disconnect & Restore',
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error toast: ${msg}`);
        },
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: (id, cb) => {
          registeredCommands.set(id, cb);
          return { dispose() {} };
        },
      },
      env: { openExternal: async () => true },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      // Verify sanitizePersistedCredentials strictly drops accessToken
      const sanitized = ext.sanitizePersistedCredentials({
        deviceId: 'dev-1',
        privateJwk: { kty: 'EC' },
        publicJwk: { kty: 'EC' },
        refreshToken: 'rt_1',
        accessToken: 'agy_bt_MUST_NEVER_BE_PERSISTED',
        brokerUrl: 'https://ai.dga.go.th/api/v1/broker/',
        gatewayUrl: 'https://gw.dga.go.th/',
        userEmail: 'alice@dga.go.th',
        teamName: 'Cohort A',
        cohortExpiresAt: '2026-12-31T00:00:00Z',
      });
      assert.equal('accessToken' in sanitized, false);
      assert.equal(sanitized.brokerUrl, 'https://ai.dga.go.th/api/v1/broker');
      assert.equal(sanitized.gatewayUrl, 'https://gw.dga.go.th');

      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => {
            secretMap.set(k, v);
          },
          delete: async (k) => {
            secretMap.delete(k);
          },
        },
      };

      await ext.activate(mockContext);
      assert.ok(registeredUriHandler, 'URI handler must be registered');
      for (const cmd of [
        'agyConnect.connect',
        'agyConnect.connectWithCode',
        'agyConnect.status',
        'agyConnect.revert',
      ]) {
        assert.ok(registeredCommands.has(cmd), `Command ${cmd} must be registered`);
      }
      assert.equal(statusBar.text, '$(shield) AI Gateway: Not Connected');

      // Exercise completeBootstrapEnrollment + revokeDeviceBestEffort + probeLocalHealth against local stub
      const kp = dpopCrypto.generateDeviceKeypair();
      let revokedDeviceId = null;
      const brokerStub = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, `http://${req.headers.host}`);
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
          if (req.method === 'GET' && reqUrl.pathname === '/healthz') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, mode: 'standalone_daemon' }));
            return;
          }
          if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/complete-bootstrap') {
            dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
              expectedMethod: 'POST',
              expectedUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker/device/complete-bootstrap`,
              expectedThumbprint: kp.jwkThumbprint,
            });
            assert.equal(body.bootstrapCode, 'boot_valid_code_123456');
            assert.deepEqual(body.publicJwk, kp.publicJwk);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                deviceId: 'dev-ext-01',
                accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
                refreshToken: 'rt_ext_01_secret',
                expiresIn: 900,
                gatewayUrl: `http://127.0.0.1:${brokerPort}`,
                userEmail: 'citizen@dga.go.th',
                teamName: 'Citizen Cohort',
              }),
            );
            return;
          }
          if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/revoke') {
            dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
              expectedMethod: 'POST',
              expectedUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker/revoke`,
              expectedThumbprint: kp.jwkThumbprint,
            });
            revokedDeviceId = body.deviceId;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ revoked: true, deviceId: body.deviceId }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      await new Promise((resolve) => brokerStub.listen(0, '127.0.0.1', resolve));
      const brokerPort = brokerStub.address().port;
      try {
        const probe = await ext.probeLocalHealth(brokerPort);
        assert.equal(probe.healthy, true);
        assert.equal(probe.endpoint, '/healthz');

        const enrolled = await ext.completeBootstrapEnrollment({
          brokerUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker`,
          code: 'boot_valid_code_123456',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
        });
        assert.equal(enrolled.deviceId, 'dev-ext-01');
        assert.equal(enrolled.refreshToken, 'rt_ext_01_secret');

        const revRes = await ext.revokeDeviceBestEffort({
          deviceId: enrolled.deviceId,
          refreshToken: enrolled.refreshToken,
          brokerUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker`,
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
        });
        assert.equal(revRes.revoked, true);
        assert.equal(revokedDeviceId, 'dev-ext-01');
      } finally {
        await new Promise((resolve) => brokerStub.close(resolve));
      }

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Phase 1D Hardening & Parity Tests (EUX-02, EUX-03, EUX-07, EUX-08, EUX-09, GW-07)
// ---------------------------------------------------------------------------

/**
 * Helper to create a configurable mocked VS Code host and load a fresh `extension.js`.
 */
function loadExtensionWithMockVscode({
  trustedBrokerHosts = [],
  defaultBrokerUrl = '',
  defaultGatewayUrl = '',
  autoUpdate = undefined,
  localPort = 8787,
  inputResponses = [],
  onWarningModal = null,
  onInfoModal = null,
  postJsonOverride = null,
} = {}) {
  const registeredCommands = new Map();
  let registeredUriHandler = null;
  const secretMap = new Map();
  const inputPrompts = [];
  const warningModals = [];
  const infoModals = [];
  const errorMessages = [];
  const outputLines = [];
  const statusBar = {
    text: '',
    tooltip: '',
    command: '',
    backgroundColor: undefined,
    show() {},
    dispose() {},
  };

  let inputCursor = 0;

  const mockVscode = {
    StatusBarAlignment: { Right: 2 },
    ThemeColor: class ThemeColor {
      constructor(id) {
        this.id = id;
      }
    },
    workspace: {
      getConfiguration: () => ({
        get: (key, def) => {
          if (key === 'trustedBrokerHosts') return trustedBrokerHosts;
          if (key === 'defaultBrokerUrl') return defaultBrokerUrl;
          if (key === 'defaultGatewayUrl') return defaultGatewayUrl;
          if (key === 'autoUpdate' && autoUpdate !== undefined) return autoUpdate;
          if (key === 'localPort') return localPort;
          return def;
        },
      }),
    },
    window: {
      createOutputChannel: () => ({
        appendLine: (line) => outputLines.push(line),
        dispose() {},
      }),
      createStatusBarItem: () => statusBar,
      registerUriHandler: (handler) => {
        registeredUriHandler = handler;
        return { dispose() {} };
      },
      showInformationMessage: async (msg, options, ...items) => {
        infoModals.push({ msg, options, items });
        if (onInfoModal) return onInfoModal(msg, options, items);
        return items[0] || 'Connect';
      },
      showWarningMessage: async (msg, options, ...items) => {
        warningModals.push({ msg, options, items });
        if (onWarningModal) return onWarningModal(msg, options, items);
        return undefined;
      },
      showErrorMessage: async (msg) => {
        errorMessages.push(msg);
        return undefined;
      },
      showQuickPick: async () => undefined,
      showInputBox: async (opts) => {
        inputPrompts.push(opts);
        const val = inputResponses[inputCursor];
        inputCursor += 1;
        if (typeof val === 'string' && typeof opts.validateInput === 'function') {
          const validationErr = opts.validateInput(val);
          if (validationErr) {
            throw new Error(`Input rejected by validateInput: ${validationErr}`);
          }
        }
        return val;
      },
    },
    commands: {
      registerCommand: (id, cb) => {
        registeredCommands.set(id, cb);
        return { dispose() {} };
      },
    },
    env: { openExternal: async () => true },
    Uri: { parse: (s) => ({ toString: () => s }) },
  };

  const mockContext = {
    subscriptions: [],
    secrets: {
      get: async (k) => secretMap.get(k),
      store: async (k, v) => {
        secretMap.set(k, v);
      },
      delete: async (k) => {
        secretMap.delete(k);
      },
    },
  };

  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    if (postJsonOverride && request === './loopbackProxy') {
      return {
        ...loopbackProxy,
        postJsonBuiltin: postJsonOverride,
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const extPath = require.resolve('../src/extension.js');
  delete require.cache[extPath];
  const ext = require('../src/extension.js');

  const cleanup = async () => {
    try {
      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[extPath];
    }
  };

  return {
    ext,
    mockContext,
    secretMap,
    statusBar,
    registeredCommands,
    getRegisteredUriHandler: () => registeredUriHandler,
    inputPrompts,
    warningModals,
    infoModals,
    errorMessages,
    outputLines,
    cleanup,
  };
}

/**
 * Finds an unused ephemeral port >= 1024 on 127.0.0.1 for isolated extension tests.
 */
async function allocateFreeLocalPort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

describe('EUX-02 & EUX-09: paste full deep-link fallback & unpinned host warning', () => {
  it('auto-parses pasted antigravity:// link in connectWithCode without asking for Broker URL and shows Unverified Host warning when trustedBrokerHosts is empty', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-eux02-unverified-'));
    const freePort = await allocateFreeLocalPort();
    const bootstrapCalls = [];

    const deepLink =
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_DeepLink123456&broker=https%3A%2F%2Fai.dga.go.th%2Fapi%2Fv1%2Fbroker&gateway=https%3A%2F%2Fgw.dga.go.th&controlPlane=https%3A%2F%2Fportal.dga.go.th';

    // 1. When trustedBrokerHosts is empty and user keeps default Cancel, enrollment aborts cleanly
    const cancelHarness = loadExtensionWithMockVscode({
      trustedBrokerHosts: [],
      localPort: freePort,
      inputResponses: [deepLink],
      onWarningModal: (_msg, _opts, items) => items[0], // First button MUST be Cancel
    });
    try {
      await cancelHarness.ext.activate(cancelHarness.mockContext);
      const ok = await cancelHarness.ext.handleConnectWithCode(cancelHarness.mockContext, {
        homeDir,
      });
      assert.equal(ok, false);
      assert.equal(
        cancelHarness.inputPrompts.length,
        1,
        'Pasting full antigravity:// deep link must NOT open a second Broker URL prompt',
      );
      assert.equal(cancelHarness.warningModals.length, 1);
      const warn = cancelHarness.warningModals[0];
      assert.equal(warn.options.modal, true);
      assert.ok(warn.msg.includes('Unverified Host'), 'Modal must clearly label Unverified Host');
      assert.ok(
        warn.msg.includes(
          "Connect AI Enterprise Gateway to unverified host 'ai.dga.go.th'? Only continue if this is your organization's official domain.",
        ),
      );
      assert.equal(warn.items[0].title, 'Cancel');
      assert.equal(warn.items[0].isCloseAffordance, true);
      assert.equal(warn.items[1].title, 'Connect');
      assert.equal(fs.existsSync(configBackup.getBackupPaths(homeDir).configPath), false);
    } finally {
      await cancelHarness.cleanup();
    }

    // 2. When trustedBrokerHosts matches '*.go.th', modal says Verified Trusted Host and enrollment completes with allowedModels
    const verifiedHarness = loadExtensionWithMockVscode({
      trustedBrokerHosts: ['*.go.th'],
      localPort: freePort,
      inputResponses: [deepLink],
      onInfoModal: (_msg, _opts, items) => items.find((i) => i.title === 'Connect') || 'Connect',
      postJsonOverride: async (endpoint, payload, headers) => {
        bootstrapCalls.push({ endpoint, payload, headers });
        dpopCrypto.verifyDpopProofForTest(headers.DPoP, {
          expectedMethod: 'POST',
          expectedUrl: endpoint,
        });
        return {
          statusCode: 200,
          bodyText: '',
          json: {
            deviceId: 'dev-deeplink-01',
            accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
            refreshToken: 'rt_deeplink_secret_01',
            expiresIn: 900,
            brokerUrl: 'https://ai.dga.go.th/api/v1/broker',
            gatewayUrl: 'https://gw.dga.go.th',
            userEmail: 'citizen@dga.go.th',
            teamName: 'Citizen Cohort',
            allowedModels: [
              {
                modelId: 'gemini-4-hydrogen',
                displayName: 'Gemini 4 Hydrogen',
                provider: 'google',
                supportsThinking: true,
              },
              {
                modelId: 'claude-sonnet-4-5',
                displayName: 'Claude Sonnet 4.5',
                provider: 'anthropic',
                supportsThinking: true,
              },
            ],
          },
        };
      },
    });
    try {
      await verifiedHarness.ext.activate(verifiedHarness.mockContext);
      const ok = await verifiedHarness.ext.handleConnectWithCode(verifiedHarness.mockContext, {
        homeDir,
      });
      assert.equal(ok, true);
      assert.equal(verifiedHarness.inputPrompts.length, 1);
      assert.equal(verifiedHarness.warningModals.length, 0);
      assert.ok(
        verifiedHarness.infoModals.some(
          (m) =>
            m.options &&
            m.options.modal === true &&
            m.msg.includes('Verified Trusted Host') &&
            m.msg.includes('ai.dga.go.th'),
        ),
        'Expected Verified Trusted Host modal for pinned host',
      );
      assert.equal(bootstrapCalls.length, 1);
      assert.equal(
        bootstrapCalls[0].endpoint,
        'https://ai.dga.go.th/api/v1/broker/device/complete-bootstrap',
      );
      assert.equal(bootstrapCalls[0].payload.bootstrapCode, 'boot_DeepLink123456');

      const cfg = JSON.parse(
        fs.readFileSync(configBackup.getBackupPaths(homeDir).configPath, 'utf8'),
      );
      assert.equal(cfg.gateway.url, `http://127.0.0.1:${freePort}`);
      assert.deepEqual(
        cfg.models.list.map((m) => m.modelId),
        [
          'gemini-4-hydrogen-low',
          'gemini-4-hydrogen-medium',
          'gemini-4-hydrogen-high',
          'gemini-4-hydrogen-xhigh',
          'claude-sonnet-4-5-low',
          'claude-sonnet-4-5-medium',
          'claude-sonnet-4-5-high',
          'claude-sonnet-4-5-max',
        ],
      );
      assert.equal(verifiedHarness.statusBar.text, '$(shield) AI Gateway: Connected');
    } finally {
      await verifiedHarness.cleanup();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('auto-parses vscode:// links, falls back to defaultBrokerUrl for raw codes, and prompts Broker URL only when raw code has no defaultBrokerUrl', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-eux02-raw-'));
    try {
      // Case A: vscode:// link -> 1 prompt only
      const vscodeLink =
        'vscode://antigravity-gateway.agy-connect/enroll?code=boot_VscodeLink1234&broker=https%3A%2F%2Fportal.agency.gov%2Fapi%2Fv1%2Fbroker';
      const hVscode = loadExtensionWithMockVscode({
        trustedBrokerHosts: [],
        inputResponses: [vscodeLink],
        onWarningModal: () => undefined,
      });
      try {
        await hVscode.ext.activate(hVscode.mockContext);
        await hVscode.ext.handleConnectWithCode(hVscode.mockContext, { homeDir });
        assert.equal(hVscode.inputPrompts.length, 1);
        assert.equal(hVscode.warningModals.length, 1);
        assert.ok(hVscode.warningModals[0].msg.includes("unverified host 'portal.agency.gov'"));
      } finally {
        await hVscode.cleanup();
      }

      // Case B: raw code WITH defaultBrokerUrl -> 1 prompt only (no Broker URL prompt!)
      const hDefaultBroker = loadExtensionWithMockVscode({
        trustedBrokerHosts: ['portal.agency.gov'],
        defaultBrokerUrl: 'https://portal.agency.gov/api/v1/broker',
        inputResponses: ['boot_RawWithDefault1234'],
        onInfoModal: () => undefined,
      });
      try {
        await hDefaultBroker.ext.activate(hDefaultBroker.mockContext);
        await hDefaultBroker.ext.handleConnectWithCode(hDefaultBroker.mockContext, { homeDir });
        assert.equal(hDefaultBroker.inputPrompts.length, 1);
        assert.equal(hDefaultBroker.infoModals.length, 1);
        assert.ok(hDefaultBroker.infoModals[0].msg.includes('Verified Trusted Host'));
      } finally {
        await hDefaultBroker.cleanup();
      }

      // Case C: raw code WITHOUT defaultBrokerUrl -> prompts Broker URL as 2nd InputBox
      const hNoDefaultBroker = loadExtensionWithMockVscode({
        trustedBrokerHosts: [],
        defaultBrokerUrl: '',
        inputResponses: ['boot_RawNoDefault1234', 'https://manual.agency.gov/api/v1/broker'],
        onWarningModal: () => undefined,
      });
      try {
        await hNoDefaultBroker.ext.activate(hNoDefaultBroker.mockContext);
        await hNoDefaultBroker.ext.handleConnectWithCode(hNoDefaultBroker.mockContext, { homeDir });
        assert.equal(hNoDefaultBroker.inputPrompts.length, 2);
        assert.equal(hNoDefaultBroker.warningModals.length, 1);
        assert.ok(
          hNoDefaultBroker.warningModals[0].msg.includes("unverified host 'manual.agency.gov'"),
        );
      } finally {
        await hNoDefaultBroker.cleanup();
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('EUX-07: loopback proxy deviceId ownership check & ephemeral port fallback', () => {
  it('starts in-process proxy on ephemeral port and updates config.json with own X-AGY-Local-Secret when a different deviceId owns localPort, and reuses when deviceId matches', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-eux07-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    let stubDeviceId = 'dev-other-user-999';
    let stubSecret = 'other-daemon-secret-must-not-be-reused';

    // Simulate an external standalone daemon already healthy on localPort
    const existingDaemon = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        writeHmacHealth(req, res, stubSecret, {
          ok: true,
          mode: 'standalone_daemon',
          deviceId: stubDeviceId,
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => existingDaemon.listen(0, '127.0.0.1', resolve));
    const occupiedPort = existingDaemon.address().port;

    const myCreds = {
      deviceId: 'dev-mine-001',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      refreshToken: 'rt_mine_secret_001',
      brokerUrl: 'https://ai.dga.go.th/api/v1/broker',
      gatewayUrl: 'https://gw.dga.go.th',
      userEmail: 'alice@dga.go.th',
      teamName: 'Cohort A',
      cohortExpiresAt: null,
    };

    try {
      // Seed config.json with the OTHER daemon's secret to ensure we NEVER inherit it on conflict
      configBackup.applyGatewayConfig({
        homeDir,
        port: occupiedPort,
        localSecret: 'other-daemon-secret-must-not-be-reused',
      });

      // 1. Different deviceId owns occupiedPort -> MUST NOT reuse; must bind ephemeral port & rewrite config.json
      const hConflict = loadExtensionWithMockVscode({ localPort: occupiedPort });
      try {
        await hConflict.ext.activate(hConflict.mockContext);
        const started = await hConflict.ext.ensureLoopbackProxyRunning(
          hConflict.mockContext,
          myCreds,
          null,
          0,
          { homeDir },
        );
        assert.equal(started.externalDaemon, false);
        assert.equal(started.portConflict, true);
        assert.equal(started.conflictingDeviceId, 'dev-other-user-999');
        assert.notEqual(started.port, occupiedPort);
        assert.ok(started.port > 0);

        // Ephemeral per-session localSecret is held in RAM & 0600 config.json, never SecretStorage
        assert.equal(
          await hConflict.mockContext.secrets.get(hConflict.ext.LOCAL_SECRET_KEY),
          undefined,
        );
        const ourSecret = hConflict.ext.getActiveLocalSecret();
        assert.ok(ourSecret && /^[a-f0-9]{64}$/.test(ourSecret));
        assert.notEqual(ourSecret, 'other-daemon-secret-must-not-be-reused');

        const updatedCfg = JSON.parse(
          fs.readFileSync(configBackup.getBackupPaths(homeDir).configPath, 'utf8'),
        );
        assert.equal(updatedCfg.gateway.url, `http://127.0.0.1:${started.port}`);
        assert.equal(updatedCfg.gateway.headers['X-AGY-Local-Secret'], ourSecret);
        assert.equal(updatedCfg.gateway.customHeaders['X-AGY-Local-Secret'], ourSecret);

        const ownHealth = await rawHttpRequest({
          port: started.port,
          method: 'GET',
          path: '/healthz',
          headers: { 'X-AGY-Local-Secret': ourSecret },
        });
        assert.equal(ownHealth.statusCode, 200);
        assert.equal(ownHealth.json.deviceId, 'dev-mine-001');
        assert.ok(
          hConflict.outputLines.some(
            (l) => l.includes('dev-other-user-999') && l.includes('ephemeral'),
          ),
          'Expected clean warning log describing deviceId port conflict fallback',
        );
      } finally {
        await hConflict.cleanup();
      }

      // 2. Matching deviceId owns occupiedPort -> safely reuses external daemon
      stubDeviceId = 'dev-mine-001';
      stubSecret = 'my-daemon-secret-001';
      configBackup.applyGatewayConfig({
        homeDir,
        port: occupiedPort,
        localSecret: stubSecret,
      });
      const hReuse = loadExtensionWithMockVscode({ localPort: occupiedPort });
      try {
        await hReuse.ext.activate(hReuse.mockContext);
        const reused = await hReuse.ext.ensureLoopbackProxyRunning(
          hReuse.mockContext,
          myCreds,
          null,
          0,
          { homeDir },
        );
        assert.equal(reused.externalDaemon, true);
        assert.equal(reused.portConflict, false);
        assert.equal(reused.port, occupiedPort);
        assert.equal(hReuse.statusBar.text, '$(shield) AI Gateway: Connected');
      } finally {
        await hReuse.cleanup();
      }
    } finally {
      await new Promise((resolve) => existingDaemon.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('EUX-03: permanent broker refresh errors, 60s backoff, /healthz metadata & live status bar', () => {
  it('maps permanent broker errors to 401/403 JSON with fix + portalUrl, caches failure for 60s, exposes /healthz fields, and recovers after backoff', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);

    const cases = [
      { code: 'DEVICE_REVOKED', expectedStatus: 401 },
      { code: 'TOKEN_REUSE_DETECTED', expectedStatus: 401 },
      { code: 'COHORT_EXPIRED', expectedStatus: 403 },
      { code: 'USER_INACTIVE', expectedStatus: 403 },
      { code: 'BROKER_DISABLED', expectedStatus: 403 },
    ];

    for (const testCase of cases) {
      let fakeNowMs = Date.now();
      let refreshHits = 0;
      let shouldFail = true;
      const authFailures = [];
      let recoveredCount = 0;

      const stubServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, `http://${req.headers.host}`);
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
            refreshHits += 1;
            if (shouldFail) {
              res.writeHead(testCase.expectedStatus, { 'Content-Type': 'application/json' });
              res.end(
                JSON.stringify({
                  code: testCase.code,
                  error: `Broker rejected refresh with ${testCase.code}`,
                }),
              );
              return;
            }
            const freshToken = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                deviceId: 'dev-auth-err-1',
                accessToken: freshToken,
                refreshToken: 'rt_recovered_secret',
                expiresIn: 900,
              }),
            );
            return;
          }
          if (reqUrl.pathname === '/v1/models') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });

      await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
      const stubPort = stubServer.address().port;

      const proxy = loopbackProxy.createLoopbackProxy({
        port: 0,
        localSecret,
        deviceId: 'dev-auth-err-1',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        gatewayUrl: `http://127.0.0.1:${stubPort}`,
        portalUrl: 'https://portal.example.go.th',
        refreshToken: 'rt_revoked_123456',
        nowFn: () => fakeNowMs,
        onAuthFailure: (err) => authFailures.push(err),
        onAuthRecovered: () => {
          recoveredCount += 1;
        },
      });

      const { port: proxyPort } = await proxy.start();
      try {
        // 1. First request hits broker and returns exact 401/403 actionable JSON (NOT 502)
        const r1 = await rawHttpRequest({
          port: proxyPort,
          method: 'GET',
          path: '/v1/models',
          headers: { 'X-AGY-Local-Secret': localSecret },
        });
        assert.equal(r1.statusCode, testCase.expectedStatus, `Expected ${testCase.expectedStatus} for ${testCase.code}`);
        assert.equal(r1.json.code, testCase.code);
        assert.equal(r1.json.portalUrl, 'https://portal.example.go.th');
        assert.equal(r1.json.reEnrollRequired, true);
        assert.ok(typeof r1.json.fix === 'string' && r1.json.fix.includes('https://portal.example.go.th'));
        assert.equal(refreshHits, 1);
        assert.equal(authFailures.length, 1);
        assert.equal(authFailures[0].code, testCase.code);
        assert.equal(authFailures[0].httpStatus, testCase.expectedStatus);

        // 2. Both /healthz and /_agy_connect/health expose lastErrorCode & lastErrorMessage when authenticated
        for (const hp of ['/healthz', '/_agy_connect/health']) {
          const hUnauth = await rawHttpRequest({ port: proxyPort, method: 'GET', path: hp });
          assert.equal(hUnauth.statusCode, 200);
          assert.deepEqual(hUnauth.json, { ok: true });

          const h = await rawHttpRequest({
            port: proxyPort,
            method: 'GET',
            path: hp,
            headers: { 'X-AGY-Local-Secret': localSecret },
          });
          assert.equal(h.statusCode, 200);
          assert.equal(h.json.lastErrorCode, testCase.code);
          assert.ok(typeof h.json.lastErrorMessage === 'string' && h.json.lastErrorMessage.length > 0);
          assert.equal(h.text.includes(localSecret), false);
          assert.equal(h.text.includes('rt_revoked_123456'), false);
        }

        // 3. Within 60s backoff window: cached error returned with ZERO extra broker calls
        fakeNowMs += 30 * 1000;
        const r2 = await rawHttpRequest({
          port: proxyPort,
          method: 'GET',
          path: '/v1/models',
          headers: { 'X-AGY-Local-Secret': localSecret },
        });
        assert.equal(r2.statusCode, testCase.expectedStatus);
        assert.equal(r2.json.code, testCase.code);
        assert.ok(r2.json.retryAfterSec <= 30 && r2.json.retryAfterSec >= 1);
        assert.equal(refreshHits, 1, 'Permanent error must be cached for 60s without hammering broker');

        // 4. After 60s expires: retries broker; on recovery clears lastErrorCode/Message and emits onAuthRecovered
        shouldFail = false;
        fakeNowMs += 31 * 1000;
        const r3 = await rawHttpRequest({
          port: proxyPort,
          method: 'GET',
          path: '/v1/models',
          headers: { 'X-AGY-Local-Secret': localSecret },
        });
        assert.equal(r3.statusCode, 200);
        assert.equal(refreshHits, 2);
        assert.equal(recoveredCount, 1);

        const hAfter = await rawHttpRequest({
          port: proxyPort,
          method: 'GET',
          path: '/healthz',
          headers: { 'X-AGY-Local-Secret': localSecret },
        });
        assert.equal(hAfter.json.lastErrorCode, null);
        assert.equal(hAfter.json.lastErrorMessage, null);
      } finally {
        await proxy.stop();
        await new Promise((resolve) => stubServer.close(resolve));
      }
    }
  });

  it('immediately updates VS Code status bar to "$(warning) AI Gateway: Reconnect Required" on onAuthFailure', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-eux03-sb-'));
    const freePort = await allocateFreeLocalPort();
    const kp = dpopCrypto.generateDeviceKeypair();

    const stubBroker = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && req.url === '/api/v1/broker/token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'DEVICE_REVOKED',
              error: 'Device revoked by administrator',
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => stubBroker.listen(0, '127.0.0.1', resolve));
    const stubPort = stubBroker.address().port;

    const harness = loadExtensionWithMockVscode({ localPort: freePort });
    try {
      await harness.ext.activate(harness.mockContext);
      const started = await harness.ext.ensureLoopbackProxyRunning(
        harness.mockContext,
        {
          deviceId: 'dev-sb-01',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_revoked_sb',
          brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
          gatewayUrl: `http://127.0.0.1:${stubPort}`,
          controlPlaneUrl: 'https://portal.example.go.th',
          userEmail: 'dev@example.go.th',
          teamName: 'Core Team',
          cohortExpiresAt: null,
        },
        null,
        0,
        { homeDir },
      );
      assert.equal(harness.statusBar.text, '$(shield) AI Gateway: Connected');

      assert.equal(await harness.mockContext.secrets.get(harness.ext.LOCAL_SECRET_KEY), undefined);
      const localSecret = harness.ext.getActiveLocalSecret();
      assert.ok(localSecret && /^[a-f0-9]{64}$/.test(localSecret));
      const res = await rawHttpRequest({
        port: started.port,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json.code, 'DEVICE_REVOKED');
      assert.equal(harness.statusBar.text, '$(warning) AI Gateway: Reconnect Required');
      assert.ok(harness.statusBar.tooltip.includes('DEVICE_REVOKED'));
      assert.ok(harness.statusBar.tooltip.includes('https://portal.example.go.th'));
    } finally {
      await harness.cleanup();
      await new Promise((resolve) => stubBroker.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('GW-07: live allowedModels sync without disturbing original backup manifest', () => {
  it('updates models.list via configBackup.syncAllowedModelsConfig and on /token/refresh while keeping original backup manifest byte-for-byte intact', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-gw07-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);
    const paths = configBackup.getBackupPaths(homeDir);

    // Seed an original user config before enrollment
    fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
    const originalRaw = '{\n  "theme": "crisp-white",\n  "customFlag": true\n}\n';
    fs.writeFileSync(paths.configPath, originalRaw, { mode: 0o600 });

    configBackup.applyGatewayConfig({
      homeDir,
      port: 18787,
      localSecret,
      gatewayUrl: 'https://gw.example.go.th',
    });

    const manifestBefore = fs.readFileSync(paths.manifestPath, 'utf8');
    const goMetaBefore = fs.readFileSync(paths.goMetadataPath, 'utf8');
    const origBackupBefore = fs.readFileSync(paths.originalConfigBackup, 'utf8');

    const syncedModelsPayload = [
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen (Synced)',
        provider: 'google',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon (Synced)',
        provider: 'google',
        supportsThinking: true,
      },
      {
        modelId: 'claude-sonnet-4-5',
        displayName: 'Claude Sonnet 4.5',
        provider: 'anthropic',
        supportsThinking: false,
      },
    ];

    const stubServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/broker/token/refresh') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-gw07-1',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'gw07'),
              refreshToken: 'rt_gw07_rotated',
              expiresIn: 900,
              allowedModels: syncedModelsPayload,
            }),
          );
          return;
        }
        if (reqUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Not Found' }));
      });
    });

    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-gw07-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_gw07_initial',
      onAllowedModels: (modelsList) => {
        configBackup.syncAllowedModelsConfig({ homeDir, allowedModels: modelsList });
      },
    });

    const { port: proxyPort } = await proxy.start();
    try {
      const resp = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(resp.statusCode, 200);

      const updatedCfg = JSON.parse(fs.readFileSync(paths.configPath, 'utf8'));
      assert.equal(updatedCfg.theme, 'crisp-white');
      assert.equal(updatedCfg.customFlag, true);
      assert.equal(updatedCfg.gateway.url, 'http://127.0.0.1:18787');
      assert.deepEqual(updatedCfg.models.list, [
        {
          modelId: 'gemini-4-hydrogen-low',
          displayName: 'Gemini 4 Hydrogen (Synced) (Low)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-hydrogen-medium',
          displayName: 'Gemini 4 Hydrogen (Synced) (Medium)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-hydrogen-high',
          displayName: 'Gemini 4 Hydrogen (Synced) (High)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-hydrogen-xhigh',
          displayName: 'Gemini 4 Hydrogen (Synced) (XHigh)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-neon-low',
          displayName: 'Gemini 4 Neon (Synced) (Low)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-neon-medium',
          displayName: 'Gemini 4 Neon (Synced) (Medium)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-neon-high',
          displayName: 'Gemini 4 Neon (Synced) (High)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'gemini-4-neon-xhigh',
          displayName: 'Gemini 4 Neon (Synced) (XHigh)',
          provider: 'google',
          supportsThinking: true,
        },
        {
          modelId: 'claude-sonnet-4-5',
          displayName: 'Claude Sonnet 4.5',
          provider: 'anthropic',
          supportsThinking: false,
        },
      ]);

      // Original backup manifest and snapshot MUST remain byte-for-byte undisturbed!
      assert.equal(fs.readFileSync(paths.manifestPath, 'utf8'), manifestBefore);
      assert.equal(fs.readFileSync(paths.goMetadataPath, 'utf8'), goMetaBefore);
      assert.equal(fs.readFileSync(paths.originalConfigBackup, 'utf8'), origBackupBefore);

      // Revert MUST still restore original config.json byte-for-byte
      const reverted = configBackup.revertGatewayConfig({ homeDir });
      assert.equal(reverted.action, 'restored_exact');
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), originalRaw);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubServer.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('EUX-08: clean uninstallHook.js', () => {
  it('reverts managed config via runUninstallHook and standalone node execution, while skipping unmanaged user configs', () => {
    // 1. Direct invocation restores pre-install config byte-for-byte
    const homeManaged = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-uninstall-managed-'));
    try {
      const paths = configBackup.getBackupPaths(homeManaged);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      const originalRaw = '{\n  "theme": "original-before-install"\n}\n';
      fs.writeFileSync(paths.configPath, originalRaw, { mode: 0o600 });

      configBackup.applyGatewayConfig({
        homeDir: homeManaged,
        port: 8787,
        localSecret: 'sec-uninstall-1',
      });
      assert.notEqual(fs.readFileSync(paths.configPath, 'utf8'), originalRaw);

      const res = uninstallHook.runUninstallHook({
        homeDir: homeManaged,
        logger: { info() {}, warn() {} },
      });
      assert.equal(res.reverted, true);
      assert.equal(res.skipped, false);
      assert.equal(res.action, 'restored_exact');
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), originalRaw);
      assert.equal(fs.existsSync(paths.manifestPath), false);
    } finally {
      fs.rmSync(homeManaged, { recursive: true, force: true });
    }

    // 2. Unmanaged personal config.json is skipped safely without clobbering
    const homeUnmanaged = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-uninstall-unmanaged-'));
    try {
      const paths = configBackup.getBackupPaths(homeUnmanaged);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      const personalRaw =
        '{\n  "gateway": { "enabled": true, "url": "https://my-personal-gw.example.com" }\n}\n';
      fs.writeFileSync(paths.configPath, personalRaw, { mode: 0o600 });

      const res = uninstallHook.runUninstallHook({
        homeDir: homeUnmanaged,
        logger: { info() {}, warn() {} },
      });
      assert.equal(res.reverted, false);
      assert.equal(res.skipped, true);
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), personalRaw);
    } finally {
      fs.rmSync(homeUnmanaged, { recursive: true, force: true });
    }

    // 3. Direct CLI execution (`node ./src/uninstallHook.js` matching package.json `vscode:uninstall`)
    const homeCli = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-uninstall-cli-'));
    try {
      const paths = configBackup.getBackupPaths(homeCli);
      configBackup.applyGatewayConfig({
        homeDir: homeCli,
        port: 8787,
        localSecret: 'sec-uninstall-cli',
      });
      assert.equal(fs.existsSync(paths.configPath), true);

      execFileSync(process.execPath, [path.join(EXT_ROOT, 'src', 'uninstallHook.js')], {
        cwd: EXT_ROOT,
        env: {
          ...process.env,
          HOME: homeCli,
          USERPROFILE: homeCli,
        },
        stdio: 'pipe',
      });
      assert.equal(fs.existsSync(paths.configPath), false);
      assert.equal(fs.existsSync(paths.manifestPath), false);
    } finally {
      fs.rmSync(homeCli, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 8. Individual Usage Monitoring v1.1.0 Tests (usageTracker, /_agy_connect/usage,
//    usageWebview CSP/XSS, status bar formatting, external daemon polling & alerts)
// ---------------------------------------------------------------------------

function makeSampleCloudUsage(overrides = {}) {
  return {
    user: {
      userId: 'usr-01',
      email: 'dev@agency.go.th',
      displayName: 'Dev User',
      teamName: 'Platform Eng',
      buName: 'Digital Services',
      orgName: 'Citizen AI',
      role: 'developer',
      cohortExpiresAt: '2027-01-31T00:00:00.000Z',
    },
    currency: { code: 'USD', exchangeRateToUsd: 1 },
    limits: {
      daily: {
        scope: 'user_daily',
        label: 'Daily Personal',
        spendUsd: 0.42,
        limitUsd: 25,
        uncapped: false,
        utilizationPct: 1.7,
        remainingPct: 98.3,
        status: 'healthy',
        resetAtIso: '2026-12-19T00:00:00.000Z',
        downgradePct: 90,
        hardStopPct: 100,
        activeTopupUsd: 0,
      },
      monthly: {
        scope: 'user_monthly',
        label: 'Monthly Personal',
        spendUsd: 2.27,
        limitUsd: 200,
        uncapped: false,
        utilizationPct: 1.1,
        remainingPct: 98.9,
        status: 'healthy',
        resetAtIso: '2027-01-01T00:00:00.000Z',
        downgradePct: 90,
        hardStopPct: 100,
        activeTopupUsd: 0,
      },
      teamMonthly: {
        scope: 'team_monthly',
        label: 'Team Pool',
        spendUsd: 420.5,
        limitUsd: 2000,
        uncapped: false,
        utilizationPct: 21.0,
        remainingPct: 79.0,
        status: 'healthy',
        resetAtIso: '2027-01-01T00:00:00.000Z',
        downgradePct: 90,
        hardStopPct: 100,
        activeTopupUsd: 0,
      },
      buMonthly: {
        scope: 'bu_monthly',
        label: 'BU Pool',
        spendUsd: 1200,
        limitUsd: 10000,
        uncapped: false,
        utilizationPct: 12.0,
        remainingPct: 88.0,
        status: 'healthy',
        resetAtIso: '2027-01-01T00:00:00.000Z',
        downgradePct: 90,
        hardStopPct: 100,
        activeTopupUsd: 0,
      },
    },
    windows: {
      today: {
        totalTokens: 120000,
        inputTokens: 50000,
        cachedInputTokens: 45000,
        outputTokens: 20000,
        thinkingTokens: 5000,
        spendUsd: 0.42,
        cacheSavedUsd: 0.12,
        cacheHitRatePct: 47.4,
        requestCount: 12,
        avgTokensPerSec: 68.5,
      },
      month: {
        totalTokens: 1450000,
        inputTokens: 600000,
        cachedInputTokens: 550000,
        outputTokens: 250000,
        thinkingTokens: 50000,
        spendUsd: 2.27,
        cacheSavedUsd: 0.85,
        cacheHitRatePct: 47.8,
        requestCount: 118,
        avgTokensPerSec: 71.2,
      },
      rolling14d: {
        totalTokens: 980000,
        inputTokens: 400000,
        cachedInputTokens: 380000,
        outputTokens: 160000,
        thinkingTokens: 40000,
        spendUsd: 1.85,
        cacheSavedUsd: 0.62,
        cacheHitRatePct: 48.7,
        requestCount: 84,
        avgTokensPerSec: 70.0,
      },
    },
    dailyBurn14d: [
      { date: '2026-12-15', spendUsd: 0.35, totalTokens: 95000, requests: 9 },
      { date: '2026-12-16', spendUsd: 0.88, totalTokens: 240000, requests: 21 },
      { date: '2026-12-17', spendUsd: 0.62, totalTokens: 175000, requests: 16 },
      { date: '2026-12-18', spendUsd: 0.42, totalTokens: 120000, requests: 12 },
    ],
    topModels: [
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen',
        provider: 'google',
        spendUsd: 1.45,
        totalTokens: 950000,
        requests: 82,
        spendSharePct: 63.9,
      },
      {
        modelId: 'gemini-4-neon',
        displayName: 'Gemini 4 Neon',
        provider: 'google',
        spendUsd: 0.82,
        totalTokens: 500000,
        requests: 36,
        spendSharePct: 36.1,
      },
    ],
    topTools: [
      { toolName: 'read_file', category: 'file', invocations: 42, errorCount: 0 },
      { toolName: 'run_command', category: 'shell', invocations: 18, errorCount: 1 },
    ],
    recentRequests: [
      {
        requestId: 'req-cloud-1',
        timestamp: '2026-12-18T04:55:00.000Z',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-hydrogen',
        budgetAction: 'downgraded',
        inputTokens: 12000,
        cachedInputTokens: 8000,
        outputTokens: 1400,
        thinkingTokens: 300,
        costUsd: 0.0124,
        latencyMs: 1420,
        tokensPerSec: 48.2,
        clientSurface: 'antigravity-ide',
        traceId: 'tr-cloud-1',
      },
    ],
    devices: [
      {
        deviceId: 'dev-local-1',
        deviceName: 'workstation-linux',
        os: 'linux',
        arch: 'amd64',
        lastSeenAt: '2026-12-18T04:59:00.000Z',
        isCurrentDevice: true,
      },
    ],
    links: {
      portalUrl: 'https://portal.example.go.th',
      topUpUrl: 'https://portal.example.go.th/?mode=portal&action=topup',
    },
    syncedAt: '2026-12-18T05:00:00.000Z',
    ...overrides,
  };
}

describe('usageTracker (SSE/JSON parsing, DPoP /me/usage, adaptive burn-rate & alerts)', () => {
  it('parses GenAI usageMetadata, OpenAI usage, and >64KB Anthropic message_start/message_delta streams without retaining prompt text', () => {
    // 1. GenAI SSE stream
    const genaiSse = [
      'data: {"candidates":[{"content":{"parts":[{"text":"SECRET_PROMPT_REPLY_MUST_NOT_LEAK"}]}}]}',
      'data: {"modelVersion":"gemini-4-hydrogen","usageMetadata":{"promptTokenCount":15000,"cachedContentTokenCount":10000,"candidatesTokenCount":1200,"thoughtsTokenCount":400}}',
      '',
    ].join('\n');
    const gRes = usageTracker.parseUsageFromResponseText(genaiSse);
    assert.equal(gRes.found, true);
    assert.equal(gRes.inputTokens, 5000);
    assert.equal(gRes.cachedInputTokens, 10000);
    assert.equal(gRes.outputTokens, 1200);
    assert.equal(gRes.thinkingTokens, 400);
    assert.equal(gRes.totalTokens, 16600);
    assert.equal(gRes.model, 'gemini-4-hydrogen');

    // 2. OpenAI JSON usage with cached_tokens + reasoning_tokens
    const openaiJson = JSON.stringify({
      model: 'gpt-6.2-sol',
      usage: {
        prompt_tokens: 8000,
        completion_tokens: 1500,
        prompt_tokens_details: { cached_tokens: 6000 },
        completion_tokens_details: { reasoning_tokens: 500 },
      },
    });
    const oRes = usageTracker.parseUsageFromResponseText(openaiJson);
    assert.equal(oRes.found, true);
    assert.equal(oRes.inputTokens, 2000);
    assert.equal(oRes.cachedInputTokens, 6000);
    assert.equal(oRes.outputTokens, 1000);
    assert.equal(oRes.thinkingTokens, 500);
    assert.equal(oRes.totalTokens, 9500);

    // 3. Anthropic SSE stream > 64 KiB via createStreamTap (head + rolling tail capture)
    let fakeNow = Date.parse('2026-12-18T05:00:00.000Z');
    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => makeStubBrokerAccessToken(Math.floor(fakeNow / 1000) + 900),
      getAuthContext: () => null,
      nowFn: () => fakeNow,
      debounceMs: 60_000,
    });

    const tap = tracker.createStreamTap({
      requestedModel: 'claude-sonnet-5-5',
      startedAtMs: fakeNow,
      statusCode: 200,
      responseHeaders: {
        'x-agy-served-model': 'claude-sonnet-5-5',
        'x-agy-budget-action': 'allowed',
        'x-agy-trace-id': 'tr-anth-1',
        'x-agy-user-spend-usd': '3.5000',
        'x-agy-user-limit-usd': '200.00',
        'x-agy-user-pct': '1.8',
        'x-agy-user-daily-spend-usd': '0.5000',
        'x-agy-user-daily-pct': '2.0',
      },
    });
    tap.onChunk(
      'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":4200,"cache_read_input_tokens":9800,"output_tokens":1}}}\n\n',
    );
    // Feed > 70 KiB of secret body text to ensure head+tail capture works and ZERO body text is retained
    const filler = `data: {"type":"content_block_delta","delta":{"text":"PRIVATE_BODY_${'X'.repeat(4000)}"}}\n\n`;
    for (let i = 0; i < 20; i += 1) {
      tap.onChunk(filler);
    }
    tap.onChunk(
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":720}}\n\n',
    );
    fakeNow += 10_000; // 10 seconds -> 720 / 10 = 72.0 tok/s
    const rec = tap.onEnd();

    assert.equal(rec.inputTokens, 4200);
    assert.equal(rec.cachedInputTokens, 9800);
    assert.equal(rec.outputTokens, 720);
    assert.equal(rec.totalTokens, 14720);
    assert.equal(rec.tokensPerSec, 72);
    assert.equal(rec.budgetAction, 'allowed');
    assert.equal(rec.traceId, 'tr-anth-1');

    const snap = tracker.getSnapshot();
    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes('PRIVATE_BODY_'), false, 'Response text must NEVER be retained');
    assert.equal(snap.localSession.lastHeaderSpendUsd, 3.5);
    assert.equal(snap.localSession.lastHeaderLimitUsd, 200);
    assert.equal(snap.localSession.lastHeaderPct, 1.8);
    assert.equal(snap.localSession.lastHeaderDailySpendUsd, 0.5);
    assert.equal(snap.localSession.lastHeaderDailyPct, 2);
    assert.equal(snap.localSession.liveTokensPerSec, 72);

    // 4. Ring buffer caps strictly at 50 calls
    for (let i = 0; i < 60; i += 1) {
      const t = tracker.createStreamTap({
        requestedModel: `gemini-4-hydrogen`,
        startedAtMs: fakeNow,
        statusCode: 200,
        responseHeaders: { 'x-agy-request-id': `req-ring-${i}` },
      });
      t.onEnd();
    }
    const afterRing = tracker.getSnapshot();
    assert.equal(afterRing.localSession.recentCalls.length, 50);
    assert.equal(afterRing.localSession.recentCalls[0].requestId, 'req-ring-59');
    tracker.stop();
  });

  it('signs GET <brokerUrl>/me/usage with ES256 DPoP ath and retries once on 401 token invalidation', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    let tokenCalls = 0;
    let invalidatedToken = null;
    const fakeNow = Date.parse('2026-12-18T05:00:00.000Z');
    const tok1 = makeStubBrokerAccessToken(Math.floor(fakeNow / 1000) + 900, 'first');
    const tok2 = makeStubBrokerAccessToken(Math.floor(fakeNow / 1000) + 900, 'second');

    const seenRequests = [];
    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => {
        tokenCalls += 1;
        return tokenCalls === 1 ? tok1 : tok2;
      },
      getAuthContext: () => ({
        brokerUrl: 'https://gateway.example.go.th/agy-broker',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
      }),
      onUnauthorizedAccessToken: (tok) => {
        invalidatedToken = tok;
      },
      nowFn: () => fakeNow,
      fetchJson: async (url, headers) => {
        seenRequests.push({ url, headers });
        const expectedTok = seenRequests.length === 1 ? tok1 : tok2;
        assert.equal(url, 'https://gateway.example.go.th/agy-broker/me/usage');
        assert.equal(headers.Authorization, `Bearer ${expectedTok}`);
        dpopCrypto.verifyDpopProofForTest(headers.DPoP, {
          expectedMethod: 'GET',
          expectedUrl: 'https://gateway.example.go.th/agy-broker/me/usage',
          expectedThumbprint: kp.jwkThumbprint,
          expectedAccessToken: expectedTok,
          nowSec: Math.floor(fakeNow / 1000),
        });
        if (seenRequests.length === 1) {
          return { statusCode: 401, bodyText: '{"error":"expired"}', json: { error: 'expired' } };
        }
        return { statusCode: 200, bodyText: '', json: makeSampleCloudUsage() };
      },
    });

    const snap = await tracker.refreshCloud({ force: true });
    assert.equal(seenRequests.length, 2);
    assert.equal(invalidatedToken, tok1);
    assert.equal(snap.ok, true);
    assert.equal(snap.source, 'cloud+local');
    assert.equal(snap.stale, false);
    assert.equal(snap.lastCloudError, null);
    assert.equal(snap.cloud.user.email, 'dev@agency.go.th');
    assert.equal(snap.cloud.limits.monthly.spendUsd, 2.27);
    tracker.stop();
  });

  it('computes adaptive burn-rate polling intervals from 300s idle down to 30s near exhaustion and respects overrides', () => {
    const nowMs = Date.parse('2026-12-18T05:00:00.000Z');
    const idleSnap = {
      cloud: makeSampleCloudUsage(),
      localSession: { lastCallAt: null, recentCalls: [] },
    };
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({ snapshot: idleSnap, nowMs }),
      300_000,
    );

    // Active call within 2m -> 90s
    const activeSnap = {
      cloud: makeSampleCloudUsage(),
      localSession: { lastCallAt: new Date(nowMs - 30_000).toISOString(), recentCalls: [] },
    };
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({ snapshot: activeSnap, nowMs }),
      90_000,
    );

    // 75% utilization -> 60s
    const warnSnap = {
      cloud: makeSampleCloudUsage({
        limits: {
          ...makeSampleCloudUsage().limits,
          monthly: { ...makeSampleCloudUsage().limits.monthly, utilizationPct: 75, spendUsd: 150 },
        },
      }),
      localSession: { lastCallAt: null, recentCalls: [] },
    };
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({ snapshot: warnSnap, nowMs }),
      60_000,
    );

    // 92% utilization -> 30s
    const critSnap = {
      cloud: makeSampleCloudUsage({
        limits: {
          ...makeSampleCloudUsage().limits,
          monthly: { ...makeSampleCloudUsage().limits.monthly, utilizationPct: 92, spendUsd: 184 },
        },
      }),
      localSession: { lastCallAt: null, recentCalls: [] },
    };
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({ snapshot: critSnap, nowMs }),
      30_000,
    );

    // High burn velocity: $1 remaining while burning $0.50/min -> <= 30m to cap -> 30s
    const fastBurnSnap = {
      cloud: makeSampleCloudUsage({
        limits: {
          ...makeSampleCloudUsage().limits,
          daily: {
            ...makeSampleCloudUsage().limits.daily,
            spendUsd: 14,
            limitUsd: 15,
            utilizationPct: 40, // low static pct, but tiny $1 remaining!
          },
        },
      }),
      localSession: {
        lastCallAt: new Date(nowMs - 10_000).toISOString(),
        recentCalls: [{ timestamp: new Date(nowMs - 60_000).toISOString(), costUsd: 0.5 }],
      },
    };
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({ snapshot: fastBurnSnap, nowMs }),
      30_000,
    );

    // User setting override honored (clamped >= 15s)
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({
        snapshot: critSnap,
        nowMs,
        overrideIntervalMs: 120_000,
      }),
      120_000,
    );
    assert.equal(
      usageTracker.computeAdaptivePollIntervalMs({
        snapshot: idleSnap,
        nowMs,
        overrideIntervalMs: 5_000,
      }),
      15_000,
    );
  });

  it('deduplicates 70/85/90/100% threshold alerts per billing month + limit ceiling and resets on top-up or new month', () => {
    let fakeNow = Date.parse('2026-12-18T05:00:00.000Z');
    const evaluator = new usageTracker.ThresholdAlertEvaluator({ nowFn: () => fakeNow });
    const makeSnap = (spendUsd, limitUsd) => {
      const pct = (spendUsd / limitUsd) * 100;
      const cloud = makeSampleCloudUsage();
      cloud.limits.monthly.spendUsd = spendUsd;
      cloud.limits.monthly.limitUsd = limitUsd;
      cloud.limits.monthly.utilizationPct = pct;
      cloud.limits.monthly.remainingPct = Math.max(0, 100 - pct);
      return { ok: true, source: 'cloud+local', cloud, localSession: {} };
    };

    // Below 70% -> null
    assert.equal(evaluator.evaluate(makeSnap(100, 200)), null);
    // Crosses 70% -> fires once
    const a70 = evaluator.evaluate(makeSnap(144, 200));
    assert.ok(a70 && a70.tier === 70 && a70.severity === 'info');
    // Same tier -> deduplicated
    assert.equal(evaluator.evaluate(makeSnap(160, 200)), null);
    // Jumps to 91% -> fires 90% warning
    const a90 = evaluator.evaluate(makeSnap(182, 200));
    assert.ok(a90 && a90.tier === 90 && a90.severity === 'warning');
    assert.equal(evaluator.evaluate(makeSnap(190, 200)), null);
    // Hits 100% -> fires error
    const a100 = evaluator.evaluate(makeSnap(200, 200));
    assert.ok(a100 && a100.tier === 100 && a100.severity === 'error');
    assert.equal(evaluator.evaluate(makeSnap(200, 200)), null);

    // Top-up raises ceiling from $200 to $300 -> resets watermark!
    assert.equal(evaluator.evaluate(makeSnap(200, 300)), null); // 66.7%
    const a70AfterTopup = evaluator.evaluate(makeSnap(216, 300)); // 72%
    assert.ok(a70AfterTopup && a70AfterTopup.tier === 70);

    // New billing month (2027-01) -> resets watermark even on same $300 ceiling!
    fakeNow = Date.parse('2027-01-02T05:00:00.000Z');
    const a70NewMonth = evaluator.evaluate(makeSnap(216, 300));
    assert.ok(a70NewMonth && a70NewMonth.tier === 70 && a70NewMonth.cycleKey === '2027-01');
  });
});

describe('loopbackProxy /_agy_connect/usage & passive wire-tap', () => {
  it('guards /_agy_connect/usage with X-AGY-Local-Secret, taps SSE & 429 headers, and merges ?refresh=1 cloud data', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);
    const fakeNowMs = Date.parse('2026-12-18T05:00:00.000Z');
    const token = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'usage');
    let cloudUsageHits = 0;

    const stubServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/me/usage') {
          cloudUsageHits += 1;
          assert.equal(req.headers.authorization, `Bearer ${token}`);
          dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'GET',
            expectedUrl: `http://127.0.0.1:${stubPort}/api/v1/broker/me/usage`,
            expectedThumbprint: kp.jwkThumbprint,
            expectedAccessToken: token,
            nowSec: Math.floor(fakeNowMs / 1000),
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(makeSampleCloudUsage()));
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1beta/models/gemini-4-neon:streamGenerateContent') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'X-AGY-Requested-Model': 'gemini-4-neon',
            'X-AGY-Served-Model': 'gemini-4-hydrogen',
            'X-AGY-Budget-Action': 'downgraded',
            'X-AGY-Triggered-Scope': 'user_monthly',
            'X-AGY-Request-Id': 'req-live-sse-1',
            'X-AGY-Trace-Id': 'tr-live-sse-1',
            'X-AGY-User-Spend-Usd': '180.5000',
            'X-AGY-User-Limit-Usd': '200.00',
            'X-AGY-User-Pct': '90.3',
            'X-AGY-User-Daily-Spend-Usd': '12.4000',
            'X-AGY-User-Daily-Pct': '49.6',
          });
          res.write('data: {"candidates":[{"content":{"parts":[{"text":"DO_NOT_RECORD_BODY"}]}}]}\n\n');
          res.write(
            'data: {"usageMetadata":{"promptTokenCount":10000,"cachedContentTokenCount":7000,"candidatesTokenCount":600,"thoughtsTokenCount":200}}\n\n',
          );
          res.end();
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1beta/models/gemini-4-argon:generateContent') {
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'X-AGY-Requested-Model': 'gemini-4-argon',
            'X-AGY-Served-Model': 'gemini-4-argon',
            'X-AGY-Budget-Action': 'blocked',
            'X-AGY-Triggered-Scope': 'user_monthly',
            'X-AGY-User-Spend-Usd': '200.0000',
            'X-AGY-User-Limit-Usd': '200.00',
            'X-AGY-User-Pct': '100.0',
          });
          res.end(JSON.stringify({ error: 'Budget cap reached' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-usage-proxy-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_usage_secret_001',
      accessToken: token,
      accessTokenExpiresAt: fakeNowMs + 900_000,
      nowFn: () => fakeNowMs,
      usageTrackerOptions: { debounceMs: 60_000 },
    });

    const { port: proxyPort } = await proxy.start();
    try {
      // 1. Auth & CSRF guards on /_agy_connect/usage
      const noSec = await rawHttpRequest({ port: proxyPort, method: 'GET', path: '/_agy_connect/usage' });
      assert.equal(noSec.statusCode, 403);
      const wrongSec = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/usage',
        headers: { 'X-AGY-Local-Secret': 'wrong' },
      });
      assert.equal(wrongSec.statusCode, 403);
      const badMethod = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/_agy_connect/usage',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(badMethod.statusCode, 405);
      const badOrigin = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/usage',
        headers: { 'X-AGY-Local-Secret': localSecret, Origin: 'https://evil.example.com' },
      });
      assert.equal(badOrigin.statusCode, 403);

      // 2. Proxied SSE inference call populates localSession passively
      const sseRes = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { contents: [{ parts: [{ text: 'SECRET_PROMPT_INPUT' }] }] },
      });
      assert.equal(sseRes.statusCode, 200);
      assert.ok(sseRes.text.includes('DO_NOT_RECORD_BODY'), 'Client must still receive exact wire bytes');

      // 3. Read /_agy_connect/usage (local_only before refresh)
      const localSnap = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/usage',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(localSnap.statusCode, 200);
      assert.equal(localSnap.json.ok, true);
      assert.equal(localSnap.json.source, 'local_only');
      assert.equal(localSnap.json.localSession.requestCount, 1);
      assert.equal(localSnap.json.localSession.inputTokens, 3000);
      assert.equal(localSnap.json.localSession.cachedInputTokens, 7000);
      assert.equal(localSnap.json.localSession.outputTokens, 600);
      assert.equal(localSnap.json.localSession.thinkingTokens, 200);
      assert.equal(localSnap.json.localSession.totalTokens, 10800);
      assert.equal(localSnap.json.localSession.lastModel, 'gemini-4-hydrogen');
      assert.equal(localSnap.json.localSession.lastBudgetAction, 'downgraded');
      assert.equal(localSnap.json.localSession.lastHeaderSpendUsd, 180.5);
      assert.equal(localSnap.json.localSession.lastHeaderLimitUsd, 200);
      assert.equal(localSnap.json.localSession.lastHeaderPct, 90.3);
      assert.equal(localSnap.json.localSession.lastHeaderDailySpendUsd, 12.4);
      assert.equal(localSnap.json.localSession.lastHeaderDailyPct, 49.6);
      assert.equal(localSnap.text.includes('DO_NOT_RECORD_BODY'), false);
      assert.equal(localSnap.text.includes('SECRET_PROMPT_INPUT'), false);
      assert.equal(localSnap.text.includes(token), false);
      assert.equal(localSnap.text.includes('rt_usage_secret_001'), false);

      // 4. 429 block updates localSession immediately
      const blockRes = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-argon:generateContent',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { contents: [] },
      });
      assert.equal(blockRes.statusCode, 429);

      // 5. ?refresh=1 fetches /me/usage with DPoP ath and returns cloud+local
      const cloudSnap = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/usage?refresh=1',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(cloudSnap.statusCode, 200);
      assert.equal(cloudUsageHits, 1);
      assert.equal(cloudSnap.json.source, 'cloud+local');
      assert.equal(cloudSnap.json.cloud.user.email, 'dev@agency.go.th');
      assert.equal(cloudSnap.json.localSession.requestCount, 2);
      assert.equal(cloudSnap.json.localSession.lastBudgetAction, 'blocked');
      assert.equal(cloudSnap.json.localSession.lastHeaderPct, 100);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubServer.close(resolve));
    }
  });
});

describe('usageWebview (strict CSP, XSS escaping & WebviewViewProvider)', () => {
  it('enforces strict nonce CSP with zero inline style/on* attributes and escapes all untrusted strings', () => {
    const xss = '<script>alert("xss")</script>" onload="evil()';
    const cloud = makeSampleCloudUsage();
    cloud.user.email = `alice+${xss}@agency.go.th`;
    cloud.user.teamName = `Team ${xss}`;
    cloud.topModels[0].displayName = `Model ${xss}`;
    cloud.topTools[0].toolName = `tool_${xss}`;
    cloud.devices[0].deviceName = `dev_${xss}`;
    cloud.recentRequests[0].servedModel = `served_${xss}`;

    const snap = {
      ok: true,
      source: 'cloud+local',
      cloud,
      localSession: {
        startedAt: '2026-12-18T04:00:00.000Z',
        requestCount: 1,
        totalTokens: 12000,
        inputTokens: 5000,
        cachedInputTokens: 5000,
        outputTokens: 1500,
        thinkingTokens: 500,
        estimatedSpendUsd: 0.01,
        liveTokensPerSec: 74.2,
        lastModel: 'gemini-4-hydrogen',
        lastBudgetAction: 'allowed',
        lastCallAt: '2026-12-18T04:59:30.000Z',
        recentCalls: [
          {
            requestId: 'req-cloud-1', // duplicate of cloud requestId -> must deduplicate!
            timestamp: '2026-12-18T04:55:00.000Z',
            requestedModel: 'gemini-4-neon',
            servedModel: 'gemini-4-hydrogen',
            budgetAction: 'downgraded',
            inputTokens: 12000,
            cachedInputTokens: 8000,
            outputTokens: 1400,
            thinkingTokens: 300,
            costUsd: 0.0124,
            latencyMs: 1420,
            tokensPerSec: 48.2,
          },
          {
            requestId: 'req-local-only-2',
            timestamp: '2026-12-18T04:59:30.000Z',
            requestedModel: 'gemini-4-hydrogen',
            servedModel: 'gemini-4-hydrogen',
            budgetAction: 'allowed',
            inputTokens: 5000,
            cachedInputTokens: 5000,
            outputTokens: 1500,
            thinkingTokens: 500,
            costUsd: 0.01,
            latencyMs: 900,
            tokensPerSec: 74.2,
          },
        ],
      },
      lastCloudSyncAt: '2026-12-18T05:00:00.000Z',
      lastCloudError: `Sync error ${xss}`,
      stale: false,
    };

    const html = usageWebview.renderUsageWebviewHtml(snap, {
      nonce: 'TestNonce12345678',
      state: {
        connected: true,
        period: 'today',
        nowMs: Date.parse('2026-12-18T05:00:00.000Z'),
      },
    });

    // Strict CSP check
    assert.ok(
      html.includes(
        "content=\"default-src 'none'; style-src 'nonce-TestNonce12345678'; script-src 'nonce-TestNonce12345678';\"",
      ),
    );
    assert.ok(html.includes('<style nonce="TestNonce12345678">'));
    assert.ok(html.includes('<script nonce="TestNonce12345678">'));

    // Zero inline style="..." or real HTML on*= event handler attributes (strict CSP compliance)
    assert.equal(/\sstyle\s*=/i.test(html), false, 'HTML must have ZERO inline style="" attributes');
    assert.equal(
      /<[a-z][^>]*\son[a-z]+\s*=\s*["']/i.test(html),
      false,
      'HTML must have ZERO inline on*= attributes',
    );
    const cleanHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: makeSampleCloudUsage(), localSession: {} },
      { nonce: 'CleanNonce123456', state: { connected: true, period: 'today' } },
    );
    assert.equal(/\son[a-z]+\s*=/i.test(cleanHtml), false, 'Clean HTML must have ZERO on*= strings');

    // Zero unescaped XSS strings anywhere
    assert.equal(html.includes('<script>alert('), false, 'Untrusted <script> tag must be escaped');
    assert.equal(html.includes('" onload="'), false, 'Untrusted attribute breakout must be escaped');
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    // Key UI elements present (personal allowances only, donut, 2-col gauges, 3-tab shell)
    assert.ok(html.includes('120,000 tokens'));
    assert.ok(html.includes('Saved $0.12 · 47% cached'));
    assert.ok(html.includes('74 tok/s'));
    assert.ok(html.includes('Today'));
    assert.ok(html.includes('This month'));
    assert.equal(html.includes('Org unit'), false, 'Webview must never render Org unit dollar gauge');
    assert.equal(html.includes('$420.50'), false, 'Webview must never leak Team Pool spend');
    assert.equal(html.includes('$1,200'), false, 'Webview must never leak BU Pool spend');
    assert.equal(html.includes('$10K'), false, 'Webview must never leak BU Pool dollar cap');
    assert.equal(html.includes('$2K'), false, 'Webview must never leak Team Pool dollar cap');
    assert.equal(html.includes('data-shared-pool-notice'), false, 'Healthy shared pools must render no notice');
    assert.ok(html.includes('This device'));
    assert.ok(html.includes('Downgraded'));
    assert.equal(html.includes('>ALLOW<'), false, 'Normal allowed calls should use subtle dot instead of ALLOW pill');
    assert.ok(html.includes('Request budget'));

    // Merged calls deduplicated by requestId
    const merged = usageWebview.mergeRecentCalls(snap, 10);
    assert.equal(merged.length, 2);
    assert.equal(merged[0].requestId, 'req-local-only-2');
    assert.equal(merged[1].requestId, 'req-cloud-1');

    // Disconnected empty state
    const emptyHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: 'EmptyNonce123456',
      state: { connected: false },
    });
    assert.ok(emptyHtml.includes('Connect to your team gateway'));
    assert.ok(emptyHtml.includes('Sign in with browser'));
  });

  it('implements WebviewViewProvider with period switching and action forwarding', () => {
    const actions = [];
    let messageListener = null;
    const fakeWebviewView = {
      webview: {
        options: null,
        html: '',
        onDidReceiveMessage: (cb) => {
          messageListener = cb;
        },
      },
      onDidDispose: () => {},
    };

    const provider = usageWebview.createUsageViewProvider({
      getUsageSnapshot: () => ({
        ok: true,
        source: 'cloud+local',
        cloud: makeSampleCloudUsage(),
        localSession: {},
        lastCloudSyncAt: '2026-12-18T05:00:00.000Z',
        lastCloudError: null,
        stale: false,
      }),
      getUiState: () => ({ connected: true }),
      onAction: (msg) => actions.push(msg),
    });

    provider.resolveWebviewView(fakeWebviewView);
    assert.ok(fakeWebviewView.webview.html.includes('120,000')); // Today window
    assert.ok(actions.some((a) => a.type === 'viewOpened'));

    messageListener({ type: 'setPeriod', period: 'month' });
    assert.equal(provider.getSelectedPeriod(), 'month');
    assert.ok(fakeWebviewView.webview.html.includes('1,450,000')); // Month window

    messageListener({ type: 'requestTopUp' });
    assert.ok(actions.some((a) => a.type === 'requestTopUp'));
    provider.dispose();
  });
});

describe('extension.js v1.1.0 live status bar, external daemon sync & commands', () => {
  it('formats status bar text, tok/s recency, severity backgrounds, and Markdown tooltips across all formats', () => {
    const origLoad = Module._load;
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
      window: {},
      commands: {},
      env: {},
      Uri: { parse: (s) => s },
    };
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      const nowMs = Date.parse('2026-12-18T05:00:00.000Z');
      const creds = {
        deviceId: 'dev-1',
        userEmail: 'dev@agency.go.th',
        teamName: 'Platform Eng',
      };
      const baseSnap = {
        ok: true,
        source: 'cloud+local',
        cloud: makeSampleCloudUsage(),
        localSession: {
          liveTokensPerSec: 72.4,
          lastCallAt: new Date(nowMs - 10_000).toISOString(), // 10s ago -> show tok/s
          lastBudgetAction: 'allowed',
        },
      };

      // Detailed + active tok/s within 30s (Daily-first headline!)
      const detailed = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: baseSnap,
        format: 'detailed',
        nowMs,
      });
      assert.equal(detailed.text, '$(pulse) AI $0.42/$25 (1.7%) · 72 tok/s');
      assert.equal(detailed.backgroundColorId, null);
      assert.equal(detailed.command, 'agyConnect.openUsageMonitor');
      assert.ok(detailed.tooltipMarkdown.includes('**Daily:**'));
      assert.ok(detailed.tooltipMarkdown.includes('Resets in'));
      assert.ok(detailed.tooltipMarkdown.includes('**Monthly:**'));
      assert.equal(
        detailed.tooltipMarkdown.includes('**Team Pool:**'),
        false,
        'Status bar tooltip must not disclose Team Pool dollar amounts',
      );
      assert.equal(detailed.tooltipMarkdown.includes('$420.50'), false);
      assert.ok(detailed.tooltipMarkdown.includes('47.4%'));

      // Active sharedPoolNotice surfaces non-dollar status in status bar & tooltip
      const sharedWarnCloud = makeSampleCloudUsage();
      sharedWarnCloud.sharedPoolNotice = {
        scope: 'team',
        state: 'downgraded',
        downgradeModelName: 'Gemini 4 Hydrogen',
      };
      const sharedWarnPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: { ok: true, source: 'cloud+local', cloud: sharedWarnCloud, localSession: {} },
        format: 'detailed',
        nowMs,
      });
      assert.equal(sharedWarnPres.backgroundColorId, 'statusBarItem.warningBackground');
      assert.ok(sharedWarnPres.tooltipMarkdown.includes('Team shared budget is in Economy mode'));
      assert.equal(sharedWarnPres.tooltipMarkdown.includes('$420.50'), false);

      // Stale call (> 30s ago) omits tok/s
      const staleTokSnap = {
        ...baseSnap,
        localSession: {
          ...baseSnap.localSession,
          lastCallAt: new Date(nowMs - 45_000).toISOString(),
        },
      };
      const detailedQuiet = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: staleTokSnap,
        format: 'detailed',
        nowMs,
      });
      assert.equal(detailedQuiet.text, '$(pulse) AI $0.42/$25 (1.7%)');

      // Compact & Minimal formats
      const compact = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: staleTokSnap,
        format: 'compact',
        nowMs,
      });
      assert.equal(compact.text, '$(pulse) AI $0.42 (1.7%)');

      const minimal = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: staleTokSnap,
        format: 'minimal',
        nowMs,
      });
      assert.equal(minimal.text, '$(pulse) AI 1.7%');

      // >= 85% warning background (daily cap)
      const warnCloud = makeSampleCloudUsage();
      warnCloud.limits.daily.spendUsd = 22.0;
      warnCloud.limits.daily.utilizationPct = 88.0;
      const warnPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: { ok: true, source: 'cloud+local', cloud: warnCloud, localSession: {} },
        format: 'detailed',
        nowMs,
      });
      assert.equal(warnPres.text, '$(warning) AI $22.00/$25 (88%)');
      assert.equal(warnPres.backgroundColorId, 'statusBarItem.warningBackground');

      // 100% blocked error background (daily cap reached)
      const blockCloud = makeSampleCloudUsage();
      blockCloud.limits.daily.spendUsd = 25;
      blockCloud.limits.daily.utilizationPct = 100;
      blockCloud.limits.daily.status = 'blocked';
      const blockPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: {
          ok: true,
          source: 'cloud+local',
          cloud: blockCloud,
          localSession: { lastBudgetAction: 'blocked' },
        },
        format: 'detailed',
        nowMs,
      });
      assert.equal(blockPres.text, '$(error) AI $25.00/$25 (100%)');
      assert.equal(blockPres.backgroundColorId, 'statusBarItem.errorBackground');

      // Disconnected & Re-enroll click commands
      const disconn = ext.formatStatusBarPresentation({ state: 'disconnected' });
      assert.equal(disconn.command, 'agyConnect.connect');
      const reEnroll = ext.formatStatusBarPresentation({
        state: 're_enroll',
        authError: { code: 'DEVICE_REVOKED', fix: 'Re-enroll now' },
      });
      assert.equal(reEnroll.command, 'agyConnect.connect');
      assert.equal(reEnroll.backgroundColorId, 'statusBarItem.errorBackground');
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
    }
  });

  it('polls external Go daemon /_agy_connect/usage with X-AGY-Local-Secret (zero duplicate cloud polls), registers view provider & commands, and fires deduplicated alerts', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-ext-daemon-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const daemonSecret = 'daemon-shared-local-secret-12345';
    let daemonUsageHits = 0;

    // External Go daemon stub serving /healthz and /_agy_connect/usage
    const daemonUsagePayload = {
      ok: true,
      source: 'cloud+local',
      cloud: makeSampleCloudUsage({
        limits: {
          ...makeSampleCloudUsage().limits,
          monthly: {
            ...makeSampleCloudUsage().limits.monthly,
            spendUsd: 184.0,
            limitUsd: 200,
            utilizationPct: 92.0,
            remainingPct: 8.0,
            status: 'downgraded',
          },
        },
      }),
      localSession: {
        startedAt: '2026-12-18T04:00:00.000Z',
        requestCount: 3,
        totalTokens: 32000,
        inputTokens: 15000,
        cachedInputTokens: 12000,
        outputTokens: 4000,
        thinkingTokens: 1000,
        estimatedSpendUsd: 0.03,
        liveTokensPerSec: 65,
        lastModel: 'gemini-4-hydrogen',
        lastBudgetAction: 'downgraded',
        lastCallAt: new Date(Date.now() - 5000).toISOString(),
        recentCalls: [],
      },
      lastCloudSyncAt: new Date().toISOString(),
      lastCloudError: null,
      stale: false,
    };

    const daemonStub = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      if (reqUrl.pathname === '/healthz') {
        writeHmacHealth(req, res, daemonSecret, {
          ok: true,
          mode: 'standalone_daemon',
          deviceId: 'dev-daemon-match-1',
        });
        return;
      }
      if (reqUrl.pathname === '/_agy_connect/usage') {
        daemonUsageHits += 1;
        if (req.headers['x-agy-local-secret'] !== daemonSecret) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Forbidden' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(daemonUsagePayload));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((resolve) => daemonStub.listen(0, '127.0.0.1', resolve));
    const daemonPort = daemonStub.address().port;

    // Write daemon's X-AGY-Local-Secret to ~/.gemini/config/config.json as Go CLI does
    configBackup.applyGatewayConfig({
      homeDir,
      port: daemonPort,
      localSecret: daemonSecret,
    });

    const registeredViews = new Map();
    const openedUrls = [];
    const executedCmds = [];
    const harness = loadExtensionWithMockVscode({ localPort: daemonPort });
    // Enhance mockVscode on the fly via direct test of exported functions + full mock below
    await harness.cleanup();

    const registeredCommands = new Map();
    const secretMap = new Map();
    const warnings = [];
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(val) {
          this.value = val;
          this.isTrusted = false;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return daemonPort;
            if (key === 'usageAlertsEnabled') return true;
            if (key === 'statusBarFormat') return 'detailed';
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: (viewId, provider) => {
          registeredViews.set(viewId, provider);
          return { dispose() {} };
        },
        showInformationMessage: async () => undefined,
        showWarningMessage: async (msg, ...items) => {
          warnings.push({ msg, items });
          return undefined;
        },
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error message: ${msg}`);
        },
        showQuickPick: async (items) =>
          Array.isArray(items) ? items.find((i) => i.action === 'browser') : undefined,
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: (id, cb) => {
          registeredCommands.set(id, cb);
          return { dispose() {} };
        },
        executeCommand: async (id) => {
          executedCmds.push(id);
        },
      },
      env: {
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
      };

      await ext.activate(mockContext);
      assert.ok(registeredViews.has('agyConnect.usageView'));
      for (const cmd of [
        'agyConnect.openUsageMonitor',
        'agyConnect.refreshUsage',
        'agyConnect.requestTopUp',
      ]) {
        assert.ok(registeredCommands.has(cmd), `Expected command ${cmd}`);
      }

      const myCreds = {
        deviceId: 'dev-daemon-match-1',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
        refreshToken: 'rt_daemon_1',
        brokerUrl: 'https://broker.example.go.th/api/v1/broker',
        gatewayUrl: 'https://gw.example.go.th',
        userEmail: 'dev@agency.go.th',
        teamName: 'Platform Eng',
      };
      const started = await ext.ensureLoopbackProxyRunning(mockContext, myCreds, null, 0, {
        homeDir,
      });
      assert.equal(started.externalDaemon, true);

      // Refresh reads from standalone Go daemon via /_agy_connect/usage?refresh=1
      await registeredCommands.get('agyConnect.refreshUsage')();
      assert.equal(daemonUsageHits, 1);
      assert.ok(
        statusBar.text.startsWith('$(warning) AI $0.42/$25 (1.7%)'),
        `Expected daily-first warning status bar, got ${statusBar.text}`,
      );
      assert.equal(statusBar.backgroundColor.id, 'statusBarItem.warningBackground');
      assert.equal(warnings.length, 1, 'Expected 90% threshold alert toast on first crossing');
      assert.deepEqual(warnings[0].items, ['Open Usage Monitor', 'Request Top-Up']);

      // Second refresh at same 92% -> alert MUST be deduplicated!
      await registeredCommands.get('agyConnect.refreshUsage')();
      assert.equal(daemonUsageHits, 2);
      assert.equal(warnings.length, 1, '90% threshold alert must not fire twice in same cycle');

      // Open Usage Monitor focuses Activity Bar container
      await registeredCommands.get('agyConnect.openUsageMonitor')();
      assert.ok(executedCmds.includes('workbench.view.extension.agyConnect'));

      // Request Top-Up opens validated portal top-up URL (?mode=portal&action=topup)
      await registeredCommands.get('agyConnect.requestTopUp')();
      assert.deepEqual(openedUrls, ['https://portal.example.go.th/?mode=portal&action=topup']);

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      await new Promise((resolve) => daemonStub.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('builds ?mode=portal&action=topup deep links (with optional scope and legacy #topup normalization) and submits native DPoP in-IDE top-up requests', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const freshToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'topup-ok');
    const staleToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'topup-stale');

    let tokenRefreshCalls = 0;
    let topUpCalls = 0;
    let receivedTopUpPayload = null;
    let receivedRefreshClientVersion = null;
    let receivedTopUpClientVersion = null;
    let failFirstWith401 = true;

    const brokerStub = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const bodyText = Buffer.concat(chunks).toString('utf8');
        if (req.method === 'POST' && reqUrl.pathname === '/agy-broker/token') {
          tokenRefreshCalls += 1;
          receivedRefreshClientVersion = req.headers['x-agy-client-version'];
          dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'POST',
            expectedUrl: `http://127.0.0.1:${brokerPort}/agy-broker/token`,
            expectedThumbprint: kp.jwkThumbprint,
          });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-topup-1',
              accessToken: freshToken,
              refreshToken: 'rt_topup_rotated_2',
              expiresIn: 900,
              gatewayUrl: `http://127.0.0.1:${brokerPort}`,
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/agy-broker/me/topups') {
          topUpCalls += 1;
          receivedTopUpClientVersion = req.headers['x-agy-client-version'];
          const authHeader = String(req.headers.authorization || '');
          assert.ok(authHeader.startsWith('Bearer agy_bt_'), 'Expected Bearer agy_bt_ token');
          const presentedToken = authHeader.slice('Bearer '.length);
          const verified = dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'POST',
            expectedUrl: `http://127.0.0.1:${brokerPort}/agy-broker/me/topups`,
            expectedThumbprint: kp.jwkThumbprint,
            expectedAccessToken: presentedToken,
          });
          assert.equal(verified.payload.htm, 'POST');
          if (failFirstWith401 && presentedToken === staleToken) {
            failFirstWith401 = false;
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Token expired', code: 'TOKEN_EXPIRED' }));
            return;
          }
          receivedTopUpPayload = JSON.parse(bodyText);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              requestId: 'topup-req-9876',
              scopeType: receivedTopUpPayload.scopeType,
              requestedUsd: receivedTopUpPayload.requestedUsd,
              durationDays: receivedTopUpPayload.durationDays,
              justification: receivedTopUpPayload.justification,
              status: 'pending',
              createdAt: '2026-12-22T02:00:00.000Z',
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => brokerStub.listen(0, '127.0.0.1', resolve));
    const brokerPort = brokerStub.address().port;

    const infoMessages = [];
    const errorMessages = [];
    const openedUrls = [];
    const quickPickCalls = [];
    const inputBoxResponses = ['25', 'Sprint release integration testing burst'];
    let inputIdx = 0;

    const secretMap = new Map();
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return 0;
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async (msg) => {
          infoMessages.push(msg);
          return undefined;
        },
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          errorMessages.push(msg);
          return undefined;
        },
        showQuickPick: async (items) => {
          quickPickCalls.push(items);
          if (items.some((i) => i.action === 'in_ide')) {
            return items.find((i) => i.action === 'in_ide');
          }
          if (items.some((i) => i.scopeType)) {
            return items.find((i) => i.scopeType === 'user') || items[0];
          }
          if (items.some((i) => i.durationDays !== undefined)) {
            return items.find((i) => i.durationDays === 7) || items[0];
          }
          return items[0];
        },
        showInputBox: async (opts) => {
          const val = inputBoxResponses[inputIdx++];
          if (opts && typeof opts.validateInput === 'function') {
            assert.equal(opts.validateInput(val), null);
          }
          return val;
        },
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async () => {},
      },
      env: {
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      // 1. buildTopUpPortalUrl emits ?mode=portal&action=topup (with optional &scope=...) and normalizes legacy #topup
      assert.equal(
        ext.buildTopUpPortalUrl({
          cloudLinks: { portalUrl: 'https://portal.example.go.th' },
        }),
        'https://portal.example.go.th/?mode=portal&action=topup',
      );
      assert.equal(
        ext.buildTopUpPortalUrl({
          cloudLinks: { topUpUrl: 'https://portal.example.go.th/?mode=portal#topup' },
          scope: 'user_monthly',
        }),
        'https://portal.example.go.th/?mode=portal&action=topup&scope=user_monthly',
      );
      assert.equal(
        ext.buildTopUpPortalUrl({
          creds: { brokerUrl: 'https://gw.example.go.th/agy-broker' },
          scope: 'team',
        }),
        'https://gw.example.go.th/?mode=portal&action=topup&scope=team',
      );
      assert.equal(
        ext.buildTopUpPortalUrl({
          cloudLinks: { portalUrl: 'https://portal.example.go.th' },
          scope: 'team_monthly',
          teamId: 'team-proj-9',
        }),
        'https://portal.example.go.th/?mode=portal&action=topup&scope=team_monthly&scopeType=team&scopeId=team-proj-9&teamId=team-proj-9',
      );
      assert.throws(() =>
        ext.buildTopUpPortalUrl({
          cloudLinks: { portalUrl: 'http://insecure.example.com' },
        }),
      );

      // 2. submitBrokerTopUp helper sends DPoP-authenticated POST /agy-broker/me/topups with 401 retry
      let currentTok = staleToken;
      const directRes = await ext.submitBrokerTopUp({
        creds: {
          deviceId: 'dev-topup-1',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_topup_init',
          brokerUrl: `http://127.0.0.1:${brokerPort}/agy-broker`,
          gatewayUrl: `http://127.0.0.1:${brokerPort}`,
        },
        requestedUsd: 50,
        justification: 'Quarterly model evaluation benchmark',
        scopeType: 'team',
        durationDays: 14,
        getAccessToken: async () => currentTok,
        invalidateAccessToken: () => {
          currentTok = freshToken;
        },
      });
      assert.equal(directRes.requestId, 'topup-req-9876');
      assert.equal(topUpCalls, 2, 'Expected 1 retry after 401');
      assert.equal(receivedTopUpClientVersion, ext.EXTENSION_VERSION);
      assert.deepEqual(receivedTopUpPayload, {
        scopeType: 'team',
        requestedUsd: 50,
        durationDays: 14,
        targetPeriod: 'monthly',
        justification: 'Quarterly model evaluation benchmark',
      });

      // 3. Full interactive handleRequestTopUp in-IDE QuickPick + InputBox + direct token refresh + confirmation toast
      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
      };
      secretMap.set(
        ext.CREDENTIALS_SECRET_KEY,
        JSON.stringify({
          deviceId: 'dev-topup-1',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_topup_init',
          brokerUrl: `http://127.0.0.1:${brokerPort}/agy-broker`,
          gatewayUrl: `http://127.0.0.1:${brokerPort}`,
          userEmail: 'dev@agency.go.th',
        }),
      );

      const flowRes = await ext.handleRequestTopUp(mockContext, {
        forceNativePrompt: true,
        scope: 'user_monthly',
      });
      assert.equal(flowRes.ok, true);
      assert.equal(flowRes.mode, 'in_ide');
      assert.equal(flowRes.topup.requestId, 'topup-req-9876');
      assert.equal(quickPickCalls.length, 3);
      assert.equal(quickPickCalls[0].length, 2);
      assert.equal(quickPickCalls[1].length, 3);
      assert.ok(quickPickCalls[2].some((i) => i.durationDays === 7));
      assert.equal(tokenRefreshCalls, 1);
      assert.equal(receivedRefreshClientVersion, ext.EXTENSION_VERSION);
      assert.deepEqual(receivedTopUpPayload, {
        scopeType: 'user',
        requestedUsd: 25,
        durationDays: 7,
        targetPeriod: 'daily',
        justification: 'Sprint release integration testing burst',
      });
      assert.equal(errorMessages.length, 0);
      assert.equal(openedUrls.length, 0);
      assert.ok(
        infoMessages.some((m) => m.includes('topup-req-9876') && m.includes('$25.00')),
        `Expected confirmation toast with request ID, got: ${JSON.stringify(infoMessages)}`,
      );
      // Rotated refresh token persisted cleanly
      const updatedCreds = JSON.parse(secretMap.get(ext.CREDENTIALS_SECRET_KEY));
      assert.equal(updatedCreds.refreshToken, 'rt_topup_rotated_2');
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      await new Promise((resolve) => brokerStub.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
// 9. Multi-Profile SecretStorage Switching & Background Update Toast Tests
// ---------------------------------------------------------------------------
describe('extension.js multi-profile switching & non-intrusive update toast', () => {
  it('seamlessly migrates legacy agyConnect.credentials.v1 into default profile, validates profile names, and switches/deletes named profiles via agyConnect.switchProfile', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-profiles-'));
    const freePort = await allocateFreeLocalPort();
    const kp1 = dpopCrypto.generateDeviceKeypair();
    const kp2 = dpopCrypto.generateDeviceKeypair();

    const quickPickHistory = [];
    const infoToasts = [];
    const registeredCommands = new Map();
    const secretMap = new Map();
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(val) {
          this.value = val;
          this.isTrusted = false;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async (msg) => {
          infoToasts.push(msg);
          return undefined;
        },
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error message: ${msg}`);
        },
        showQuickPick: async (items) => {
          quickPickHistory.push(items);
          return items.find((i) => i.profileName === 'staging');
        },
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: (id, cb) => {
          registeredCommands.set(id, cb);
          return { dispose() {} };
        },
        executeCommand: async () => {},
      },
      env: { openExternal: async () => true },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
      };

      // Profile name validation matches [a-z0-9_-]{1,32}
      assert.equal(ext.validateProfileName('default'), 'default');
      assert.equal(ext.validateProfileName('staging-eu_1'), 'staging-eu_1');
      for (const bad of ['', 'Prod', 'bad.name', '../x', 'a'.repeat(33)]) {
        assert.throws(() => ext.validateProfileName(bad));
      }

      // Seed legacy single-profile credentials ONLY in agyConnect.credentials.v1
      secretMap.set(
        ext.CREDENTIALS_SECRET_KEY,
        JSON.stringify({
          deviceId: 'dev-legacy-default',
          privateJwk: kp1.privateJwk,
          publicJwk: kp1.publicJwk,
          refreshToken: 'rt_legacy_default_1',
          brokerUrl: 'https://prod.example.com/agy-broker',
          gatewayUrl: 'https://prod.example.com',
          userEmail: 'alice@prod.example.com',
          teamName: 'Prod Team',
        }),
      );

      // Loading profile store seamlessly migrates legacy key into "default"
      const migrated = await ext.loadProfileStore(mockContext);
      assert.equal(migrated.migratedFromLegacy, true);
      assert.equal(migrated.activeProfile, 'default');
      assert.equal(migrated.profiles.default.deviceId, 'dev-legacy-default');
      assert.ok(secretMap.has(ext.PROFILES_SECRET_KEY));

      // Store a second named profile ("staging") without switching active yet
      await ext.saveProfileCredentials(
        mockContext,
        'staging',
        {
          deviceId: 'dev-staging-2',
          privateJwk: kp2.privateJwk,
          publicJwk: kp2.publicJwk,
          refreshToken: 'rt_staging_2',
          brokerUrl: 'https://staging.example.com/agy-broker',
          gatewayUrl: 'https://staging.example.com',
          userEmail: 'alice@staging.example.com',
          teamName: 'Staging Team',
        },
        { setActive: false },
      );

      const listedBefore = await ext.listProfiles(mockContext);
      assert.equal(listedBefore.activeProfile, 'default');
      assert.deepEqual(
        listedBefore.profiles.map((p) => p.name),
        ['default', 'staging'],
      );
      assert.equal(listedBefore.profiles[0].active, true);
      assert.equal(listedBefore.profiles[1].active, false);

      // Activate registers agyConnect.switchProfile command
      await ext.activate(mockContext);
      assert.ok(registeredCommands.has('agyConnect.switchProfile'));

      // Interactive switchProfile command picks "staging", switches proxy, and updates tooltip
      const switchRes = await ext.handleSwitchProfile(mockContext, { homeDir });
      assert.equal(switchRes.activeProfile, 'staging');
      assert.equal(switchRes.creds.deviceId, 'dev-staging-2');
      assert.ok(quickPickHistory.length >= 1);
      assert.ok(
        infoToasts.some((m) => m.includes('staging') && m.includes('https://staging.example.com')),
      );
      // Legacy key mirrors newly active profile for backward compatibility
      const mirrored = JSON.parse(secretMap.get(ext.CREDENTIALS_SECRET_KEY));
      assert.equal(mirrored.deviceId, 'dev-staging-2');

      // Non-default profile name appears cleanly in tooltip without altering default status bar text
      const stgTooltip =
        typeof statusBar.tooltip === 'string' ? statusBar.tooltip : statusBar.tooltip.value;
      assert.ok(stgTooltip.includes('staging'));

      // Deleting active "staging" falls back cleanly to "default" while preserving default creds
      const delRes = await ext.deleteProfile(mockContext, 'staging', { homeDir });
      assert.equal(delRes.deleted, true);
      assert.equal(delRes.activeProfile, 'default');
      const listedAfter = await ext.listProfiles(mockContext);
      assert.equal(listedAfter.activeProfile, 'default');
      assert.deepEqual(
        listedAfter.profiles.map((p) => p.name),
        ['default'],
      );
      assert.equal(listedAfter.profiles[0].deviceId, 'dev-legacy-default');

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('compares SemVer accurately and shows calm once-per-session update toast or minSupportedVersion warning', async () => {
    const infoToasts = [];
    const warnToasts = [];
    const openedUrls = [];
    let manifestHits = 0;
    let manifestBody = {
      latestVersion: '2.1.0',
      minSupportedVersion: '1.0.0',
      controlPlaneUrl: 'https://portal.example.com',
      artifacts: [
        {
          id: 'extension-vsix',
          kind: 'vsix',
          downloadUrl: 'https://portal.example.com/api/v1/setup/extension.vsix',
        },
      ],
    };

    const manifestSrv = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/agy-broker/setup/manifest') {
        manifestHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(manifestBody));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => manifestSrv.listen(0, '127.0.0.1', resolve));
    const manifestPort = manifestSrv.address().port;

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
      window: {
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async (msg, ...items) => {
          infoToasts.push({ msg, items });
          return items[0]; // simulate clicking "View Update"
        },
        showWarningMessage: async (msg, ...items) => {
          warnToasts.push({ msg, items });
          return undefined;
        },
        showErrorMessage: async () => undefined,
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      env: {
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      // 1. SemVer comparison unit assertions
      assert.equal(ext.compareSemver('1.1.0', '1.1.0'), 0);
      assert.equal(ext.compareSemver('v1.1.0', '1.1.0+build.1'), 0);
      assert.equal(ext.compareSemver('1.1.0', '1.2.0'), -1);
      assert.equal(ext.compareSemver('1.10.0', '1.2.0'), 1);
      assert.equal(ext.compareSemver('1.2.0-rc.1', '1.2.0'), -1);
      assert.equal(ext.compareSemver('1.2.0-alpha.2', '1.2.0-alpha.10'), -1);
      assert.equal(ext.compareSemver('2.0.0', '1.99.99'), 1);

      const creds = {
        gatewayUrl: `http://127.0.0.1:${manifestPort}`,
      };
      const mockContext = {
        subscriptions: [],
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
      };

      // 2. First check: latestVersion (2.1.0) > EXTENSION_VERSION -> calm info toast
      const firstCheck = await ext.checkForUpdatesOnce(mockContext, { creds });
      assert.equal(firstCheck.skipped, false);
      assert.equal(firstCheck.status, 'available');
      assert.equal(firstCheck.updateAvailable, true);
      assert.equal(firstCheck.belowMinimum, false);
      assert.equal(manifestHits, 1);
      assert.equal(infoToasts.length, 1);
      assert.ok(infoToasts[0].msg.includes('2.1.0'));
      assert.deepEqual(openedUrls, ['https://portal.example.com/api/v1/setup/extension.vsix']);

      // 3. Second check in same session -> skipped with ZERO extra HTTP hits or toasts!
      const secondCheck = await ext.checkForUpdatesOnce(mockContext, { creds });
      assert.equal(secondCheck.skipped, true);
      assert.equal(secondCheck.reason, 'already_checked');
      assert.equal(manifestHits, 1);
      assert.equal(infoToasts.length, 1);

      // 4. Below minSupportedVersion -> warning toast!
      manifestBody = {
        latestVersion: '2.2.0',
        minSupportedVersion: '2.1.0',
        controlPlaneUrl: 'https://portal.example.com',
      };
      const reqCheck = await ext.checkForUpdatesOnce(mockContext, { creds, force: true });
      assert.equal(reqCheck.status, 'required');
      assert.equal(reqCheck.belowMinimum, true);
      assert.equal(warnToasts.length, 1);
      assert.ok(warnToasts[0].msg.includes('2.1.0') && warnToasts[0].msg.includes('2.2.0'));

      // 5. Up to date -> zero extra toasts!
      manifestBody = {
        latestVersion: ext.EXTENSION_VERSION,
        minSupportedVersion: '1.0.0',
      };
      const upToDate = await ext.checkForUpdatesOnce(mockContext, { creds, force: true });
      assert.equal(upToDate.status, 'up_to_date');
      assert.equal(infoToasts.length, 1);
      assert.equal(warnToasts.length, 1);

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      await new Promise((resolve) => manifestSrv.close(resolve));
    }
  });
});

// ---------------------------------------------------------------------------
// 11. PR37 Audit Remediation Regression Tests (P0-1, P1-1..P1-7)
// ---------------------------------------------------------------------------
describe('PR37 audit remediation (daemon adoption, /_agy_connect/topup, HTTP 426, 401 GET retry, unified usage, proxy/CA, 429/403 toasts)', () => {
  it('exposes agyConnect.switchProfile in package.json, reads EXTENSION_VERSION dynamically, and neutralizes *.go.th placeholders', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
    );
    assert.ok(
      pkg.contributes.commands.some((c) => c.command === 'agyConnect.switchProfile'),
      'package.json must contribute agyConnect.switchProfile',
    );
    assert.equal(
      JSON.stringify(pkg.contributes.configuration).includes('go.th'),
      false,
      'package.json configuration descriptions must not hardcode *.go.th',
    );
    assert.equal(loopbackProxy.DEFAULT_CLIENT_VERSION, pkg.version);

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') {
        return {
          StatusBarAlignment: { Right: 2 },
          workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
          window: {},
          commands: {},
          env: {},
          Uri: { parse: (s) => s },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      assert.equal(ext.EXTENSION_VERSION, pkg.version);
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
    }
  });

  it('classifies LOCAL_AUTH_DISABLED, TEAM_INACTIVE, DEVICE_NOT_FOUND, and HTTP 426 CLIENT_VERSION_UNSUPPORTED as permanent errors & retries idempotent GET on 401', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = 'sec-p1-parity-426';
    const staleToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'stale-get');
    const freshToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'fresh-get');

    // 1. Unit check mapPermanentBrokerError for all new codes
    for (const [code, expectedStatus] of [
      ['LOCAL_AUTH_DISABLED', 403],
      ['TEAM_INACTIVE', 403],
      ['DEVICE_NOT_FOUND', 401],
      ['CLIENT_VERSION_UNSUPPORTED', 426],
    ]) {
      const err = loopbackProxy.mapPermanentBrokerError(
        code,
        'server rejected',
        'https://portal.example.com',
        60,
        { minClientVersion: '2.0.0', statusCode: expectedStatus },
      );
      assert.ok(err instanceof loopbackProxy.BrokerAuthError, `Expected BrokerAuthError for ${code}`);
      assert.equal(err.httpStatus, expectedStatus);
      assert.equal(err.permanent, true);
      if (expectedStatus === 426) {
        assert.equal(err.upgradeRequired, true);
        assert.equal(err.minClientVersion, '2.0.0');
      }
    }

    // 2. End-to-end: GET /v1/models retries ONCE after upstream 401 + refresh, and records X-AGY-Min-Client-Version
    let modelCalls = 0;
    let refreshCalls = 0;
    let return426OnRefresh = false;
    let received429Alert = null;
    let receivedUpgradeNotice = null;

    const stubSrv = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      if (req.method === 'POST' && reqUrl.pathname === '/agy-broker/token') {
        refreshCalls += 1;
        if (return426OnRefresh) {
          res.writeHead(426, {
            'Content-Type': 'application/json',
            'X-AGY-Min-Client-Version': '9.0.0',
          });
          res.end(JSON.stringify({ code: 'CLIENT_VERSION_UNSUPPORTED', error: 'Upgrade client' }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-AGY-Min-Client-Version': '2.5.0',
        });
        res.end(
          JSON.stringify({
            deviceId: 'dev-retry-1',
            accessToken: freshToken,
            refreshToken: 'rt-retry-2',
            expiresIn: 900,
            gatewayUrl: `http://127.0.0.1:${stubPort}`,
          }),
        );
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
        modelCalls += 1;
        if (req.headers.authorization === `Bearer ${staleToken}`) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Token expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gemini-4-hydrogen' }] }));
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/v1beta/models/gemini-4-neon:generateContent') {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'X-AGY-Budget-Action': 'blocked',
          'X-AGY-Triggered-Scope': 'user_monthly',
          'X-AGY-Requested-Model': 'gemini-4-neon',
        });
        res.end(JSON.stringify({ error: 'Monthly cap reached' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => stubSrv.listen(0, '127.0.0.1', resolve));
    const stubPort = stubSrv.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-retry-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/agy-broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt-retry-1',
      accessToken: staleToken,
      accessTokenExpiresAt: Date.now() + 900_000,
      onUpgradeRequired: (info) => {
        receivedUpgradeNotice = info;
      },
      onUpstreamAlert: (alert) => {
        received429Alert = alert;
      },
    });
    const started = await proxy.start();

    try {
      // GET /v1/models transparently recovers from upstream 401 in a single caller call!
      const modelsResp = await rawHttpRequest({
        port: started.port,
        path: '/v1/models',
        method: 'GET',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(modelsResp.statusCode, 200);
      assert.equal(modelCalls, 2, 'Expected idempotent GET to retry once after 401 refresh');
      assert.equal(refreshCalls, 1);
      assert.ok(receivedUpgradeNotice && receivedUpgradeNotice.minClientVersion === '2.5.0');

      const healthResp = await rawHttpRequest({
        port: started.port,
        path: '/_agy_connect/health',
        method: 'GET',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(healthResp.json.upgradeRequired, true);
      assert.equal(healthResp.json.minClientVersion, '2.5.0');

      // POST hitting 429 fires onUpstreamAlert with triggeredScope + model
      const blockedResp = await rawHttpRequest({
        port: started.port,
        path: '/v1beta/models/gemini-4-neon:generateContent',
        method: 'POST',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { contents: [] },
      });
      assert.equal(blockedResp.statusCode, 429);
      assert.ok(received429Alert);
      assert.equal(received429Alert.statusCode, 429);
      assert.equal(received429Alert.triggeredScope, 'user_monthly');

      // HTTP 426 on /token refresh returns 426 with upgradeRequired=true
      return426OnRefresh = true;
      proxy.invalidateAccessToken(freshToken);
      const err426Resp = await rawHttpRequest({
        port: started.port,
        path: '/v1/models',
        method: 'GET',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(err426Resp.statusCode, 426);
      assert.equal(err426Resp.json.upgradeRequired, true);
      assert.equal(err426Resp.json.minClientVersion, '9.0.0');
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubSrv.close(resolve));
    }
  });

  it('merges Go-formatted estimatedCostUsd/httpStatus usage records cleanly without displaying $0.00', () => {
    const merged = usageWebview.mergeRecentCalls(
      {
        localSession: {
          recentCalls: [
            {
              requestId: 'go-call-1',
              timestamp: '2026-12-24T01:00:00Z',
              requestedModel: 'claude-opus-4-6',
              servedModel: 'claude-opus-4-6',
              budgetAction: 'allowed',
              httpStatus: 200,
              inputTokens: 1000,
              outputTokens: 500,
              estimatedCostUsd: 0.0525,
              latencyMs: 820,
              tokensPerSec: 45,
            },
          ],
        },
      },
      10,
    );
    assert.equal(merged.length, 1);
    assert.equal(merged[0].costUsd, 0.0525);
    assert.equal(merged[0].statusCode, 200);
  });

  it('supports HTTP_PROXY/NO_PROXY and corporate CA path resolution in netTransport.js', async () => {
    const netTransport = require('../src/netTransport.js');

    // NO_PROXY bypass rules
    assert.equal(netTransport.isHostBypassedByNoProxy('api.corp.internal', 443, '.corp.internal'), true);
    assert.equal(netTransport.isHostBypassedByNoProxy('gateway.example.com', 443, '.corp.internal'), false);
    assert.equal(netTransport.isHostBypassedByNoProxy('127.0.0.1', 8787, '127.0.0.1,localhost'), true);

    const resolved = netTransport.resolveProxyForUrl('https://gateway.example.com/v1/models', {
      HTTPS_PROXY: 'http://alice:s3cr3t@proxy.corp.example:8080',
      NO_PROXY: 'localhost,127.0.0.1',
    });
    assert.ok(resolved);
    assert.equal(resolved.url.hostname, 'proxy.corp.example');
    assert.equal(resolved.url.port, '8080');
    assert.equal(
      resolved.authHeader,
      `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`,
    );

    // Real HTTP proxy forwarding test (no external deps)
    let proxiedUrl = null;
    let proxiedAuth = null;
    const proxyStub = http.createServer((req, res) => {
      proxiedUrl = req.url;
      proxiedAuth = req.headers['proxy-authorization'] || null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ proxied: true }));
    });
    await new Promise((resolve) => proxyStub.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxyStub.address().port;

    try {
      const resp = await loopbackProxy.postJsonBuiltin(
        'http://target.example.invalid/agy-broker/token',
        { hello: 'world' },
        {},
        5000,
        {
          env: {
            HTTP_PROXY: `http://bot:pw@127.0.0.1:${proxyPort}`,
            NO_PROXY: '',
          },
        },
      );
      assert.equal(resp.statusCode, 200);
      assert.equal(resp.json.proxied, true);
      assert.equal(proxiedUrl, 'http://target.example.invalid/agy-broker/token');
      assert.equal(proxiedAuth, `Basic ${Buffer.from('bot:pw').toString('base64')}`);
    } finally {
      await new Promise((resolve) => proxyStub.close(resolve));
    }

    // Corporate CA resolution from admin_settings.json
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ca-test-'));
    try {
      const caPath = path.join(tmpDir, 'corp-ca.pem');
      fs.writeFileSync(caPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
      const adminPath = path.join(tmpDir, 'admin_settings.json');
      fs.writeFileSync(adminPath, JSON.stringify({ caCertPath: caPath }));
      netTransport.resetCorporateCaCacheForTests();
      const loaded = netTransport.loadCorporateCaBundle({ env: {}, adminSettingsPaths: [adminPath] });
      assert.ok(Array.isArray(loaded) && loaded.length > 0);
      assert.ok(loaded[loaded.length - 1].includes('BEGIN CERTIFICATE'));
    } finally {
      netTransport.resetCorporateCaCacheForTests();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adopts a running CLI/MDM Go daemon on activate() with empty SecretStorage, prefers config.json secret, routes topup via /_agy_connect/topup, and fires 429/403 warning toasts', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-adopt-cli-'));
    const cliSecret = 'cli-mdm-fresh-local-secret-999';
    let receivedTopUpSecret = null;
    let receivedTopUpBody = null;

    const goDaemonStub = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      if (reqUrl.pathname === '/_agy_connect/health') {
        const nonce = req.headers['x-agy-health-nonce'];
        const hdrs = { 'Content-Type': 'application/json' };
        if (typeof nonce === 'string' && nonce) {
          hdrs['X-AGY-Health-Proof'] = loopbackProxy.computeHealthProof(cliSecret, nonce);
        }
        res.writeHead(200, hdrs);
        if (req.headers['x-agy-local-secret'] !== cliSecret) {
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.end(
          JSON.stringify({
            status: 'ok',
            deviceId: 'dev-cli-mdm-42',
            userEmail: 'cli-dev@example.com',
            gatewayUrl: 'https://gw.example.com',
            tokenExpiresInSec: 720,
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/_agy_connect/usage') {
        if (req.headers['x-agy-local-secret'] !== cliSecret) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Wrong secret' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            source: 'local_only',
            cloud: null,
            localSession: {
              startedAt: '2026-12-24T00:00:00Z',
              requestCount: 1,
              totalTokens: 1000,
              inputTokens: 600,
              cachedInputTokens: 0,
              outputTokens: 400,
              thinkingTokens: 0,
              estimatedSpendUsd: 0.01,
              liveTokensPerSec: 40,
              lastModel: 'gemini-4-hydrogen',
              lastBudgetAction: 'allowed',
              recentCalls: [],
            },
            lastCloudSyncAt: null,
            lastCloudError: null,
            stale: false,
          }),
        );
        return;
      }
      if (req.method === 'POST' && reqUrl.pathname === '/_agy_connect/topup') {
        receivedTopUpSecret = req.headers['x-agy-local-secret'];
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          receivedTopUpBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              requestId: 'topup-daemon-adopted-55',
              scopeType: receivedTopUpBody.scopeType,
              requestedUsd: receivedTopUpBody.requestedUsd,
              durationDays: receivedTopUpBody.durationDays,
              justification: receivedTopUpBody.justification,
              status: 'pending',
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => goDaemonStub.listen(0, '127.0.0.1', resolve));
    const daemonPort = goDaemonStub.address().port;

    configBackup.applyGatewayConfig({
      homeDir,
      port: daemonPort,
      localSecret: cliSecret,
    });

    const secretMap = new Map();
    // Seed a STALE secret in SecretStorage to prove config.json secret wins!
    secretMap.set('agyConnect.localSecret.v1', 'stale-vsix-secret-must-not-win');
    const warnToasts = [];
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(val) {
          this.value = val;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => (key === 'localPort' ? daemonPort : def),
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async (msg, ...items) => {
          warnToasts.push({ msg, items });
          return undefined;
        },
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error: ${msg}`);
        },
        showQuickPick: async (items) => {
          if (items.some((i) => i.action === 'in_ide')) {
            return items.find((i) => i.action === 'in_ide');
          }
          if (items.some((i) => i.scopeType === 'bu')) {
            return items.find((i) => i.scopeType === 'bu');
          }
          if (items.some((i) => i.durationDays === 14)) {
            return items.find((i) => i.durationDays === 14);
          }
          return items[0];
        },
        showInputBox: async (opts) => {
          if (opts.title.includes('Amount')) return '75';
          return 'Urgent production benchmark run';
        },
      },
      commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
      env: { openExternal: async () => true },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
      };

      // Activate with EMPTY credentials in SecretStorage -> seamlessly adopts CLI Go daemon!
      await ext.activate(mockContext, { homeDir });
      assert.equal(statusBar.text, '$(shield) AI Gateway: Connected');

      // Refresh usage uses config.json secret (NOT stale SecretStorage secret)
      const usageSnap = await ext.handleRefreshUsage(mockContext, { force: true });
      assert.ok(usageSnap && usageSnap.ok === true);

      // In-IDE top-up routes cleanly through Go daemon /_agy_connect/topup with chosen scope=bu & days=14
      const topUpRes = await ext.handleRequestTopUp(mockContext, { homeDir });
      assert.equal(topUpRes.ok, true);
      assert.equal(topUpRes.topup.requestId, 'topup-daemon-adopted-55');
      assert.equal(receivedTopUpSecret, cliSecret);
      assert.deepEqual(receivedTopUpBody, {
        scopeType: 'bu',
        requestedUsd: 75,
        durationDays: 14,
        targetPeriod: 'monthly',
        justification: 'Urgent production benchmark run',
      });

      // Reactive 429 & 403 IDE warning toasts with clickable buttons + 60s dedup
      const a429 = ext.handleUpstreamAlert(
        mockContext,
        { statusCode: 429, triggeredScope: 'user_monthly', requestedModel: 'gemini-4-neon' },
        100_000,
      );
      assert.ok(a429);
      assert.deepEqual(a429.buttons, ['Request Top-Up', 'View Models']);
      const a429Dup = ext.handleUpstreamAlert(
        mockContext,
        { statusCode: 429, triggeredScope: 'user_monthly', requestedModel: 'gemini-4-neon' },
        105_000,
      );
      assert.equal(a429Dup, null, 'Duplicate 429 alert within 60s must be suppressed');

      const a403 = ext.handleUpstreamAlert(
        mockContext,
        { statusCode: 403, requestedModel: 'claude-opus-4-6' },
        105_000,
      );
      assert.ok(a403);
      assert.deepEqual(a403.buttons, ['View Models', 'Request Top-Up']);
      assert.equal(
        ext.handleUpstreamAlert(
          mockContext,
          { statusCode: 403, clientSurface: 'copilot-vscode', requestedModel: 'claude-opus-4-6' },
          106_000,
        ),
        null,
        'Copilot 403 alerts are suppressed because the chat shows the reason',
      );
      const copilot429 = ext.handleUpstreamAlert(
        mockContext,
        { statusCode: 429, clientSurface: 'copilot-vscode', triggeredScope: 'user_daily', requestedModel: 'gemini-4-neon' },
        107_000,
      );
      assert.ok(copilot429 && copilot429.message === 'Your daily budget is used up.');
      assert.equal(copilot429.message.includes('Antigravity'), false);
      assert.equal(warnToasts.length, 3);

      // Upgrade Required status bar presentation check
      const upgradePres = ext.formatStatusBarPresentation({
        state: 'upgrade_required',
        authError: {
          code: 'CLIENT_VERSION_UNSUPPORTED',
          upgradeRequired: true,
          minClientVersion: '2.0.0',
          fix: 'Please update to v2.0.0',
        },
      });
      assert.equal(upgradePres.text, '$(arrow-circle-up) AI Gateway: Upgrade Required');
      assert.equal(upgradePres.backgroundColorId, 'statusBarItem.errorBackground');

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      await new Promise((resolve) => goDaemonStub.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 12. PR40 Track 1: OTLP Closure, Workspace Attribution & Telemetry Status UI
// ---------------------------------------------------------------------------
describe('PR40 Track 1: workspaceAttribution (pure fs git walk, sanitization, caching & resolver)', () => {
  it('sanitizes HTTPS, credentials, SSH/SCP, git:// remote URLs and rejects traversal or invalid characters', () => {
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('https://github.com/acme/checkout-service.git'),
      'acme/checkout-service',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('https://user:secret_pass@github.com/acme/checkout-service.git'),
      'acme/checkout-service',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('https://oauth2:tok_123@gitlab.example.com/group/sub/service.git/'),
      'group/sub/service',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('ssh://git@github.com:22/acme/platform.git'),
      'acme/platform',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('git://git.example.com/acme/cli-tool.git'),
      'acme/cli-tool',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('git@github.com:acme/checkout-service.git'),
      'acme/checkout-service',
    );
    assert.equal(
      workspaceAttribution.sanitizeRepoSlug('/acme/direct-slug/'),
      'acme/direct-slug',
    );

    // Reject traversal, embedded local file paths, control chars, and SQL/shell injection payloads
    for (const bad of [
      '../../etc/passwd',
      'acme/../secret',
      'https://github.com/acme/../../etc/passwd',
      'git@github.com:../../etc/passwd',
      'acme\\secret',
      'file:///Users/alice/private/repo.git',
      'acme/repo; DROP TABLE events;--',
      'acme/repo\r\nX-Injected: true',
      '',
      '   ',
      null,
      123,
    ]) {
      assert.equal(
        workspaceAttribution.sanitizeRepoSlug(bad),
        null,
        `Expected sanitizeRepoSlug(${JSON.stringify(bad)}) to return null`,
      );
    }

    // Enforce 128-char bound
    const longSlug = `acme/${'a'.repeat(200)}`;
    const bounded = workspaceAttribution.sanitizeRepoSlug(longSlug);
    assert.ok(bounded && bounded.length === 128);
    assert.ok(bounded.startsWith('acme/aaaa'));
  });

  it('parses [remote "origin"] from .git/config text without spawning git', () => {
    const sampleConfig = [
      '[core]',
      '\trepositoryformatversion = 0',
      '\tfilemode = true',
      '[remote "upstream"]',
      '\turl = https://github.com/other/upstream-repo.git',
      '[remote "origin"]',
      '\t# Primary remote',
      '\turl = https://alice:s3cr3t@github.com/acme/payments-api.git',
      '\tpushurl = git@github.com:acme/ignored-push.git',
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      '[branch "main"]',
      '\tremote = origin',
    ].join('\n');

    assert.equal(
      workspaceAttribution.parseGitConfigRemoteSlug(sampleConfig),
      'acme/payments-api',
    );

    assert.equal(
      workspaceAttribution.parseGitConfigRemoteSlug('[remote "upstream"]\n\turl = git@github.com:a/b.git\n'),
      null,
    );
  });

  it('walks upward via pure fs (.git/config + worktree gitdir + .agy-project), caches 30s, detects surface/language, and honors sendWorkspaceAttribution', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-attr-repo-'));
    try {
      const nestedDir = path.join(repoRoot, 'packages', 'billing', 'src');
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
      const gitConfigPath = path.join(repoRoot, '.git', 'config');
      fs.writeFileSync(
        gitConfigPath,
        '[remote "origin"]\n\turl = git@github.com:acme/billing-core.git\n',
      );
      fs.writeFileSync(
        path.join(repoRoot, '.agy-project'),
        '# Cost center tag\npayments:core-2026\n',
      );

      let fakeNow = Date.parse('2026-12-25T00:00:00Z');
      let sendAttribution = true;
      let configuredProjectTag = '';
      let activeLang = 'TypeScriptReact';
      let appName = 'Antigravity IDE';

      const resolver = workspaceAttribution.createWorkspaceAttributionResolver({
        getWorkspaceFolder: () => nestedDir,
        getActiveLanguageId: () => activeLang,
        getConfig: () => ({
          sendWorkspaceAttribution: sendAttribution,
          projectTag: configuredProjectTag,
        }),
        getAppName: () => appName,
        cacheTtlMs: 30_000,
        nowFn: () => fakeNow,
      });

      assert.match(resolver.sessionId, /^agy-vsix-[0-9a-f-]{36}$/i);

      const h1 = resolver.getHeaders();
      assert.equal(h1['X-AGY-Repo'], 'acme/billing-core');
      assert.equal(h1['X-AGY-Project'], 'payments:core-2026');
      assert.equal(h1['X-AGY-Workflow'], 'interactive_ide');
      assert.equal(h1['X-AGY-Client-Surface'], 'antigravity-ide');
      assert.equal(h1['X-AGY-Programming-Language'], 'typescriptreact');
      assert.equal(h1['X-AGY-Conversation-Id'], resolver.sessionId);

      // Update .git/config on disk -> 30s cache keeps returning old slug until TTL expires
      fs.writeFileSync(
        gitConfigPath,
        '[remote "origin"]\n\turl = https://github.com/acme/billing-v2.git\n',
      );
      fakeNow += 15_000;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'acme/billing-core');

      // Advance past 30s TTL -> picks up updated .git/config
      fakeNow += 16_000;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'acme/billing-v2');

      // Config projectTag overrides .agy-project, surface falls back to vscode, language sanitizes
      configuredProjectTag = 'finops:tier-1';
      appName = 'Visual Studio Code';
      activeLang = 'c++';
      const h2 = resolver.getHeaders();
      assert.equal(h2['X-AGY-Project'], 'finops:tier-1');
      assert.equal(h2['X-AGY-Client-Surface'], 'vscode');
      assert.equal(h2['X-AGY-Programming-Language'], 'c++');
      assert.equal(h2['X-AGY-Conversation-Id'], resolver.sessionId);

      // Disallowed language ID is safely omitted
      activeLang = 'bad lang; rm -rf';
      assert.equal('X-AGY-Programming-Language' in resolver.getHeaders(), false);

      // Disabling sendWorkspaceAttribution suppresses all attribution headers
      sendAttribution = false;
      assert.deepEqual(resolver.getHeaders(), {});
      assert.equal(resolver.getAttribution().enabled, false);

      // Worktree `.git` file with `gitdir:` + `commondir` support
      const wtRoot = path.join(repoRoot, 'wt-branch');
      const wtMetaDir = path.join(repoRoot, '.git', 'worktrees', 'wt-branch');
      fs.mkdirSync(wtRoot, { recursive: true });
      fs.mkdirSync(wtMetaDir, { recursive: true });
      fs.writeFileSync(path.join(wtMetaDir, 'commondir'), '../..\n');
      fs.writeFileSync(path.join(wtRoot, '.git'), `gitdir: ${wtMetaDir}\n`);
      const wtResult = workspaceAttribution.findGitRepoSlugUpward(wtRoot);
      assert.equal(wtResult.repoSlug, 'acme/billing-v2');
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('PR40 Track 1: OTLP gateway.env, environmentVariableCollection, revert & uninstallHook', () => {
  it('contributes PR40 configuration properties in package.json with expected defaults', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
    );
    const props = pkg.contributes.configuration.properties;
    assert.equal(props['agyConnect.enableOtlpTelemetry'].type, 'boolean');
    assert.equal(props['agyConnect.enableOtlpTelemetry'].default, true);
    assert.equal(props['agyConnect.exportStandardOtelEnv'].type, 'boolean');
    assert.equal(props['agyConnect.exportStandardOtelEnv'].default, false);
    assert.equal(props['agyConnect.sendWorkspaceAttribution'].type, 'boolean');
    assert.equal(props['agyConnect.sendWorkspaceAttribution'].default, true);
    assert.equal(props['agyConnect.projectTag'].type, 'string');
    assert.equal(props['agyConnect.projectTag'].default, '');
  });

  it('writes atomic 0600 gateway.env (ANTIGRAVITY_OTEL_* by default, OTEL_* only when opted in) and cleans up on revert & uninstallHook', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-pr40-env-'));
    try {
      const paths = configBackup.getBackupPaths(homeDir);

      // 1. Default enableOtlpTelemetry=true, exportStandardOtelEnv=false
      const res1 = configBackup.applyGatewayConfig({
        homeDir,
        port: 18787,
        localSecret: 'sec-otlp-default',
      });
      assert.equal(res1.wroteGatewayEnv, true);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), true);
      if (process.platform !== 'win32') {
        assert.equal(fs.statSync(paths.gatewayEnvPath).mode & 0o777, 0o600);
      }
      const envDefault = fs.readFileSync(paths.gatewayEnvPath, 'utf8');
      assert.ok(
        envDefault.includes("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:18787/agy-otel'"),
      );
      assert.ok(
        envDefault.includes("export ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'"),
      );
      const expectedOtlpDefault = configBackup.deriveOtlpKey('sec-otlp-default');
      assert.ok(
        envDefault.includes(`export ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=${expectedOtlpDefault}'`),
      );
      assert.equal(envDefault.includes('X-AGY-Local-Secret=sec-otlp-default'), false);
      assert.equal(/^export OTEL_EXPORTER_OTLP_/m.test(envDefault), false);

      // 2. Opt-in exportStandardOtelEnv=true
      configBackup.applyGatewayConfig({
        homeDir,
        port: 18787,
        localSecret: 'sec-otlp-std',
        enableOtlpTelemetry: true,
        exportStandardOtelEnv: true,
      });
      const envStd = fs.readFileSync(paths.gatewayEnvPath, 'utf8');
      assert.ok(
        envStd.includes("export OTEL_EXPORTER_OTLP_ENDPOINT='http://127.0.0.1:18787/agy-otel'"),
      );
      assert.ok(envStd.includes("export OTEL_EXPORTER_OTLP_PROTOCOL='http/protobuf'"));
      const expectedOtlpStd = configBackup.deriveOtlpKey('sec-otlp-std');
      assert.ok(
        envStd.includes(`export OTEL_EXPORTER_OTLP_HEADERS='X-AGY-Local-Secret=${expectedOtlpStd}'`),
      );

      // 3. uninstallHook removes gateway.env cleanly
      const uninstallRes = uninstallHook.runUninstallHook({
        homeDir,
        logger: { info() {}, warn() {} },
      });
      assert.equal(uninstallRes.reverted, true);
      assert.equal(uninstallRes.removedGatewayEnv, true);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), false);
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('syncs context.environmentVariableCollection and gateway.env on proxy start, config change, and clears both on revert', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-pr40-envcol-'));
    const freePort = await allocateFreeLocalPort();
    const kp = dpopCrypto.generateDeviceKeypair();
    const envCollectionMap = new Map();
    const configListeners = [];
    const configState = {
      localPort: freePort,
      enableOtlpTelemetry: true,
      exportStandardOtelEnv: false,
      sendWorkspaceAttribution: true,
      projectTag: 'core:platform',
    };

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => (Object.prototype.hasOwnProperty.call(configState, key) ? configState[key] : def),
        }),
        onDidChangeConfiguration: (cb) => {
          configListeners.push(cb);
          return { dispose() {} };
        },
      },
      window: {
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => 'Disconnect & Restore',
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error: ${msg}`);
        },
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      env: { appName: 'Antigravity IDE', openExternal: async () => true },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const secretMap = new Map();
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => secretMap.set(k, v),
        delete: async (k) => secretMap.delete(k),
      },
      environmentVariableCollection: {
        replace(k, v) {
          envCollectionMap.set(k, v);
        },
        delete(k) {
          envCollectionMap.delete(k);
        },
      },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      await ext.activate(mockContext, { homeDir });
      const started = await ext.ensureLoopbackProxyRunning(
        mockContext,
        {
          deviceId: 'dev-otlp-env-1',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_otlp_env_1',
          brokerUrl: 'http://127.0.0.1:9999/agy-broker',
          gatewayUrl: 'http://127.0.0.1:9999',
          userEmail: 'dev@example.com',
          teamName: 'Platform',
        },
        null,
        0,
        { homeDir },
      );

      assert.equal(secretMap.get(ext.LOCAL_SECRET_KEY), undefined);
      const localSecret = ext.getActiveLocalSecret();
      assert.ok(localSecret && /^[a-f0-9]{64}$/.test(localSecret));
      const expectedEndpoint = `http://127.0.0.1:${started.port}/agy-otel`;
      const expectedHeaders = `X-AGY-Local-Secret=${configBackup.deriveOtlpKey(localSecret)}`;

      // 1. Default OTLP active: ANTIGRAVITY_OTEL_* set in environmentVariableCollection, OTEL_* absent
      assert.equal(envCollectionMap.get('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT'), expectedEndpoint);
      assert.equal(envCollectionMap.get('ANTIGRAVITY_OTEL_EXPORTER_OTLP_PROTOCOL'), 'http/protobuf');
      assert.equal(envCollectionMap.get('ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS'), expectedHeaders);
      assert.equal(envCollectionMap.has('OTEL_EXPORTER_OTLP_ENDPOINT'), false);

      const paths = configBackup.getBackupPaths(homeDir);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), true);
      const env1 = fs.readFileSync(paths.gatewayEnvPath, 'utf8');
      assert.ok(env1.includes(`ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT='${expectedEndpoint}'`));
      assert.equal(/^export OTEL_EXPORTER_OTLP_/m.test(env1), false);

      // 2. Toggle exportStandardOtelEnv -> true via configuration change listener
      configState.exportStandardOtelEnv = true;
      for (const listener of configListeners) {
        listener({ affectsConfiguration: () => true });
      }
      assert.equal(envCollectionMap.get('OTEL_EXPORTER_OTLP_ENDPOINT'), expectedEndpoint);
      assert.equal(envCollectionMap.get('OTEL_EXPORTER_OTLP_PROTOCOL'), 'http/protobuf');
      assert.equal(envCollectionMap.get('OTEL_EXPORTER_OTLP_HEADERS'), expectedHeaders);
      const env2 = fs.readFileSync(paths.gatewayEnvPath, 'utf8');
      assert.ok(env2.includes(`export OTEL_EXPORTER_OTLP_ENDPOINT='${expectedEndpoint}'`));

      // 3. Toggle enableOtlpTelemetry -> false clears env collection and removes gateway.env
      configState.enableOtlpTelemetry = false;
      for (const listener of configListeners) {
        listener({ affectsConfiguration: () => true });
      }
      assert.equal(envCollectionMap.size, 0);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), false);

      // 4. Re-enable OTLP, then revert clears environmentVariableCollection and deletes gateway.env
      configState.enableOtlpTelemetry = true;
      for (const listener of configListeners) {
        listener({ affectsConfiguration: () => true });
      }
      assert.equal(envCollectionMap.get('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT'), expectedEndpoint);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), true);

      await ext.handleRevert(mockContext, { homeDir, skipConfirm: true });
      assert.equal(envCollectionMap.size, 0);
      assert.equal(fs.existsSync(paths.gatewayEnvPath), false);
    } finally {
      const extCached = require.cache[require.resolve('../src/extension.js')];
      if (extCached && extCached.exports && typeof extCached.exports.deactivate === 'function') {
        await extCached.exports.deactivate().catch(() => {});
      }
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

describe('PR40 Track 1: loopbackProxy OTLP rewrite/DPoP/UA, attribution headers, usageTracker counters & usageWebview status row', () => {
  it('rewrites bare /v1/{logs,traces,metrics} to /agy-otel/v1/* with rewritten DPoP htu, enforces OTLP User-Agent, injects non-overwriting attribution headers, and excludes OTLP from LLM counts', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);
    let fakeNowMs = Date.parse('2026-12-25T01:00:00Z');
    const accessToken = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'pr40');

    // Pure unit assertions on usageTracker.isInferenceRequest()
    assert.equal(usageTracker.isInferenceRequest('POST', 'v1/logs', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', '/v1/logs', { 'x-agy-budget-action': 'allowed' }), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'v1/traces', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'v1/metrics', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'agy-otel/v1/logs', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'agy-otel/v1/traces', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'agy-otel/v1/metrics', {}), false);
    assert.equal(usageTracker.isInferenceRequest('POST', 'v1beta/models/gemini-4-hydrogen:generateContent', {}), true);

    const upstreamCaptured = [];
    const stubGateway = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const expectedUrl = `http://127.0.0.1:${stubPort}${reqUrl.pathname}`;
        const verified = dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
          expectedMethod: req.method,
          expectedUrl,
          expectedThumbprint: kp.jwkThumbprint,
          expectedAccessToken: accessToken,
          nowSec: Math.floor(fakeNowMs / 1000),
        });

        upstreamCaptured.push({
          method: req.method,
          pathname: reqUrl.pathname,
          dpopHtu: verified.payload.htu,
          headers: { ...req.headers },
        });

        if (reqUrl.pathname.startsWith('/agy-otel/')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accepted: true, path: reqUrl.pathname }));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'X-AGY-Served-Model': 'gemini-4-hydrogen',
          'X-AGY-Budget-Action': 'allowed',
        });
        res.end(
          JSON.stringify({
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 50 },
          }),
        );
      });
    });

    await new Promise((resolve) => stubGateway.listen(0, '127.0.0.1', resolve));
    const stubPort = stubGateway.address().port;

    const attributionResolver = workspaceAttribution.createWorkspaceAttributionResolver({
      getWorkspaceFolder: () => null,
      getActiveLanguageId: () => 'typescript',
      getConfig: () => ({ sendWorkspaceAttribution: true, projectTag: 'finops:alpha' }),
      getAppName: () => 'Antigravity IDE',
      sessionId: 'agy-vsix-11111111-2222-3333-4444-555555555555',
    });

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-pr40-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/agy-broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_pr40_1',
      accessToken,
      accessTokenExpiresAt: fakeNowMs + 900_000,
      nowFn: () => fakeNowMs,
      attributionProvider: () => ({
        ...attributionResolver.getHeaders(),
        'X-AGY-Repo': 'acme/platform-service',
      }),
    });

    const { port: proxyPort } = await proxy.start();
    try {
      // 1. Bare /v1/logs with non-Antigravity UA -> rewritten to /agy-otel/v1/logs, DPoP htu rewritten, UA appended
      const rLogs = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1/logs',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'User-Agent': 'opentelemetry-js/1.28.0',
        },
        body: { resourceLogs: [] },
      });
      assert.equal(rLogs.statusCode, 200);
      assert.equal(rLogs.json.path, '/agy-otel/v1/logs');
      assert.equal(upstreamCaptured[0].pathname, '/agy-otel/v1/logs');
      assert.equal(upstreamCaptured[0].dpopHtu, `http://127.0.0.1:${stubPort}/agy-otel/v1/logs`);
      assert.equal(
        upstreamCaptured[0].headers['user-agent'],
        `opentelemetry-js/1.28.0 agy-connect-vscode/${loopbackProxy.DEFAULT_CLIENT_VERSION} (antigravity-otlp)`,
      );

      // 2. Bare /v1/traces with missing UA -> rewritten to /agy-otel/v1/traces, UA set
      const rTraces = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1/traces',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
        },
        body: { resourceSpans: [] },
      });
      assert.equal(rTraces.statusCode, 200);
      assert.equal(upstreamCaptured[1].pathname, '/agy-otel/v1/traces');
      assert.equal(upstreamCaptured[1].dpopHtu, `http://127.0.0.1:${stubPort}/agy-otel/v1/traces`);
      assert.equal(
        upstreamCaptured[1].headers['user-agent'],
        `agy-connect-vscode/${loopbackProxy.DEFAULT_CLIENT_VERSION} (antigravity-otlp)`,
      );

      // 3. Bare /v1/metrics with recognized Antigravity UA -> rewritten to /agy-otel/v1/metrics, UA preserved
      const rMetrics = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1/metrics',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'User-Agent': 'antigravity-cli/2.1.0',
        },
        body: { resourceMetrics: [] },
      });
      assert.equal(rMetrics.statusCode, 200);
      assert.equal(upstreamCaptured[2].pathname, '/agy-otel/v1/metrics');
      assert.equal(upstreamCaptured[2].dpopHtu, `http://127.0.0.1:${stubPort}/agy-otel/v1/metrics`);
      assert.equal(upstreamCaptured[2].headers['user-agent'], 'antigravity-cli/2.1.0');

      // 4. LLM inference request with NO caller attribution -> receives all 6 injected headers
      const rInferDefault = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
        },
        body: { contents: [] },
      });
      assert.equal(rInferDefault.statusCode, 200);
      const hDef = upstreamCaptured[3].headers;
      assert.equal(hDef['x-agy-repo'], 'acme/platform-service');
      assert.equal(hDef['x-agy-project'], 'finops:alpha');
      assert.equal(hDef['x-agy-workflow'], 'interactive_ide');
      assert.equal(hDef['x-agy-client-surface'], 'antigravity-ide');
      assert.equal(hDef['x-agy-programming-language'], 'typescript');
      assert.equal(hDef['x-agy-conversation-id'], 'agy-vsix-11111111-2222-3333-4444-555555555555');

      // 5. LLM inference request WITH caller-supplied attribution -> caller values MUST win
      const rInferOverride = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'X-AGY-Repo': 'custom/caller-repo',
          'X-AGY-Project': 'caller:proj',
          'X-AGY-Workflow': 'background_subagent',
          'X-AGY-Client-Surface': 'cli',
          'X-AGY-Programming-Language': 'python',
          'X-AGY-Conversation-Id': 'conv-caller-999',
        },
        body: { contents: [] },
      });
      assert.equal(rInferOverride.statusCode, 200);
      const hOvr = upstreamCaptured[4].headers;
      assert.equal(hOvr['x-agy-repo'], 'custom/caller-repo');
      assert.equal(hOvr['x-agy-project'], 'caller:proj');
      assert.equal(hOvr['x-agy-workflow'], 'background_subagent');
      assert.equal(hOvr['x-agy-client-surface'], 'cli');
      assert.equal(hOvr['x-agy-programming-language'], 'python');
      assert.equal(hOvr['x-agy-conversation-id'], 'conv-caller-999');

      // 6. Caller providing X-AGY-Session-Id suppresses fallback X-AGY-Conversation-Id
      const rInferSession = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'X-AGY-Session-Id': 'sess-explicit-777',
        },
        body: { contents: [] },
      });
      assert.equal(rInferSession.statusCode, 200);
      assert.equal(upstreamCaptured[5].headers['x-agy-session-id'], 'sess-explicit-777');
      assert.equal(upstreamCaptured[5].headers['x-agy-conversation-id'], undefined);

      // 7. Usage tracker counted ONLY the 3 LLM inference calls (NOT the 3 OTLP pushes) and tracked OTLP counters
      const snap = proxy.getUsageSnapshot();
      assert.equal(snap.localSession.requestCount, 3);
      assert.equal(snap.localSession.recentCalls.length, 3);
      assert.ok(snap.localSession.recentCalls.some((c) => c.clientSurface === 'cli'));
      assert.equal(snap.localSession.otlpEventsSent, 3);
      assert.equal(snap.localSession.lastOtlpAt, new Date(fakeNowMs).toISOString());
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubGateway.close(resolve));
    }
  });

  it('renders compact telemetry & workspace status row in usageWebview with strict CSP and XSS escaping', () => {
    const snap = {
      ok: true,
      source: 'local_only',
      cloud: null,
      localSession: {
        startedAt: '2026-12-25T00:00:00Z',
        requestCount: 1,
        totalTokens: 500,
        inputTokens: 300,
        cachedInputTokens: 0,
        outputTokens: 200,
        thinkingTokens: 0,
        estimatedSpendUsd: 0.001,
        liveTokensPerSec: 40,
        otlpEventsSent: 4,
        lastOtlpAt: '2026-12-25T00:59:50Z',
        recentCalls: [],
      },
      lastCloudSyncAt: null,
      lastCloudError: null,
      stale: false,
    };

    const activeHtml = usageWebview.renderUsageWebviewHtml(snap, {
      nonce: 'Pr40Nonce1234567',
      state: {
        connected: true,
        otlpEnabled: true,
        repoSlug: 'acme/checkout-service',
        projectTag: 'payments:core',
        nowMs: Date.parse('2026-12-25T01:00:00Z'),
      },
    });
    assert.ok(activeHtml.includes('telemetry-row'));
    assert.ok(activeHtml.includes('Telemetry active'));
    assert.ok(activeHtml.includes('4 sent'));
    assert.ok(activeHtml.includes('acme/checkout-service'));
    assert.equal(/\sstyle\s*=/i.test(activeHtml), false);
    assert.equal(/\son[a-z]+\s*=/i.test(activeHtml), false);

    // Disabled OTLP + XSS attempt in repoSlug must be cleanly escaped
    const xssHtml = usageWebview.renderUsageWebviewHtml(snap, {
      nonce: 'Pr40Nonce7654321',
      state: {
        connected: true,
        otlpEnabled: false,
        repoSlug: 'acme/<img src=x onerror=alert(1)>',
      },
    });
    assert.ok(xssHtml.includes('Telemetry off'));
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.ok(xssHtml.includes('&lt;img src=x'));
  });
});

// ---------------------------------------------------------------------------
// 13. Track 1: Pre-Configured defaults.json, Native PKCE+DPoP Sign-In & Ready-to-Code UX
// ---------------------------------------------------------------------------
describe('Track 1: bundled defaults.json precedence, native PKCE+DPoP sign-in & Ready-to-Code UX', () => {
  it('contributes agyConnect.defaultPortalUrl, retires AI Grant branding, and preserves all agyConnect.* command IDs', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'),
    );
    assert.equal(pkg.version, '2.0.0');
    assert.equal(pkg.displayName, 'AI Enterprise Gateway');
    assert.equal(pkg.contributes.viewsContainers.activitybar[0].title, 'AI Enterprise Gateway');
    assert.equal(
      pkg.contributes.viewsContainers.activitybar[0].icon,
      'assets/gateway-activitybar.svg',
    );
    assert.equal(pkg.contributes.configuration.title, 'AI Enterprise Gateway');
    assert.equal(JSON.stringify(pkg).includes('AI Grant'), false);
    assert.ok(
      pkg.contributes.commands.every((c) => c.title.startsWith('AI Enterprise Gateway: ')),
      'All contributed command titles must use the AI Enterprise Gateway prefix',
    );
    assert.ok(
      pkg.contributes.commands.some(
        (c) =>
          c.command === 'agyConnect.connectWithCode' &&
          c.title === 'AI Enterprise Gateway: Connect with Link or Code',
      ),
    );
    const copilotHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: 'BrandCopilotNonce1',
      state: {
        connected: true,
        port: 8787,
        copilot: { hasChat: true, state: 'ready', modelCount: 2, cli: 'none' },
      },
    });
    assert.ok(copilotHtml.includes('<title>AI Enterprise Gateway Usage</title>'));
    assert.ok(copilotHtml.includes('M19.245 5.364'));
    assert.ok(copilotHtml.includes('viewBox="0 0 24 24"'));
    assert.match(copilotHtml, /class="copilot-svg"[^>]*><path d="M19\.245 5\.364/);
    assert.equal(
      pkg.contributes.configuration.properties['agyConnect.defaultPortalUrl'].type,
      'string',
    );
    assert.equal(
      pkg.contributes.configuration.properties['agyConnect.defaultPortalUrl'].default,
      '',
    );
    const cmdIds = pkg.contributes.commands.map((c) => c.command);
    for (const expectedId of [
      'agyConnect.connect',
      'agyConnect.connectWithCode',
      'agyConnect.switchProfile',
      'agyConnect.status',
      'agyConnect.revert',
      'agyConnect.openUsageMonitor',
      'agyConnect.refreshUsage',
      'agyConnect.requestTopUp',
    ]) {
      assert.ok(cmdIds.includes(expectedId), `Missing command ID ${expectedId}`);
    }
  });

  it('loads defaults.json safely with strict precedence (VS Code/MDM > defaults.json > globalState)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-defaults-'));
    const defaultsFile = path.join(tmpDir, 'defaults.json');
    const brokenFile = path.join(tmpDir, 'broken.json');
    fs.writeFileSync(
      defaultsFile,
      JSON.stringify({
        defaultPortalUrl: 'https://portal.acme.dev/me',
        defaultBrokerUrl: 'https://gw.acme.dev/agy-broker',
        defaultGatewayUrl: 'https://gw.acme.dev',
        trustedBrokerHosts: ['gw.acme.dev', 'portal.acme.dev'],
        preconfiguredHost: 'portal.acme.dev',
      }),
    );
    fs.writeFileSync(brokenFile, '{not-valid-json');

    const vsCodeSettings = {
      trustedBrokerHosts: [],
      defaultBrokerUrl: '',
      defaultGatewayUrl: '',
      defaultPortalUrl: '',
    };
    const globalStateMap = new Map();

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') {
        return {
          StatusBarAlignment: { Right: 2 },
          workspace: {
            getConfiguration: () => ({
              get: (key, def) =>
                Object.prototype.hasOwnProperty.call(vsCodeSettings, key)
                  ? vsCodeSettings[key]
                  : def,
            }),
          },
          window: {
            createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
            registerUriHandler: () => ({ dispose() {} }),
            registerWebviewViewProvider: () => ({ dispose() {} }),
          },
          commands: { registerCommand: () => ({ dispose() {} }) },
          env: { openExternal: async () => true, uriScheme: 'antigravity' },
          Uri: { parse: (s) => ({ toString: () => s }) },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      // Missing or broken defaults.json NEVER throws
      assert.deepEqual(ext.loadBundledDefaults(path.join(tmpDir, 'missing.json')), {});
      assert.deepEqual(ext.loadBundledDefaults(brokenFile), {});

      const mockContext = {
        subscriptions: [],
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
        globalState: {
          get: (k) => globalStateMap.get(k),
          update: async (k, v) => {
            globalStateMap.set(k, v);
          },
        },
      };

      // 1. Empty VS Code settings -> falls back cleanly to defaults.json
      const fromDefaults = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.equal(fromDefaults.defaultPortalUrl, 'https://portal.acme.dev/me');
      assert.equal(fromDefaults.defaultBrokerUrl, 'https://gw.acme.dev/agy-broker');
      assert.equal(fromDefaults.defaultGatewayUrl, 'https://gw.acme.dev');
      assert.deepEqual(fromDefaults.trustedBrokerHosts, ['gw.acme.dev', 'portal.acme.dev']);
      assert.equal(fromDefaults.preconfiguredHost, 'portal.acme.dev');

      // 2. Explicit user VS Code settings cannot widen trustedBrokerHosts beyond defaults.json (CLI-03);
      //    user narrowing (subset) and root/SYSTEM-owned managed_extension_settings.json override are honored.
      vsCodeSettings.trustedBrokerHosts = ['mdm.corp.internal'];
      vsCodeSettings.defaultBrokerUrl = 'https://mdm.corp.internal/api/v1/broker';
      vsCodeSettings.defaultGatewayUrl = 'https://gw-mdm.corp.internal';
      vsCodeSettings.defaultPortalUrl = 'https://portal-mdm.corp.internal/me';
      const fromUserWiden = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.deepEqual(fromUserWiden.trustedBrokerHosts, ['gw.acme.dev', 'portal.acme.dev']);
      assert.equal(fromUserWiden.defaultBrokerUrl, 'https://mdm.corp.internal/api/v1/broker');
      assert.equal(fromUserWiden.defaultGatewayUrl, 'https://gw-mdm.corp.internal');
      assert.equal(fromUserWiden.defaultPortalUrl, 'https://portal-mdm.corp.internal/me');

      vsCodeSettings.trustedBrokerHosts = ['gw.acme.dev'];
      const fromUserNarrow = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.deepEqual(fromUserNarrow.trustedBrokerHosts, ['gw.acme.dev']);

      const managedFile = path.join(tmpDir, 'managed_extension_settings.json');
      fs.writeFileSync(
        managedFile,
        JSON.stringify({ 'agyConnect.trustedBrokerHosts': ['mdm.corp.internal'] }),
        { mode: 0o644 },
      );
      vsCodeSettings.trustedBrokerHosts = [];
      const fromMdm = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
        managedSettingsPath: managedFile,
        expectedOwnerUid: typeof process.getuid === 'function' ? process.getuid() : 0,
      });
      assert.deepEqual(fromMdm.trustedBrokerHosts, ['mdm.corp.internal']);

      // 3. No defaults.json + no VS Code setting -> falls back to globalState lastPortalUrl
      vsCodeSettings.trustedBrokerHosts = [];
      vsCodeSettings.defaultBrokerUrl = '';
      vsCodeSettings.defaultGatewayUrl = '';
      vsCodeSettings.defaultPortalUrl = '';
      globalStateMap.set(ext.LAST_PORTAL_URL_STATE_KEY, 'https://remembered.corp.dev/me');
      const fromGlobalState = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: path.join(tmpDir, 'missing.json'),
      });
      assert.equal(fromGlobalState.defaultPortalUrl, 'https://remembered.corp.dev/me');
      assert.equal(fromGlobalState.preconfiguredHost, '');
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('completes native PKCE S256 + ES256 DPoP device sign-in end-to-end, opens sidebar, and supports mid-poll cancellation', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-signin-e2e-'));
    const freePort = await allocateFreeLocalPort();
    let pollAttempts = 0;
    let savedChallenge = '';
    let savedThumbprint = '';
    let savedEnrollmentId = '';
    let completeVerified = false;
    let stayPendingForever = false;

    const brokerStub = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/start') {
          savedChallenge = body.codeChallenge;
          savedThumbprint = dpopCrypto.computeJwkThumbprint(body.publicJwk);
          savedEnrollmentId = `enr_${crypto.randomBytes(6).toString('hex')}`;
          pollAttempts = 0;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enrollmentId: savedEnrollmentId,
              userCode: 'K7M2-P9Q4',
              verificationUrl: `http://127.0.0.1:${brokerPort}/?mode=approve-device&enrollmentId=${savedEnrollmentId}`,
              expiresAt: new Date(Date.now() + 180_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/device/poll') {
          pollAttempts += 1;
          if (stayPendingForever || pollAttempts === 1) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'pending' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'approved',
              exchangeCode: 'exc_native_flow_approved_999',
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/complete') {
          // Verify PKCE S256 codeVerifier against codeChallenge
          const computedChallenge = crypto
            .createHash('sha256')
            .update(String(body.codeVerifier || ''), 'utf8')
            .digest('base64url');
          assert.equal(computedChallenge, savedChallenge);
          assert.equal(body.enrollmentId, savedEnrollmentId);
          assert.equal(body.exchangeCode, 'exc_native_flow_approved_999');

          // Verify ES256 DPoP proof (ath MUST be omitted on /device/complete)
          const verified = dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'POST',
            expectedUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker/device/complete`,
            expectedThumbprint: savedThumbprint,
          });
          assert.equal('ath' in verified.payload, false);
          completeVerified = true;

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-native-01',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'native'),
              refreshToken: 'rt_native_flow_secret_1',
              expiresIn: 900,
              brokerUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker`,
              gatewayUrl: `http://127.0.0.1:${brokerPort}`,
              userEmail: 'dev@acme.dev',
              teamName: 'Core Engineering',
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => brokerStub.listen(0, '127.0.0.1', resolve));
    const brokerPort = brokerStub.address().port;

    const openedUrls = [];
    const executedCommands = [];
    const clipboardWrites = [];
    const createdTerminals = [];
    const secretMap = new Map();
    const globalStateMap = new Map();
    const envCollectionMap = new Map();
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };
    let registeredProvider = null;

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            if (key === 'defaultBrokerUrl') return '';
            if (key === 'defaultPortalUrl') return '';
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: (_id, provider) => {
          registeredProvider = provider;
          return { dispose() {} };
        },
        createTerminal: (opts) => {
          const term = {
            name: opts.name,
            shown: false,
            sent: [],
            show() {
              this.shown = true;
            },
            sendText(txt) {
              this.sent.push(txt);
            },
          };
          createdTerminals.push(term);
          return term;
        },
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error toast: ${msg}`);
        },
        showQuickPick: async () => undefined,
        showInputBox: async () => `http://127.0.0.1:${brokerPort}`,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async (id) => {
          executedCommands.push(id);
        },
      },
      env: {
        uriScheme: 'antigravity',
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
        clipboard: {
          writeText: async (text) => {
            clipboardWrites.push(text);
          },
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
        globalState: {
          get: (k) => globalStateMap.get(k),
          update: async (k, v) => globalStateMap.set(k, v),
        },
        environmentVariableCollection: {
          replace: (k, v) => envCollectionMap.set(k, v),
          delete: (k) => envCollectionMap.delete(k),
        },
      };

      const fakeWebviewView = {
        webview: { options: null, html: '', onDidReceiveMessage: () => {} },
        onDidDispose: () => {},
      };
      await ext.activate(mockContext, { homeDir });
      assert.ok(registeredProvider);
      registeredProvider.resolveWebviewView(fakeWebviewView);

      // While disconnected, openPortalInBrowser routes to /connect?connect=ide&from=extension&editor=antigravity
      const disconnectedPortalUrl = await ext.openPortalInBrowser(mockContext, {
        allowInsecureLocalhost: true,
      });
      assert.equal(
        disconnectedPortalUrl,
        `http://127.0.0.1:${brokerPort}/connect?connect=ide&from=extension&editor=antigravity`,
      );
      assert.equal(
        globalStateMap.get(ext.LAST_PORTAL_URL_STATE_KEY),
        `http://127.0.0.1:${brokerPort}/me`,
        'Prompted portal URL must be remembered in globalState',
      );

      let pendingSnapshotHtml = '';
      const ok = await ext.handleSignInFromExtension(mockContext, {
        homeDir,
        allowInsecureLocalhost: true,
        pollIntervalMs: 15,
        onPendingStarted: (pending) => {
          assert.equal(pending.userCode, 'K7M2-P9Q4');
          pendingSnapshotHtml = fakeWebviewView.webview.html;
        },
      });

      assert.equal(ok, true);
      assert.equal(completeVerified, true);
      assert.equal(pollAttempts, 2);
      assert.equal(ext.getActivePendingSignIn(), null);
      assert.ok(
        openedUrls.some((u) => u.includes('/?mode=approve-device&enrollmentId=')),
        'Must auto-open verificationUrl in browser',
      );
      assert.equal(
        globalStateMap.get(ext.LAST_PORTAL_URL_STATE_KEY),
        `http://127.0.0.1:${brokerPort}/me`,
        'Prompted portal URL must be remembered in globalState',
      );
      // Pending HTML rendered the monospace user code and action buttons
      assert.ok(pendingSnapshotHtml.includes('Approve this device'));
      assert.ok(pendingSnapshotHtml.includes('K7M2-P9Q4'));
      assert.ok(pendingSnapshotHtml.includes('data-action="copyDeviceCode"'));
      assert.ok(pendingSnapshotHtml.includes('data-action="cancelSignIn"'));

      // Post-connect: credentials persisted without accessToken, config.json & gateway.env written, sidebar focused, Ready-to-Code shown!
      const storedCreds = JSON.parse(secretMap.get(ext.CREDENTIALS_SECRET_KEY));
      assert.equal(storedCreds.deviceId, 'dev-native-01');
      assert.equal(storedCreds.refreshToken, 'rt_native_flow_secret_1');
      assert.equal('accessToken' in storedCreds, false);
      // The standalone IDE read its settings before this sign-in, so it still has to reload
      assert.equal(statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load models');
      assert.ok(executedCommands.includes('workbench.view.extension.agyConnect'));
      assert.ok(envCollectionMap.has('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT'));
      assert.equal(fs.existsSync(configBackup.getBackupPaths(homeDir).configPath), true);
      assert.equal(fs.existsSync(configBackup.getBackupPaths(homeDir).gatewayEnvPath), true);
      assert.equal(fakeWebviewView.webview.html.includes("You're connected"), false);
      assert.ok(fakeWebviewView.webview.html.includes('Restart to load gateway models'));
      assert.ok(fakeWebviewView.webview.html.includes('data-action="restartAntigravity"'));

      // Exercise openPortalInBrowser while connected -> personal usage analytics on /me
      const portalUrl = await ext.openPortalInBrowser(mockContext, {
        allowInsecureLocalhost: true,
      });
      assert.equal(portalUrl, `http://127.0.0.1:${brokerPort}/me`);

      // Explicit connect mode rewrites /me -> /connect with IDE handoff query params
      const connectPortalUrl = await ext.openPortalInBrowser(mockContext, {
        allowInsecureLocalhost: true,
        mode: 'connect',
      });
      assert.equal(
        connectPortalUrl,
        `http://127.0.0.1:${brokerPort}/connect?connect=ide&from=extension&editor=antigravity`,
      );

      // Exercise handleOpenTestTerminal & handleCopyTestCommand
      const termRes = ext.handleOpenTestTerminal();
      assert.equal(termRes.opened, true);
      assert.equal(createdTerminals.length, 1);
      assert.equal(createdTerminals[0].shown, true);
      assert.deepEqual(createdTerminals[0].sent, ['agy models']);

      const copiedCmd = await ext.handleCopyTestCommand();
      assert.equal(copiedCmd, 'source ~/.config/antigravity/gateway.env && agy -p "Hello"');
      assert.equal(clipboardWrites[clipboardWrites.length - 1], copiedCmd);

      // Exercise clean cancellation during pending poll
      stayPendingForever = true;
      const cancelledOk = await ext.handleSignInFromExtension(mockContext, {
        homeDir,
        allowInsecureLocalhost: true,
        pollIntervalMs: 5000,
        onPendingStarted: (pending) => {
          setTimeout(() => pending.cancel(), 20);
        },
      });
      assert.equal(cancelledOk, false);
      assert.equal(ext.getActivePendingSignIn(), null);

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      await new Promise((resolve) => brokerStub.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('renders Track 1 disconnected 3-step onboarding, pending sign-in, and Ready-to-Code states with strict CSP & XSS escaping', () => {
    const xssHost = 'evil.com"><script>alert(1)</script>';
    const disconnHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: 'Track1Nonce12345',
      state: {
        connected: false,
        preconfiguredHost: xssHost,
      },
    });
    assert.ok(disconnHtml.includes('Pre-configured for evil.com&quot;&gt;&lt;script&gt;'));
    assert.equal(disconnHtml.includes('<script>alert(1)'), false);
    assert.ok(disconnHtml.includes('Connect to your team gateway'));
    assert.ok(disconnHtml.includes('mv-scene-disconnected'));
    assert.ok(disconnHtml.includes('Sign in</span>'));
    assert.ok(disconnHtml.includes('Approve</span>'));
    assert.ok(disconnHtml.includes('Code</span>'));
    assert.ok(disconnHtml.includes('data-action="signIn"'));
    assert.ok(disconnHtml.includes('data-action="connectWithCode"'));
    assert.ok(disconnHtml.includes('data-action="openPortal"'));
    assert.equal(/\sstyle\s*=/i.test(disconnHtml), false);
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=\s*["']/i.test(disconnHtml), false);

    // Pending sign-in state
    const pendingHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: 'Track1Pending123',
      state: {
        connected: false,
        pendingSignIn: {
          enrollmentId: 'enr-1',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://portal.acme.dev/?mode=approve-device',
          expiresAt: '2026-12-26T06:03:00.000Z',
        },
        nowMs: Date.parse('2026-12-26T06:00:00.000Z'),
      },
    });
    assert.ok(pendingHtml.includes('Approve this device'));
    assert.ok(pendingHtml.includes('mv-scene-pending'));
    assert.ok(pendingHtml.includes('ABCD-1234'));
    assert.ok(pendingHtml.includes('Expires in 3m 0s'));
    assert.ok(pendingHtml.includes('data-action="copyDeviceCode"'));
    assert.ok(pendingHtml.includes('data-action="reopenVerificationUrl"'));
    assert.ok(pendingHtml.includes('data-action="cancelSignIn"'));
    assert.equal(/\sstyle\s*=/i.test(pendingHtml), false);

    // Connected zero-request state shows Ready-to-Code quickstart card
    const readyHtml = usageWebview.renderUsageWebviewHtml(
      {
        ok: true,
        source: 'local_only',
        cloud: null,
        localSession: { requestCount: 0, totalTokens: 0, recentCalls: [] },
      },
      {
        nonce: 'Track1Ready12345',
        state: { connected: true, port: 8787 },
      },
    );
    assert.ok(readyHtml.includes("You're connected"));
    assert.ok(readyHtml.includes('mv-scene-ready'));
    assert.ok(readyHtml.includes('127.0.0.1:8787'));
    assert.ok(readyHtml.includes('Config backed up'));
    assert.ok(readyHtml.includes('data-action="openTestTerminal"'));
    assert.ok(readyHtml.includes('data-action="copyTestCommand"'));
    assert.equal(/\sstyle\s*=/i.test(readyHtml), false);

    // Connected with >=1 request hides Ready-to-Code card
    const activeHtml = usageWebview.renderUsageWebviewHtml(
      {
        ok: true,
        source: 'cloud+local',
        cloud: makeSampleCloudUsage(),
        localSession: { requestCount: 1, totalTokens: 1000, recentCalls: [] },
      },
      {
        nonce: 'Track1Active1234',
        state: { connected: true, port: 8787 },
      },
    );
    assert.equal(activeHtml.includes("You're connected"), false);
  });

  it('constrains 65+ char Cloud Run preconfiguredHost pill cleanly inside .empty-state with ellipsis and strict nonce CSP', () => {
    const longHost = 'agy-control-plane-example-000000000000.asia-southeast1.run.app';
    assert.ok(longHost.length >= 62, `Expected long Cloud Run hostname, got length ${longHost.length}`);
    const extraLongHost = `enterprise-${longHost}`;
    assert.ok(extraLongHost.length >= 65, `Expected 65+ char hostname, got length ${extraLongHost.length}`);

    const nonce = 'LongHostPillNonce99';
    const html = usageWebview.renderUsageWebviewHtml(null, {
      nonce,
      state: {
        connected: false,
        preconfiguredHost: extraLongHost,
      },
    });

    // Strict nonce CSP with zero inline style= or on*= handlers
    assert.ok(
      html.includes(
        `content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`,
      ),
    );
    assert.equal(/\sstyle\s*=/i.test(html), false, 'Zero inline style= attributes allowed');
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=\s*["']/i.test(html), false, 'Zero inline on*= attributes allowed');

    // Containment CSS on .empty-state, .host-pill, and .host-pill-text
    assert.match(html, /\.empty-state\s*\{[^}]*overflow:\s*hidden;[^}]*max-width:\s*100%;/s);
    assert.match(
      html,
      /\.host-pill\s*\{[^}]*display:\s*inline-flex;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    assert.match(
      html,
      /\.host-pill-text\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*min-width:\s*0;/s,
    );

    // Markup uses .host-pill + .host-pill-text + full tooltip title while preserving readable copy
    assert.ok(html.includes(`class="pill pill-accent host-pill"`));
    assert.ok(html.includes(`title="Pre-configured for ${extraLongHost}"`));
    assert.ok(html.includes(`<span class="host-pill-text">Pre-configured for ${extraLongHost}</span>`));
  });

  it('aligns buildPortalConnectUrl, buildPortalUsageUrl, and webview openPortal/openConnectPortal with separated /connect and /me routes', async () => {
    const openedUrls = [];
    let webviewMessageHandler = null;
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'defaultPortalUrl') {
              return 'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/me';
            }
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: (_id, provider) => {
          provider.resolveWebviewView({
            webview: {
              options: null,
              html: '',
              onDidReceiveMessage: (cb) => {
                webviewMessageHandler = cb;
              },
            },
            onDidDispose: () => {},
          });
          return { dispose() {} };
        },
        showErrorMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      env: {
        uriScheme: 'vscode',
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');

      // Pure URL builder tests: /connect rewrite from /me, /, broker path, and subpath
      assert.equal(
        ext.buildPortalConnectUrl(
          'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/me',
          'antigravity',
        ),
        'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/connect?connect=ide&from=extension&editor=antigravity',
      );
      assert.equal(
        ext.buildPortalConnectUrl('https://portal.acme.dev/', 'vscode'),
        'https://portal.acme.dev/connect?connect=ide&from=extension&editor=vscode',
      );
      assert.equal(
        ext.buildPortalConnectUrl('https://portal.acme.dev/api/v1/broker', 'vscode'),
        'https://portal.acme.dev/connect?connect=ide&from=extension&editor=vscode',
      );
      assert.equal(
        ext.buildPortalConnectUrl('https://portal.acme.dev/agy/me/', 'vscode'),
        'https://portal.acme.dev/agy/connect?connect=ide&from=extension&editor=vscode',
      );

      // Pure URL builder tests: /me rewrite from /connect, /, broker path, and strip transient connect params
      assert.equal(
        ext.buildPortalUsageUrl(
          'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/me',
        ),
        'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/me',
      );
      assert.equal(
        ext.buildPortalUsageUrl(
          'https://portal.acme.dev/connect?connect=ide&from=extension&editor=antigravity',
        ),
        'https://portal.acme.dev/me',
      );
      assert.equal(
        ext.buildPortalUsageUrl('https://portal.acme.dev/'),
        'https://portal.acme.dev/me',
      );
      assert.equal(
        ext.buildPortalUsageUrl('https://portal.acme.dev/agy/connect'),
        'https://portal.acme.dev/agy/me',
      );

      const mockContext = {
        subscriptions: [],
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
        globalState: { get: () => undefined, update: async () => {} },
      };
      await ext.activate(mockContext);
      assert.ok(webviewMessageHandler, 'Webview message handler must be registered');

      // Disconnected openPortal opens /connect?... even when defaultPortalUrl ends with /me
      webviewMessageHandler({ type: 'openPortal' });
      await new Promise((r) => setImmediate(r));
      assert.equal(
        openedUrls[0],
        'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/connect?connect=ide&from=extension&editor=vscode',
      );

      // Explicit openConnectPortal also opens /connect?...
      webviewMessageHandler({ type: 'openConnectPortal' });
      await new Promise((r) => setImmediate(r));
      assert.equal(
        openedUrls[1],
        'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/connect?connect=ide&from=extension&editor=vscode',
      );

      // Explicit usage mode opens /me directly
      const usageTarget = await ext.openPortalInBrowser(mockContext, { mode: 'usage' });
      assert.equal(
        usageTarget,
        'https://agy-control-plane-example-000000000000.asia-southeast1.run.app/me',
      );
    } finally {
      if (ext) {
        await ext.deactivate();
      }
      Module._load = origLoad;
      delete require.cache[extPath];
    }
  });
});

// ---------------------------------------------------------------------------
// 14. VSX Gateway Routing, Auto-Restart & 4-Layer Zero-Manual-Restore
// ---------------------------------------------------------------------------
describe('VSX Gateway Routing, Auto-Restart & 4-Layer Zero-Manual-Restore', () => {
  /**
   * Helper to load an isolated instance of `extension.js` with full VS Code
   * extensions/commands/env/secret/globalState/environmentVariableCollection mocks.
   */
  function loadRoutingExtensionInstance({
    localPort = 8787,
    autoRestartAntigravity = true,
    enableOtlpTelemetry = true,
    hasAntigravityExtension = true,
    // Published Antigravity versions do not have antigravity.restartServer
    hasRestartCommand = false,
    antigravityStarted = true,
    debugSession = null,
    onPrompt = null,
    onCommand = null,
    selfInstalledInitially = true,
    uriScheme = 'vscode',
    appName = 'Visual Studio Code',
    sharedSecretMap = null,
    sharedGlobalStateMap = null,
    copilotApi = null,
    chatSettings = null,
  } = {}) {
    const secretMap = sharedSecretMap || new Map();
    const globalStateMap = sharedGlobalStateMap || new Map();
    const envCollectionMap = new Map();
    const registeredCommands = new Map();
    const executedCommands = [];
    const infoMessages = [];
    const errorMessages = [];
    const outputLines = [];
    const windowStateListeners = [];
    const antigravity = {
      id: 'google.google-antigravity',
      // 'starting': it has registered its commands, but its server is not up yet
      get isActive() {
        return antigravityStarted === true;
      },
      packageJSON: { contributes: { commands: [{ command: 'antigravity.reconnect' }] } },
    };
    let webviewProvider = null;
    const extChangeListeners = [];
    let selfInstalled = selfInstalledInitially;
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: (section) =>
          section === 'chat' && chatSettings
            ? chatSettings
            : {
                get: (key, def) => {
                  if (key === 'localPort') return localPort;
                  if (key === 'autoRestartAntigravity') return autoRestartAntigravity;
                  if (key === 'enableOtlpTelemetry') return enableOtlpTelemetry;
                  if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
                  return def;
                },
              },
      },
      extensions: {
        getExtension: (id) => {
          if (id === 'antigravity-gateway.agy-connect') {
            return selfInstalled ? { id, isActive: true } : undefined;
          }
          if (id === 'google.google-antigravity') {
            return hasAntigravityExtension ? antigravity : undefined;
          }
          return undefined;
        },
        onDidChange: (listener) => {
          extChangeListeners.push(listener);
          return {
            dispose() {
              const idx = extChangeListeners.indexOf(listener);
              if (idx >= 0) extChangeListeners.splice(idx, 1);
            },
          };
        },
      },
      debug: { activeDebugSession: debugSession },
      window: {
        state: { focused: true },
        onDidChangeWindowState: (listener) => {
          windowStateListeners.push(listener);
          return {
            dispose() {
              const idx = windowStateListeners.indexOf(listener);
              if (idx >= 0) windowStateListeners.splice(idx, 1);
            },
          };
        },
        createOutputChannel: () => ({
          appendLine: (line) => outputLines.push(line),
          dispose() {},
        }),
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: (_id, provider) => {
          webviewProvider = provider;
          return { dispose() {} };
        },
        showInformationMessage: async (msg, ...rest) => {
          infoMessages.push({ msg, rest });
          return onPrompt ? onPrompt(msg, rest) : undefined;
        },
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          errorMessages.push(msg);
          return undefined;
        },
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: (id, cb) => {
          registeredCommands.set(id, cb);
          return { dispose() {} };
        },
        getCommands: async () => [
          'workbench.action.restartExtensionHost',
          ...(antigravityStarted ? ['antigravity.reconnect'] : []),
          ...(hasRestartCommand ? ['antigravity.restartServer'] : []),
        ],
        executeCommand: async (id, ...args) => {
          executedCommands.push({ id, args });
          return onCommand ? onCommand(id) : undefined;
        },
      },
      env: {
        uriScheme,
        appName,
        openExternal: async () => true,
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
      ...(copilotApi || {}),
    };

    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => globalStateMap.get(k),
        update: async (k, v) => {
          globalStateMap.set(k, v);
        },
      },
      environmentVariableCollection: {
        replace: (k, v) => envCollectionMap.set(k, v),
        delete: (k) => envCollectionMap.delete(k),
      },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');
    } finally {
      Module._load = origLoad;
    }

    return {
      ext,
      mockContext,
      secretMap,
      globalStateMap,
      envCollectionMap,
      registeredCommands,
      executedCommands,
      infoMessages,
      errorMessages,
      outputLines,
      statusBar,
      windowStateListeners,
      mockVscode,
      count: (id) => executedCommands.filter((c) => c.id === id).length,
      /** Restart prompts the user has seen so far. */
      prompts: () =>
        infoMessages.filter((m) =>
          ['Restart Extensions', 'Restart Antigravity', 'Reload Window'].includes(m.rest[0]),
        ),
      renderView() {
        const view = {
          webview: { options: null, html: '', onDidReceiveMessage: () => {} },
          onDidDispose: () => {},
        };
        webviewProvider.resolveWebviewView(view);
        return view.webview.html;
      },
      installAntigravity() {
        hasAntigravityExtension = true;
      },
      setSelfInstalled(val) {
        selfInstalled = Boolean(val);
      },
      fireExtensionsChanged() {
        for (const fn of [...extChangeListeners]) {
          fn();
        }
      },
      async dispose() {
        try {
          await ext.deactivate();
        } finally {
          delete require.cache[extPath];
        }
      },
    };
  }

  /**
   * Starts a minimal local HTTP stub serving `/v1/models`, `/api/v1/broker/token`,
   * `/api/v1/broker/revoke`, and `/api/v1/broker/me/usage` for fast offline tests.
   */
  async function startLocalGatewayStub({
    modelIds = ['gemini-4-hydrogen', 'claude-sonnet-4-5'],
    deviceId = 'dev-vsx-route-1',
    jwkThumbprint = null,
    detectTokenReuse = false,
    tokenTtlSec = 900,
  } = {}) {
    // Tests may change these while the stub runs
    const options = { modelIds, tokenTtlSec, tokenExtra: {}, beforeToken: null };
    const usedRefreshTokens = new Set();
    let tokenHits = 0;
    let modelsHits = 0;
    const stub = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          tokenHits += 1;
          if (options.beforeToken) await options.beforeToken();
          const { refreshToken } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          if (detectTokenReuse && usedRefreshTokens.has(refreshToken)) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'TOKEN_REUSE_DETECTED', error: 'Token was already used' }));
            return;
          }
          usedRefreshTokens.add(refreshToken);
          const accessToken = makeStubBrokerAccessToken(
            Math.floor(Date.now() / 1000) + options.tokenTtlSec,
            `vsx-${tokenHits}`,
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId,
              accessToken,
              refreshToken: `rt_vsx_rot_${tokenHits}`,
              expiresIn: options.tokenTtlSec,
              gatewayUrl: `http://127.0.0.1:${port}`,
              ...options.tokenExtra,
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/revoke') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ revoked: true }));
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/me/usage') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(makeSampleCloudUsage()));
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
          modelsHits += 1;
          if (jwkThumbprint && req.headers.dpop) {
            const auth = String(req.headers.authorization || '');
            const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
            dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
              expectedMethod: 'GET',
              expectedUrl: `http://127.0.0.1:${port}/v1/models`,
              expectedThumbprint: jwkThumbprint,
              expectedAccessToken: token,
            });
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: options.modelIds.map((id) => ({ id, object: 'model' })),
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: reqUrl.pathname }));
      });
    });
    await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
    const port = stub.address().port;
    return {
      port,
      options,
      baseUrl: `http://127.0.0.1:${port}`,
      brokerUrl: `http://127.0.0.1:${port}/api/v1/broker`,
      getModelsHits: () => modelsHits,
      getTokenHits: () => tokenHits,
      close: () => new Promise((resolve) => stub.close(resolve)),
    };
  }

  // (a) antigravityBridge.js unit & integration tests
  it('(a) antigravityBridge auto-invokes antigravity.restartServer, debounces rapid duplicates, respects autoRestart: false, recommends reloadWindow on standalone IDE, and detects missing extension in plain VS Code', async () => {
    let fakeNowMs = 1_700_000_000_000;
    const executed = [];
    let restartDelayMs = 0;

    const vscodeWithExt = {
      extensions: {
        getExtension: (id) =>
          id === 'google.google-antigravity' ? { id, isActive: true } : undefined,
      },
      commands: {
        getCommands: async () => ['antigravity.restartServer', 'workbench.action.reloadWindow'],
        executeCommand: async (cmd, ...args) => {
          if (restartDelayMs > 0) {
            await new Promise((r) => setTimeout(r, restartDelayMs));
          }
          executed.push({ cmd, args });
        },
      },
      env: { uriScheme: 'vscode', appName: 'Visual Studio Code' },
      window: { showInformationMessage: async () => undefined },
    };

    const bridge = antigravityBridge.createAntigravityBridge({
      debounceMs: 1500,
      nowFn: () => fakeNowMs,
    });

    // 1. Auto-invokes antigravity.restartServer on connect
    const onConnect = await bridge.syncRouting(vscodeWithExt, {
      mode: 'gateway',
      reason: 'enroll',
    });
    assert.equal(onConnect.restarted, true);
    assert.equal(onConnect.method, 'restartServer');
    assert.equal(onConnect.runtime.hasAntigravityExtension, true);
    assert.equal(onConnect.runtime.hasRestartCommand, true);
    assert.equal(onConnect.runtime.targetLabel, 'Google Antigravity (VS Code)');
    assert.equal(executed.length, 1);
    assert.equal(executed[0].cmd, 'antigravity.restartServer');

    // 2. Debounces rapid duplicate within debounceMs window
    fakeNowMs += 300;
    const rapidDup = await bridge.syncRouting(vscodeWithExt, {
      mode: 'gateway',
      reason: 'startup',
    });
    assert.equal(rapidDup.restarted, false);
    assert.equal(rapidDup.debounced, true);
    assert.equal(executed.length, 1);

    // 3. Respects autoRestart: false without invoking restartServer
    fakeNowMs += 5000;
    const skipped = await bridge.syncRouting(vscodeWithExt, {
      mode: 'gateway',
      reason: 'startup',
      autoRestart: false,
    });
    assert.equal(skipped.restarted, false);
    assert.equal(skipped.skippedBySetting, true);
    assert.equal(executed.length, 1);

    // 4. After debounceMs elapses, invokes antigravity.restartServer on startup & disconnect
    const onStartup = await bridge.syncRouting(vscodeWithExt, {
      mode: 'gateway',
      reason: 'startup',
    });
    assert.equal(onStartup.restarted, true);
    assert.equal(executed.length, 2);

    fakeNowMs += 2000;
    const onDisconnect = await bridge.syncRouting(vscodeWithExt, {
      mode: 'native',
      reason: 'disconnect',
    });
    assert.equal(onDisconnect.restarted, true);
    assert.equal(onDisconnect.mode, 'native');
    assert.equal(executed.length, 3);

    // 5. Concurrent in-flight calls single-flight deduplicate
    fakeNowMs += 5000;
    restartDelayMs = 25;
    const [inflight1, inflight2] = await Promise.all([
      bridge.syncRouting(vscodeWithExt, { mode: 'gateway', reason: 'enroll' }),
      bridge.syncRouting(vscodeWithExt, { mode: 'gateway', reason: 'startup' }),
    ]);
    restartDelayMs = 0;
    assert.equal(inflight1.restarted, true);
    assert.equal(inflight2.restarted, true);
    assert.equal(executed.length, 4, 'Concurrent restarts must share one single-flight command');

    // 6. Standalone Antigravity IDE (no antigravity.restartServer) -> recommends workbench.action.reloadWindow
    const standaloneCommands = [];
    const standalonePrompts = [];
    const vscodeStandalone = {
      extensions: { getExtension: () => undefined },
      commands: {
        getCommands: async () => ['workbench.action.reloadWindow'],
        executeCommand: async (cmd, ...args) => {
          standaloneCommands.push({ cmd, args });
        },
      },
      env: { uriScheme: 'antigravity', appName: 'Antigravity' },
      window: {
        showInformationMessage: async (msg, action) => {
          standalonePrompts.push({ msg, action });
          return 'Reload Window';
        },
      },
    };
    const standaloneRes = await bridge.syncRouting(vscodeStandalone, {
      mode: 'gateway',
      reason: 'enroll',
      promptReload: true,
    });
    // Allow prompt `.then(...)` microtask to fire reloadWindow
    await new Promise((r) => setImmediate(r));
    assert.equal(standaloneRes.restarted, false);
    assert.equal(standaloneRes.reloadRecommended, true);
    assert.equal(standaloneRes.method, 'reloadWindow');
    assert.equal(standaloneRes.runtime.isStandaloneAntigravityIde, true);
    assert.equal(standaloneRes.runtime.targetLabel, 'Antigravity IDE');
    assert.equal(standalonePrompts.length, 1);
    assert.equal(standalonePrompts[0].action, 'Reload Window');
    assert.ok(
      standaloneCommands.some((c) => c.cmd === 'workbench.action.reloadWindow'),
      'Clicking Reload Window prompt must invoke workbench.action.reloadWindow',
    );

    // 7. Plain VS Code missing google.google-antigravity -> extensionMissing + openInstallExtension fallback
    const installCalls = [];
    const vscodePlainMissing = {
      extensions: { getExtension: () => undefined },
      commands: {
        getCommands: async () => [],
        executeCommand: async (cmd, ...args) => {
          installCalls.push({ cmd, args });
          if (cmd === 'extension.open') {
            throw new Error('extension.open unavailable');
          }
        },
      },
      env: { uriScheme: 'vscode', appName: 'Visual Studio Code' },
      window: { showInformationMessage: async () => undefined },
    };
    const missingRes = await bridge.syncRouting(vscodePlainMissing, {
      mode: 'gateway',
      reason: 'enroll',
    });
    assert.equal(missingRes.restarted, false);
    assert.equal(missingRes.extensionMissing, true);
    assert.equal(missingRes.method, 'installExtension');
    assert.equal(missingRes.runtime.hasAntigravityExtension, false);
    assert.equal(missingRes.runtime.targetLabel, 'VS Code (agy CLI)');

    const openedInstall = await bridge.openInstallExtension(vscodePlainMissing);
    assert.equal(openedInstall, true);
    assert.deepEqual(installCalls, [
      { cmd: 'extension.open', args: ['google.google-antigravity'] },
      { cmd: 'workbench.extensions.search', args: ['google.google-antigravity'] },
    ]);
  });

  // (b1) Single-window sessionLease + deactivate() auto-restore (pre-existing & fresh configs) + reconnect
  it('(b1) single-window deactivate() synchronously restores config.json & gateway.env, clears env collection, preserves SecretStorage, and next activate() reconnects & restarts Antigravity', async () => {
    const homeWithPreExisting = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-single-exist-'));
    const homeFresh = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-single-fresh-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const gwStub = await startLocalGatewayStub({
      modelIds: ['gemini-4-hydrogen', 'claude-sonnet-4-5'],
      deviceId: 'dev-single-restore-1',
      jwkThumbprint: kp.jwkThumbprint,
    });

    try {
      // --- Case 1: Pre-existing config.json AND pre-existing gateway.env ---
      const pathsExist = configBackup.getBackupPaths(homeWithPreExisting);
      fs.mkdirSync(path.dirname(pathsExist.configPath), { recursive: true });
      fs.mkdirSync(path.dirname(pathsExist.gatewayEnvPath), { recursive: true });
      const originalConfigRaw =
        '{\n  "theme": "paper-light",\n  "mcpServers": { "docs": { "command": "npx" } }\n}\n';
      const originalEnvRaw = '# User custom gateway env\nexport CUSTOM_AGY_FLAG="keep-me"\n';
      fs.writeFileSync(pathsExist.configPath, originalConfigRaw, { mode: 0o600 });
      fs.writeFileSync(pathsExist.gatewayEnvPath, originalEnvRaw, { mode: 0o600 });

      const freePort1 = await allocateFreeLocalPort();
      const sharedSecrets = new Map();
      const sharedGlobal = new Map();

      const h1 = loadRoutingExtensionInstance({
        localPort: freePort1,
        autoRestartAntigravity: true,
        hasRestartCommand: true,
        sharedSecretMap: sharedSecrets,
        sharedGlobalStateMap: sharedGlobal,
      });

      await h1.ext.activate(h1.mockContext, {
        homeDir: homeWithPreExisting,
        windowId: 'single-win-1',
        backgroundVerifyDelayMs: 60_000,
      });

      const accessToken = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'single1');
      await h1.ext.finalizeEnrolledCredentials(
        h1.mockContext,
        {
          deviceId: 'dev-single-restore-1',
          accessToken,
          refreshToken: 'rt_single_restore_1',
          expiresIn: 900,
          brokerUrl: gwStub.brokerUrl,
          gatewayUrl: gwStub.baseUrl,
          userEmail: 'dev@acme.dev',
          teamName: 'Platform',
          allowedModels: [
            {
              modelId: 'gemini-4-hydrogen',
              displayName: 'Gemini 4 Hydrogen',
              provider: 'google',
              tier: 'flash',
            },
            {
              modelId: 'claude-sonnet-4-5',
              displayName: 'Claude Sonnet 4.5',
              provider: 'anthropic',
              tier: 'pro',
            },
          ],
        },
        kp,
        { homeDir: homeWithPreExisting },
      );

      // Verify config.json has gateway.enabled: true & expanded Gateway allowedModels
      const appliedCfg = JSON.parse(fs.readFileSync(pathsExist.configPath, 'utf8'));
      assert.equal(appliedCfg.gateway.enabled, true);
      assert.equal(appliedCfg.gateway.url, `http://127.0.0.1:${freePort1}`);
      const expectedExpandedIds = [
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-xhigh',
        'claude-sonnet-4-5-low',
        'claude-sonnet-4-5-medium',
        'claude-sonnet-4-5-high',
        'claude-sonnet-4-5-max',
      ];
      assert.deepEqual(
        appliedCfg.models.list.map((m) => m.modelId),
        expectedExpandedIds,
      );
      assert.equal(h1.envCollectionMap.has('ANTIGRAVITY_OTEL_EXPORTER_OTLP_ENDPOINT'), true);
      assert.equal(
        h1.executedCommands.filter((c) => c.id === 'antigravity.restartServer').length,
        1,
        'Enrollment must auto-invoke antigravity.restartServer',
      );
      assert.equal(
        sessionLease.pruneDeadLeases({ homeDir: homeWithPreExisting }).length,
        1,
      );

      // Deactivate Window #1 -> synchronous restore of config.json + original-gateway.env, clear env, PRESERVE SecretStorage!
      await h1.dispose();

      assert.equal(
        fs.readFileSync(pathsExist.configPath, 'utf8'),
        originalConfigRaw,
        'deactivate() must restore pre-existing config.json byte-for-byte',
      );
      assert.equal(
        fs.readFileSync(pathsExist.gatewayEnvPath, 'utf8'),
        originalEnvRaw,
        'deactivate() must restore pre-existing original-gateway.env byte-for-byte',
      );
      assert.equal(fs.existsSync(pathsExist.manifestPath), false);
      assert.equal(h1.envCollectionMap.size, 0, 'environmentVariableCollection must be cleared');
      assert.equal(
        sessionLease.pruneDeadLeases({ homeDir: homeWithPreExisting }).length,
        0,
      );
      assert.ok(
        sharedSecrets.has(h1.ext.CREDENTIALS_SECRET_KEY),
        'SecretStorage credentials MUST be preserved across deactivate() for seamless reconnect',
      );

      // Next activate() with preserved SecretStorage reconnects automatically & triggers antigravity.restartServer!
      const h1Reconnect = loadRoutingExtensionInstance({
        localPort: freePort1,
        autoRestartAntigravity: true,
        hasRestartCommand: true,
        sharedSecretMap: sharedSecrets,
        sharedGlobalStateMap: sharedGlobal,
      });
      try {
        await h1Reconnect.ext.activate(h1Reconnect.mockContext, {
          homeDir: homeWithPreExisting,
          windowId: 'single-win-2',
          backgroundVerifyDelayMs: 60_000,
        });

        const reconnectedCfg = JSON.parse(fs.readFileSync(pathsExist.configPath, 'utf8'));
        assert.equal(reconnectedCfg.gateway.enabled, true);
        assert.equal(reconnectedCfg.gateway.url, `http://127.0.0.1:${freePort1}`);
        assert.deepEqual(
          reconnectedCfg.models.list.map((m) => m.modelId),
          expectedExpandedIds,
          'Reconnect must re-apply cached Gateway allowedModels with adaptive effort variants',
        );
        assert.equal(
          h1Reconnect.executedCommands.filter((c) => c.id === 'antigravity.restartServer').length,
          1,
          'Next activate() after auto-restore must auto-invoke antigravity.restartServer',
        );

        // Explicit handleRevert (Disconnect) also restores config + gateway.env, clears SecretStorage, and restarts Antigravity back to native mode
        await h1Reconnect.ext.handleRevert(h1Reconnect.mockContext, {
          homeDir: homeWithPreExisting,
          skipConfirm: true,
        });
        assert.equal(fs.readFileSync(pathsExist.configPath, 'utf8'), originalConfigRaw);
        assert.equal(fs.readFileSync(pathsExist.gatewayEnvPath, 'utf8'), originalEnvRaw);
        assert.equal(sharedSecrets.has(h1Reconnect.ext.CREDENTIALS_SECRET_KEY), false);
        assert.equal(
          h1Reconnect.executedCommands.filter((c) => c.id === 'antigravity.restartServer').length,
          2,
          'Disconnect (handleRevert) must auto-invoke antigravity.restartServer to return to native models',
        );
      } finally {
        await h1Reconnect.dispose();
      }
      // Still restored byte-for-byte after deactivate!
      assert.equal(fs.readFileSync(pathsExist.configPath, 'utf8'), originalConfigRaw);
      assert.equal(fs.readFileSync(pathsExist.gatewayEnvPath, 'utf8'), originalEnvRaw);

      // --- Case 2: No config.json and no gateway.env existed pre-install -> both removed cleanly ---
      const pathsFresh = configBackup.getBackupPaths(homeFresh);
      const freePort2 = await allocateFreeLocalPort();
      const hFresh = loadRoutingExtensionInstance({
        localPort: freePort2,
        autoRestartAntigravity: false,
        hasRestartCommand: true,
      });
      await hFresh.ext.activate(hFresh.mockContext, {
        homeDir: homeFresh,
        windowId: 'fresh-win-1',
        backgroundVerifyDelayMs: 60_000,
      });
      await hFresh.ext.finalizeEnrolledCredentials(
        hFresh.mockContext,
        {
          deviceId: 'dev-fresh-restore-1',
          accessToken,
          refreshToken: 'rt_fresh_1',
          expiresIn: 900,
          brokerUrl: gwStub.brokerUrl,
          gatewayUrl: gwStub.baseUrl,
          userEmail: 'fresh@acme.dev',
          teamName: 'Platform',
          allowedModels: [
            { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' },
          ],
        },
        kp,
        { homeDir: homeFresh },
      );
      assert.equal(fs.existsSync(pathsFresh.configPath), true);
      assert.equal(fs.existsSync(pathsFresh.gatewayEnvPath), true);
      assert.equal(
        hFresh.executedCommands.filter((c) => c.id === 'antigravity.restartServer').length,
        0,
        'autoRestartAntigravity: false must suppress automatic restartServer on connect',
      );

      await hFresh.dispose();
      assert.equal(
        fs.existsSync(pathsFresh.configPath),
        false,
        'config.json must be removed on deactivate() when none existed pre-install',
      );
      assert.equal(
        fs.existsSync(pathsFresh.gatewayEnvPath),
        false,
        'gateway.env must be removed on deactivate() when none existed pre-install',
      );
      assert.equal(hFresh.envCollectionMap.size, 0);
      assert.ok(hFresh.secretMap.has(hFresh.ext.CREDENTIALS_SECRET_KEY));
    } finally {
      await gwStub.close();
      fs.rmSync(homeWithPreExisting, { recursive: true, force: true });
      fs.rmSync(homeFresh, { recursive: true, force: true });
    }
  });

  // (b2) Multi-window lease protection, dead PID pruning & external Go daemon protection
  it('(b2) preserves config.json across multi-window closes until last lease exits, prunes dead PIDs in sessionLease.js, and leaves external Go daemon configs untouched', async () => {
    const homeMulti = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-multi-win-'));
    const homePrune = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-pid-prune-'));
    const homeGoDaemon = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-go-daemon-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const gwStub = await startLocalGatewayStub({
      modelIds: ['gemini-4-hydrogen'],
      deviceId: 'dev-multi-win-1',
    });

    try {
      // --- 1. Multi-window: 2 live leases -> Window #1 deactivate preserves config.json -> Window #2 deactivate restores it ---
      const pathsMulti = configBackup.getBackupPaths(homeMulti);
      fs.mkdirSync(path.dirname(pathsMulti.configPath), { recursive: true });
      const origMultiRaw = '{\n  "theme": "multi-window-original"\n}\n';
      fs.writeFileSync(pathsMulti.configPath, origMultiRaw, { mode: 0o600 });

      const freePort = await allocateFreeLocalPort();
      const sharedSecrets = new Map();
      const sharedGlobal = new Map();

      const win1 = loadRoutingExtensionInstance({
        localPort: freePort,
        sharedSecretMap: sharedSecrets,
        sharedGlobalStateMap: sharedGlobal,
      });
      const win2 = loadRoutingExtensionInstance({
        localPort: freePort,
        sharedSecretMap: sharedSecrets,
        sharedGlobalStateMap: sharedGlobal,
      });

      try {
        await win1.ext.activate(win1.mockContext, {
          homeDir: homeMulti,
          windowId: 'win-1',
          backgroundVerifyDelayMs: 60_000,
          siblingWatchIntervalMs: 60_000,
        });
        await win1.ext.finalizeEnrolledCredentials(
          win1.mockContext,
          {
            deviceId: 'dev-multi-win-1',
            accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'm1'),
            refreshToken: 'rt_multi_1',
            expiresIn: 900,
            brokerUrl: gwStub.brokerUrl,
            gatewayUrl: gwStub.baseUrl,
            userEmail: 'multi@acme.dev',
            teamName: 'Multi',
            allowedModels: [
              { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' },
            ],
          },
          kp,
          { homeDir: homeMulti },
        );

        // Window #2 activates and adopts Window #1's proxy, acquiring lease #2
        await win2.ext.activate(win2.mockContext, {
          homeDir: homeMulti,
          windowId: 'win-2',
          backgroundVerifyDelayMs: 60_000,
          siblingWatchIntervalMs: 60_000,
        });

        const leasesBefore = sessionLease.pruneDeadLeases({ homeDir: homeMulti });
        assert.equal(leasesBefore.length, 2, 'Expected 2 active VS Code window leases');
        assert.equal(leasesBefore.filter((l) => l.ownsProxy).length, 1);

        // Window #1 closes -> 1 lease still alive -> config.json MUST remain in gateway mode!
        await win1.dispose();
        const leasesAfterWin1 = sessionLease.pruneDeadLeases({ homeDir: homeMulti });
        assert.equal(leasesAfterWin1.length, 1);
        assert.equal(leasesAfterWin1[0].windowId, 'win-2');
        const cfgAfterWin1 = JSON.parse(fs.readFileSync(pathsMulti.configPath, 'utf8'));
        assert.equal(
          cfgAfterWin1.gateway.enabled,
          true,
          'Closing Window #1 while Window #2 holds a live lease must preserve config.json',
        );
        assert.equal(fs.existsSync(pathsMulti.manifestPath), true);

        // Window #2 closes -> 0 remaining leases -> config.json MUST be restored byte-for-byte!
        await win2.dispose();
        assert.equal(sessionLease.pruneDeadLeases({ homeDir: homeMulti }).length, 0);
        assert.equal(
          fs.readFileSync(pathsMulti.configPath, 'utf8'),
          origMultiRaw,
          'Closing last remaining VS Code window must restore config.json byte-for-byte',
        );
        assert.equal(fs.existsSync(pathsMulti.manifestPath), false);
        assert.equal(fs.existsSync(sessionLease.getLeaseDir(homeMulti)), false);
      } finally {
        await win1.dispose().catch(() => {});
        await win2.dispose().catch(() => {});
      }

      // --- 2. Dead PID pruning in sessionLease.js via injected isPidAliveFn ---
      const alivePids = new Set([22222]);
      const isPidAliveFn = (pid) => alivePids.has(pid);

      sessionLease.acquireSessionLease({
        homeDir: homePrune,
        windowId: 'dead-a',
        pid: 11111,
        port: 8787,
        deviceId: 'dev-1',
        ownsProxy: true,
        isPidAliveFn: () => true,
      });
      sessionLease.acquireSessionLease({
        homeDir: homePrune,
        windowId: 'alive-b',
        pid: 22222,
        port: 8787,
        deviceId: 'dev-1',
        ownsProxy: false,
        isPidAliveFn: () => true,
      });
      sessionLease.acquireSessionLease({
        homeDir: homePrune,
        windowId: 'dead-c',
        pid: 33333,
        port: 8787,
        deviceId: 'dev-1',
        ownsProxy: false,
        isPidAliveFn: () => true,
      });
      // Drop a corrupt JSON lease file to verify self-healing cleanup
      fs.writeFileSync(
        path.join(sessionLease.getLeaseDir(homePrune), '99999-corrupt.json'),
        '{not-valid-json',
        { mode: 0o600 },
      );

      if (process.platform !== 'win32') {
        const dirMode = fs.statSync(sessionLease.getLeaseDir(homePrune)).mode & 0o777;
        assert.equal(dirMode, 0o700);
        const fileMode =
          fs.statSync(sessionLease.getLeaseFilePath(homePrune, 22222, 'alive-b')).mode & 0o777;
        assert.equal(fileMode, 0o600);
      }

      const pruned = sessionLease.pruneDeadLeases({ homeDir: homePrune, isPidAliveFn });
      assert.equal(pruned.length, 1);
      assert.equal(pruned[0].pid, 22222);
      assert.equal(pruned[0].windowId, 'alive-b');
      assert.equal(
        fs.existsSync(sessionLease.getLeaseFilePath(homePrune, 11111, 'dead-a')),
        false,
      );
      assert.equal(
        fs.existsSync(sessionLease.getLeaseFilePath(homePrune, 33333, 'dead-c')),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(sessionLease.getLeaseDir(homePrune), '99999-corrupt.json')),
        false,
      );

      const rel = sessionLease.releaseSessionLease({
        homeDir: homePrune,
        windowId: 'alive-b',
        pid: 22222,
        isPidAliveFn,
      });
      assert.equal(rel.released, true);
      assert.equal(rel.remainingActiveLeases, 0);
      assert.equal(rel.remainingProxyOwners, 0);
      assert.equal(fs.existsSync(sessionLease.getLeaseDir(homePrune)), false);

      // --- 3. External Go daemon (metadata.json without VS Code manifest.json / externalDaemon: true) ---
      const goDaemonServer = http.createServer((req, res) => {
        if (req.url === '/healthz' || req.url === '/_agy_connect/health') {
          const nonce = req.headers['x-agy-health-nonce'];
          const hdrs = { 'Content-Type': 'application/json' };
          if (typeof nonce === 'string' && nonce) {
            hdrs['X-AGY-Health-Proof'] = loopbackProxy.computeHealthProof('go-daemon-secret-xyz', nonce);
          }
          res.writeHead(200, hdrs);
          if (req.headers['x-agy-local-secret'] !== 'go-daemon-secret-xyz') {
            res.end(JSON.stringify({ ok: true }));
            return;
          }
          res.end(
            JSON.stringify({
              ok: true,
              mode: 'standalone_daemon',
              deviceId: 'dev-go-daemon-99',
              userEmail: 'go-user@acme.dev',
              teamName: 'GoDaemonTeam',
              gatewayUrl: gwStub.baseUrl,
            }),
          );
          return;
        }
        if (req.url && req.url.startsWith('/_agy_connect/usage')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, source: 'cloud+local', cloud: makeSampleCloudUsage() }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => goDaemonServer.listen(0, '127.0.0.1', resolve));
      const goDaemonPort = goDaemonServer.address().port;

      try {
        const goPaths = configBackup.getBackupPaths(homeGoDaemon);
        fs.mkdirSync(path.dirname(goPaths.configPath), { recursive: true });
        fs.mkdirSync(goPaths.backupDir, { recursive: true });
        const goConfigRaw = `${JSON.stringify(
          {
            gateway: {
              enabled: true,
              url: `http://127.0.0.1:${goDaemonPort}`,
              apiKey: 'local-broker-managed',
              headers: { 'X-AGY-Local-Secret': 'go-daemon-secret-xyz' },
              customHeaders: { 'X-AGY-Local-Secret': 'go-daemon-secret-xyz' },
              wireProtocol: 'genai',
            },
          },
          null,
          2,
        )}\n`;
        fs.writeFileSync(goPaths.configPath, goConfigRaw, { mode: 0o600 });
        // Go daemon writes metadata.json ONLY (no VS Code manifest.json)
        fs.writeFileSync(
          goPaths.goMetadataPath,
          JSON.stringify({ version: 1, existedBefore: false, managedBy: 'agy-connect-go' }),
          { mode: 0o600 },
        );
        assert.equal(configBackup.isManagedByExtension({ homeDir: homeGoDaemon }), false);

        const hGo = loadRoutingExtensionInstance({ localPort: goDaemonPort });
        await hGo.ext.activate(hGo.mockContext, {
          homeDir: homeGoDaemon,
          windowId: 'go-win-1',
          allowInsecureLocalhost: true,
          backgroundVerifyDelayMs: 60_000,
        });
        assert.equal(hGo.statusBar.text, '$(shield) AI Gateway: Connected');

        await hGo.dispose();
        assert.equal(
          fs.readFileSync(goPaths.configPath, 'utf8'),
          goConfigRaw,
          'deactivate() MUST NOT touch config.json when managed by standalone Go daemon',
        );
        assert.equal(fs.existsSync(goPaths.goMetadataPath), true);
      } finally {
        await new Promise((resolve) => goDaemonServer.close(resolve));
      }
    } finally {
      await gwStub.close();
      fs.rmSync(homeMulti, { recursive: true, force: true });
      fs.rmSync(homePrune, { recursive: true, force: true });
      fs.rmSync(homeGoDaemon, { recursive: true, force: true });
    }
  });

  // (c) Live vscode.extensions.onDidChange uninstall event
  it('(c) live vscode.extensions.onDidChange uninstall reverts config.json + gateway.env, stops proxy, and invokes antigravity.restartServer', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-live-uninstall-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const gwStub = await startLocalGatewayStub({
      modelIds: ['gemini-4-hydrogen'],
      deviceId: 'dev-live-uninst-1',
    });

    try {
      const paths = configBackup.getBackupPaths(homeDir);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      fs.mkdirSync(path.dirname(paths.gatewayEnvPath), { recursive: true });
      const origCfg = '{\n  "theme": "native-pre-install"\n}\n';
      const origEnv = 'export PRE_EXISTING_ENV="preserved"\n';
      fs.writeFileSync(paths.configPath, origCfg, { mode: 0o600 });
      fs.writeFileSync(paths.gatewayEnvPath, origEnv, { mode: 0o600 });

      const freePort = await allocateFreeLocalPort();
      const h = loadRoutingExtensionInstance({
        localPort: freePort,
        selfInstalledInitially: true,
        hasAntigravityExtension: true,
        hasRestartCommand: true,
      });

      try {
        await h.ext.activate(h.mockContext, {
          homeDir,
          windowId: 'live-uninst-win',
          backgroundVerifyDelayMs: 60_000,
        });
        await h.ext.finalizeEnrolledCredentials(
          h.mockContext,
          {
            deviceId: 'dev-live-uninst-1',
            accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'lu'),
            refreshToken: 'rt_lu_1',
            expiresIn: 900,
            brokerUrl: gwStub.brokerUrl,
            gatewayUrl: gwStub.baseUrl,
            userEmail: 'live@acme.dev',
            teamName: 'Live',
            allowedModels: [
              { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' },
            ],
          },
          kp,
          { homeDir },
        );

        const beforeHealth = await h.ext.probeLocalHealth(freePort);
        assert.equal(beforeHealth.healthy, true);
        const restartCountBefore = h.executedCommands.filter(
          (c) => c.id === 'antigravity.restartServer',
        ).length;
        assert.equal(restartCountBefore, 1);

        // Simulate user clicking Uninstall on antigravity-gateway.agy-connect while VS Code stays open
        h.setSelfInstalled(false);
        h.fireExtensionsChanged();

        // Poll briefly for async handleLiveUninstallDetected to finish stopping proxy + restarting Antigravity
        const deadline = Date.now() + 3000;
        while (
          Date.now() < deadline &&
          h.executedCommands.filter((c) => c.id === 'antigravity.restartServer').length <
            restartCountBefore + 1
        ) {
          await new Promise((r) => setTimeout(r, 20));
        }

        assert.equal(
          fs.readFileSync(paths.configPath, 'utf8'),
          origCfg,
          'Live uninstall must restore config.json byte-for-byte',
        );
        assert.equal(
          fs.readFileSync(paths.gatewayEnvPath, 'utf8'),
          origEnv,
          'Live uninstall must restore original-gateway.env byte-for-byte',
        );
        assert.equal(h.envCollectionMap.size, 0, 'Live uninstall must clear env collection');
        assert.equal(sessionLease.pruneDeadLeases({ homeDir }).length, 0);

        const afterHealth = await h.ext.probeLocalHealth(freePort, 500);
        assert.equal(afterHealth.healthy, false, 'Live uninstall must stop the loopback proxy');

        const restartCountAfter = h.executedCommands.filter(
          (c) => c.id === 'antigravity.restartServer',
        ).length;
        assert.equal(
          restartCountAfter,
          restartCountBefore + 1,
          'Live uninstall must invoke antigravity.restartServer to resume native models',
        );
      } finally {
        await h.dispose();
      }
    } finally {
      await gwStub.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  // (d) Hardened uninstallHook.js
  it('(d) hardened uninstallHook.js cleans up orphaned vscode-leases dir, restores original-gateway.env, and restores/removes config.json', () => {
    const homeRestore = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-unhook-restore-'));
    const homeRemove = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-unhook-remove-'));
    const homeGoOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-unhook-go-'));
    const silentLogger = { info() {}, warn() {} };

    try {
      // 1. Pre-existing config.json + pre-existing gateway.env + 2 orphaned leases
      const pathsR = configBackup.getBackupPaths(homeRestore);
      fs.mkdirSync(path.dirname(pathsR.configPath), { recursive: true });
      fs.mkdirSync(path.dirname(pathsR.gatewayEnvPath), { recursive: true });
      const origCfg = '{\n  "theme": "custom-before-install"\n}\n';
      const origEnv = '# Personal env\nexport MY_TOKEN="keep"\n';
      fs.writeFileSync(pathsR.configPath, origCfg, { mode: 0o600 });
      fs.writeFileSync(pathsR.gatewayEnvPath, origEnv, { mode: 0o600 });

      configBackup.applyGatewayConfig({
        homeDir: homeRestore,
        port: 8787,
        localSecret: 'sec-unhook-1',
        enableOtlpTelemetry: true,
        omitDefaultModelsWhenEmpty: true,
      });
      sessionLease.acquireSessionLease({
        homeDir: homeRestore,
        windowId: 'orphan-1',
        pid: 44441,
        ownsProxy: true,
        isPidAliveFn: () => true,
      });
      sessionLease.acquireSessionLease({
        homeDir: homeRestore,
        windowId: 'orphan-2',
        pid: 44442,
        ownsProxy: false,
        isPidAliveFn: () => true,
      });
      assert.equal(fs.existsSync(sessionLease.getLeaseDir(homeRestore)), true);

      const resRestore = uninstallHook.runUninstallHook({
        homeDir: homeRestore,
        logger: silentLogger,
      });
      assert.equal(resRestore.reverted, true);
      assert.equal(resRestore.skipped, false);
      assert.equal(resRestore.action, 'restored_exact');
      assert.equal(resRestore.clearedLeases, 2);
      assert.equal(resRestore.restoredGatewayEnv, true);
      assert.equal(resRestore.removedGatewayEnv, false);
      assert.equal(fs.readFileSync(pathsR.configPath, 'utf8'), origCfg);
      assert.equal(fs.readFileSync(pathsR.gatewayEnvPath, 'utf8'), origEnv);
      assert.equal(fs.existsSync(sessionLease.getLeaseDir(homeRestore)), false);

      // 2. Fresh install (no prior config.json / gateway.env) + orphaned lease -> removes both cleanly
      const pathsDel = configBackup.getBackupPaths(homeRemove);
      configBackup.applyGatewayConfig({
        homeDir: homeRemove,
        port: 8787,
        localSecret: 'sec-unhook-2',
        enableOtlpTelemetry: true,
        omitDefaultModelsWhenEmpty: true,
      });
      sessionLease.acquireSessionLease({
        homeDir: homeRemove,
        windowId: 'orphan-3',
        pid: 44443,
        ownsProxy: true,
        isPidAliveFn: () => true,
      });

      const resRemove = uninstallHook.runUninstallHook({
        homeDir: homeRemove,
        logger: silentLogger,
      });
      assert.equal(resRemove.reverted, true);
      assert.equal(resRemove.action, 'removed_created_config');
      assert.equal(resRemove.clearedLeases, 1);
      assert.equal(resRemove.removedGatewayEnv, true);
      assert.equal(resRemove.restoredGatewayEnv, false);
      assert.equal(fs.existsSync(pathsDel.configPath), false);
      assert.equal(fs.existsSync(pathsDel.gatewayEnvPath), false);
      assert.equal(fs.existsSync(sessionLease.getLeaseDir(homeRemove)), false);

      // 3. Go daemon metadata.json (no manifest.json) + orphaned VS Code lease -> clears lease, leaves Go config untouched
      const pathsGo = configBackup.getBackupPaths(homeGoOnly);
      fs.mkdirSync(path.dirname(pathsGo.configPath), { recursive: true });
      fs.mkdirSync(pathsGo.backupDir, { recursive: true });
      const goCfg = '{"gateway":{"enabled":true,"url":"http://127.0.0.1:8787","apiKey":"local-broker-managed"}}\n';
      fs.writeFileSync(pathsGo.configPath, goCfg, { mode: 0o600 });
      fs.writeFileSync(pathsGo.goMetadataPath, '{"version":1,"existedBefore":false}\n', { mode: 0o600 });
      sessionLease.acquireSessionLease({
        homeDir: homeGoOnly,
        windowId: 'orphan-go',
        pid: 44444,
        ownsProxy: false,
        isPidAliveFn: () => true,
      });

      const resGo = uninstallHook.runUninstallHook({
        homeDir: homeGoOnly,
        logger: silentLogger,
      });
      assert.equal(resGo.reverted, false);
      assert.equal(resGo.skipped, true);
      assert.equal(resGo.clearedLeases, 1);
      assert.equal(fs.readFileSync(pathsGo.configPath, 'utf8'), goCfg);
      assert.equal(fs.existsSync(sessionLease.getLeaseDir(homeGoOnly)), false);
    } finally {
      fs.rmSync(homeRestore, { recursive: true, force: true });
      fs.rmSync(homeRemove, { recursive: true, force: true });
      fs.rmSync(homeGoOnly, { recursive: true, force: true });
    }
  });

  // (e) Gateway-only model focus (omitDefaultModelsWhenEmpty)
  it('(e) applyGatewayConfig with omitDefaultModelsWhenEmpty: true omits hardcoded fallback models when empty and writes exact Gateway models when non-empty', () => {
    const homeEmpty = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-models-empty-'));
    const homePopulated = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vsx-models-exact-'));

    try {
      // 1. Empty allowedModels + omitDefaultModelsWhenEmpty: true -> NO hardcoded models block, NO AGY_LLM_GATEWAY_MODELS
      const resEmpty = configBackup.applyGatewayConfig({
        homeDir: homeEmpty,
        port: 18787,
        localSecret: 'sec-empty-models',
        allowedModels: [],
        enableOtlpTelemetry: true,
        omitDefaultModelsWhenEmpty: true,
      });
      const cfgEmpty = JSON.parse(fs.readFileSync(resEmpty.configPath, 'utf8'));
      assert.equal(cfgEmpty.gateway.enabled, true);
      assert.equal('models' in cfgEmpty, false, 'Empty allowedModels must omit hardcoded fallback models');
      const envEmpty = fs.readFileSync(resEmpty.gatewayEnvPath, 'utf8');
      assert.equal(envEmpty.includes('AGY_LLM_GATEWAY_MODELS='), false);
      assert.equal(envEmpty.includes('AGY_LLM_GATEWAY_TIER_'), false);

      // 2. Non-empty Gateway allowedModels -> writes exact Gateway models (with tier mapping, no leaked `tier` field)
      const resPop = configBackup.applyGatewayConfig({
        homeDir: homePopulated,
        port: 18787,
        localSecret: 'sec-exact-models',
        enableOtlpTelemetry: true,
        omitDefaultModelsWhenEmpty: true,
        allowedModels: [
          {
            modelId: 'gemini-3-5-flash-lite',
            displayName: 'Gemini 3.5 Flash Lite',
            provider: 'google',
            tier: 'flash_lite',
          },
          {
            modelId: 'claude-sonnet-4-5',
            displayName: 'Claude Sonnet 4.5',
            provider: 'anthropic',
            supportsThinking: true,
            tier: 'pro',
          },
          {
            modelId: 'gpt-5-2-codex',
            displayName: 'GPT-5.2 Codex',
            provider: 'openai',
            tier: 'frontier',
          },
        ],
      });
      const cfgPop = JSON.parse(fs.readFileSync(resPop.configPath, 'utf8'));
      const expectedPopIds = [
        'gemini-3-5-flash-lite',
        'claude-sonnet-4-5-low',
        'claude-sonnet-4-5-medium',
        'claude-sonnet-4-5-high',
        'claude-sonnet-4-5-max',
        'gpt-5-2-codex-low',
        'gpt-5-2-codex-medium',
        'gpt-5-2-codex-high',
        'gpt-5-2-codex-xhigh',
      ];
      assert.deepEqual(
        cfgPop.models.list.map((m) => m.modelId),
        expectedPopIds,
      );
      for (const entry of cfgPop.models.list) {
        assert.equal('tier' in entry, false, 'models.list entries must not leak internal tier field');
        assert.equal(
          'effortLevels' in entry,
          false,
          'models.list entries must not leak internal effortLevels field',
        );
        assert.equal(
          'baseModelId' in entry,
          false,
          'models.list entries must not leak internal baseModelId field',
        );
        assert.equal(
          'effort' in entry,
          false,
          'models.list entries must not leak internal effort field',
        );
      }
      assert.deepEqual(cfgPop.models.tiers.flashLite, ['gemini-3-5-flash-lite']);
      assert.deepEqual(cfgPop.models.tiers.pro, ['claude-sonnet-4-5-high', 'gpt-5-2-codex-high']);
      assert.equal(cfgPop.models.defaultModelId, 'claude-sonnet-4-5-high');

      const envPop = fs.readFileSync(resPop.gatewayEnvPath, 'utf8');
      assert.ok(
        envPop.includes(`export AGY_LLM_GATEWAY_MODELS='${expectedPopIds.join(',')}'`),
      );
      assert.ok(envPop.includes("export AGY_LLM_GATEWAY_TIER_FLASH_LITE='gemini-3-5-flash-lite'"));
      assert.ok(envPop.includes("export AGY_LLM_GATEWAY_TIER_PRO='claude-sonnet-4-5-high'"));
    } finally {
      fs.rmSync(homeEmpty, { recursive: true, force: true });
      fs.rmSync(homePopulated, { recursive: true, force: true });
    }
  });

  // (f) loopbackProxy.js GET /_agy_connect/verify-route & client routing counters
  it('(f) loopbackProxy GET /_agy_connect/verify-route enforces X-AGY-Local-Secret, signs DPoP GET /v1/models, returns model list + latency, and counts only real client traffic', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);
    let fakeNowMs = Date.parse('2026-12-26T06:00:00.000Z');
    const accessToken = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'verify');
    let verifyHits = 0;

    const stubGateway = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
          verifyHits += 1;
          assert.equal(req.headers['x-agy-local-secret'], undefined);
          assert.equal(req.headers.authorization, `Bearer ${accessToken}`);
          const verified = dpopCrypto.verifyDpopProofForTest(req.headers.dpop, {
            expectedMethod: 'GET',
            expectedUrl: `http://127.0.0.1:${stubPort}/v1/models`,
            expectedThumbprint: kp.jwkThumbprint,
            expectedAccessToken: accessToken,
            nowSec: Math.floor(fakeNowMs / 1000),
          });
          assert.equal(verified.payload.htm, 'GET');
          // Advance fake clock slightly to assert non-zero latency measurement
          fakeNowMs += 37;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'gemini-4-neon' },
                { id: 'claude-sonnet-4-5' },
                { id: 'gemini-4-hydrogen' },
              ],
            }),
          );
          return;
        }
        if (reqUrl.pathname === '/agy-otel/v1/logs') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ accepted: true }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: reqUrl.pathname }));
      });
    });

    await new Promise((resolve) => stubGateway.listen(0, '127.0.0.1', resolve));
    const stubPort = stubGateway.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-verify-route-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_verify_1',
      accessToken,
      accessTokenExpiresAt: fakeNowMs + 900_000,
      nowFn: () => fakeNowMs,
    });

    const { port: proxyPort } = await proxy.start();
    try {
      // 1. Missing / wrong X-AGY-Local-Secret rejected with 403; non-GET rejected with 405
      const noSecret = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/verify-route',
      });
      assert.equal(noSecret.statusCode, 403);

      const wrongSecret = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/verify-route',
        headers: { 'X-AGY-Local-Secret': 'wrong-secret' },
      });
      assert.equal(wrongSecret.statusCode, 403);

      const wrongMethod = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/_agy_connect/verify-route',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(wrongMethod.statusCode, 405);

      // 2. Valid GET /_agy_connect/verify-route sends DPoP-signed GET /v1/models and returns structured payload
      const verifiedRes = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/verify-route',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(verifiedRes.statusCode, 200);
      assert.equal(verifiedRes.json.ok, true);
      assert.equal(verifiedRes.json.modelCount, 3);
      assert.deepEqual(verifiedRes.json.modelIds, [
        'claude-sonnet-4-5',
        'gemini-4-hydrogen',
        'gemini-4-neon',
      ]);
      assert.equal(verifiedRes.json.latencyMs, 37);
      assert.equal(verifiedRes.json.gatewayUrl, `http://127.0.0.1:${stubPort}`);
      assert.equal(verifyHits, 1);

      // 3. Control endpoints (/healthz, /_agy_connect/health, /_agy_connect/verify-route) and OTLP MUST NOT increment routedClientRequests
      await rawHttpRequest({ port: proxyPort, method: 'GET', path: '/healthz' });
      await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1/logs',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { resourceLogs: [] },
      });
      const healthBefore = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/health',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(healthBefore.statusCode, 200);
      assert.equal(healthBefore.json.routedClientRequests, 0);
      assert.equal(healthBefore.json.lastClientRequestAt, null);
      assert.equal(healthBefore.json.lastVerifiedRoute.ok, true);
      assert.equal(healthBefore.json.lastVerifiedRoute.modelCount, 3);

      // 4. Real client discovery & inference requests DO increment routedClientRequests & record metadata
      fakeNowMs += 1000;
      const clientModels = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/v1/models',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'User-Agent': 'antigravity-hub/2.0',
        },
      });
      assert.equal(clientModels.statusCode, 200);

      fakeNowMs += 1000;
      const clientInfer = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'User-Agent': 'antigravity-hub/2.0',
        },
        body: { contents: [] },
      });
      assert.equal(clientInfer.statusCode, 200);

      const healthAfter = await rawHttpRequest({
        port: proxyPort,
        method: 'GET',
        path: '/_agy_connect/health',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(healthAfter.statusCode, 200);
      assert.equal(healthAfter.json.routedClientRequests, 2);
      assert.equal(healthAfter.json.lastClientRequestAt, new Date(fakeNowMs).toISOString());
      assert.equal(
        healthAfter.json.lastClientPath,
        '/v1beta/models/gemini-4-hydrogen:generateContent',
      );
      assert.equal(healthAfter.json.lastClientUserAgent, 'antigravity-hub/2.0');

      // Also verify GenAI `{ models: [{ name: "models/..." }] }` extraction helper
      assert.deepEqual(
        loopbackProxy.extractModelIdsFromResponse({
          models: [
            { name: 'models/gemini-4-neon' },
            { name: 'models/gemini-4-hydrogen' },
            { modelId: 'claude-sonnet-4-5' },
          ],
        }),
        ['claude-sonnet-4-5', 'gemini-4-hydrogen', 'gemini-4-neon'],
      );
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubGateway.close(resolve));
    }
  });

  // (g) usageWebview.js Gateway Routing status states, strict nonce CSP & XSS escaping
  it('(g) usageWebview renders all Gateway Routing states (active, restarting, reload_needed, extension_missing) with strict nonce CSP and XSS escaping', () => {
    const baseSnap = {
      ok: true,
      source: 'local_only',
      cloud: null,
      localSession: {
        startedAt: '2026-12-26T00:00:00Z',
        requestCount: 2,
        totalTokens: 1200,
        inputTokens: 700,
        cachedInputTokens: 100,
        outputTokens: 400,
        thinkingTokens: 0,
        estimatedSpendUsd: 0.002,
        liveTokensPerSec: 55,
        recentCalls: [],
      },
      lastCloudSyncAt: null,
      lastCloudError: null,
      stale: false,
    };

    const assertStrictNonceCsp = (html, nonce) => {
      assert.ok(
        html.includes(
          `content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`,
        ),
        'Must enforce strict nonce-only CSP header',
      );
      assert.equal(/\sstyle\s*=/i.test(html), false, 'Must not contain inline style= attributes');
      assert.equal(
        /<[a-z][^>]*\son[a-z]+\s*=\s*["']/i.test(html),
        false,
        'Must not contain inline on*= event handlers',
      );
    };

    // 1. active state (quiet header live pill, full routing controls in Connection tab, NO top alert banner)
    const activeNonce = 'RoutingActiveNonce1';
    const activeHtml = usageWebview.renderUsageWebviewHtml(baseSnap, {
      nonce: activeNonce,
      state: {
        connected: true,
        routing: {
          status: 'active',
          targetLabel: 'Google Antigravity (VS Code)',
          modelCount: 4,
          latencyMs: 142,
        },
      },
    });
    assertStrictNonceCsp(activeHtml, activeNonce);
    assert.ok(activeHtml.includes('Live · 4 models'));
    assert.equal(
      activeHtml.includes('aria-label="Gateway routing action required"'),
      false,
      'Healthy routing must stay collapsed in the header live pill with no top action banner',
    );
    assert.ok(activeHtml.includes('Gateway routing'));
    assert.ok(activeHtml.includes('mv-scene-topology'));
    assert.ok(activeHtml.includes('Google Antigravity (VS Code)'));
    assert.ok(activeHtml.includes('dot-live'));
    assert.ok(activeHtml.includes('Gateway routing active'));
    assert.ok(activeHtml.includes('4 models'));
    assert.ok(activeHtml.includes('142ms'));
    assert.ok(activeHtml.includes('data-action="verifyRoute"'));
    assert.ok(activeHtml.includes('data-action="restartAntigravity"'));
    assert.ok(
      activeHtml.includes(
        'Disconnecting or uninstalling restores your default models automatically.',
      ),
    );

    // 2. restarting state (auto-expands top attention banner with spinner)
    const restartingNonce = 'RoutingRestartNonce2';
    const restartingHtml = usageWebview.renderUsageWebviewHtml(baseSnap, {
      nonce: restartingNonce,
      state: {
        connected: true,
        routing: {
          status: 'restarting',
          targetLabel: 'Google Antigravity (VS Code)',
        },
      },
    });
    assertStrictNonceCsp(restartingHtml, restartingNonce);
    assert.ok(restartingHtml.includes('spinner-dot'));
    assert.ok(restartingHtml.includes('Restarting Antigravity…'));
    assert.ok(restartingHtml.includes('aria-label="Gateway routing status"'));

    // 3. reload_needed state (standalone Antigravity IDE — auto-expands top action banner)
    const reloadNonce = 'RoutingReloadNonce3';
    const reloadHtml = usageWebview.renderUsageWebviewHtml(baseSnap, {
      nonce: reloadNonce,
      state: {
        connected: true,
        routing: {
          status: 'reload_needed',
          reloadRecommended: true,
          restartedVia: 'reloadWindow',
          targetLabel: 'Antigravity IDE',
          modelCount: 3,
          latencyMs: 95,
        },
      },
    });
    assertStrictNonceCsp(reloadHtml, reloadNonce);
    assert.ok(reloadHtml.includes('aria-label="Gateway routing action required"'));
    assert.ok(reloadHtml.includes('Antigravity IDE'));
    assert.ok(reloadHtml.includes('Restart to load gateway models'));
    assert.ok(reloadHtml.includes('data-action="restartAntigravity"'));
    assert.ok(reloadHtml.includes('Reload window'));
    assert.equal(/Live|You're connected|Gateway routing active/.test(reloadHtml), false);
    assert.ok(reloadHtml.includes('3 models verified'));
    assert.ok(reloadHtml.includes('95ms'));

    // 4. extension_missing state (plain VS Code — auto-expands top action banner)
    const missingNonce = 'RoutingMissingNonce4';
    const missingHtml = usageWebview.renderUsageWebviewHtml(baseSnap, {
      nonce: missingNonce,
      state: {
        connected: true,
        routing: {
          status: 'extension_missing',
          extensionMissing: true,
          targetLabel: 'VS Code (agy CLI)',
        },
      },
    });
    assertStrictNonceCsp(missingHtml, missingNonce);
    assert.ok(missingHtml.includes('aria-label="Gateway routing action required"'));
    assert.ok(missingHtml.includes('VS Code (agy CLI)'));
    assert.ok(missingHtml.includes('Install Google Antigravity to chat in VS Code'));
    assert.ok(missingHtml.includes('data-action="installAntigravity"'));
    assert.ok(missingHtml.includes('Install Antigravity'));

    // 5. XSS escaping on untrusted targetLabel & lastError
    const xssNonce = 'RoutingXssNonce5';
    const xssHtml = usageWebview.renderUsageWebviewHtml(baseSnap, {
      nonce: xssNonce,
      state: {
        connected: true,
        routing: {
          status: 'error',
          targetLabel: '<img src=x onerror=alert(1)>',
          lastError: 'bad gateway"><script>alert(2)</script>',
        },
      },
    });
    assertStrictNonceCsp(xssHtml, xssNonce);
    assert.ok(xssHtml.includes('aria-label="Gateway routing error"'));
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.equal(xssHtml.includes('<script>alert(2)'), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(xssHtml.includes('bad gateway&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;'));
  });

  // -------------------------------------------------------------------------
  // Antigravity reads its settings once, when its server starts. The mock has no
  // antigravity.restartServer here, like the published Antigravity versions.
  // -------------------------------------------------------------------------
  const HOST_RESTART = 'workbench.action.restartExtensionHost';
  const SERVER_RESTART = 'antigravity.restartServer';
  const RELOAD = 'workbench.action.reloadWindow';
  const USER_CONFIG = '{\n  "theme": "my-own",\n  "models": { "defaultModelId": "mine" }\n}\n';
  const HYDROGEN = {
    modelId: 'gemini-4-hydrogen',
    displayName: 'Gemini 4 Hydrogen',
    provider: 'google',
  };
  const SONNET = {
    modelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
    provider: 'anthropic',
  };

  async function waitUntil(check, what, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail(`Timed out waiting for: ${what}`);
  }

  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** One user on one computer: a temporary home and the storage all windows share. */
  async function withComputer(options, fn) {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-restart-'));
    const paths = configBackup.getBackupPaths(homeDir);
    fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
    fs.writeFileSync(paths.configPath, USER_CONFIG, { mode: 0o600 });
    const stub = await startLocalGatewayStub({ modelIds: ['gemini-4-hydrogen'], ...options });
    const keys = dpopCrypto.generateDeviceKeypair();
    const secrets = new Map();
    const globalState = new Map();
    const localPort = await allocateFreeLocalPort();
    const windows = [];

    const pc = {
      homeDir,
      paths,
      stub,
      secrets,
      globalState,
      localPort,
      userConfigIsBack: () => fs.readFileSync(paths.configPath, 'utf8') === USER_CONFIG,
      session: () => configBackup.readConfiguredGatewayInfo({ homeDir }),
      isGateway: () => {
        const info = configBackup.readConfiguredGatewayInfo({ homeDir });
        return Boolean(info && info.localSecret);
      },
      leases: () => sessionLease.pruneDeadLeases({ homeDir }),
      window(windowId, windowOptions = {}) {
        const win = loadRoutingExtensionInstance({
          localPort,
          sharedSecretMap: secrets,
          sharedGlobalStateMap: globalState,
          ...windowOptions,
        });
        windows.push(win);
        win.open = (activateOptions = {}) => {
          win.opening = win.ext.activate(win.mockContext, {
            homeDir,
            windowId,
            // This test process is older than the "extension host" it plays
            hostStartedAt: Date.now(),
            backgroundVerifyDelayMs: 60_000,
            siblingWatchIntervalMs: 60_000,
            routingWatchIntervalMs: 20,
            ...activateOptions,
          });
          return win.opening;
        };
        win.signIn = (enrolled = {}) =>
          win.ext.finalizeEnrolledCredentials(
            win.mockContext,
            {
              deviceId: 'dev-restart-1',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'restart'),
              refreshToken: 'rt_restart_1',
              expiresIn: 900,
              brokerUrl: stub.brokerUrl,
              gatewayUrl: stub.baseUrl,
              userEmail: 'dev@example.com',
              teamName: 'Platform',
              allowedModels: [HYDROGEN],
              ...enrolled,
            },
            keys,
            { homeDir },
          );
        win.signOut = () => win.ext.handleRevert(win.mockContext, { homeDir, skipConfirm: true });
        win.saveProfile = (name, deviceId) =>
          win.ext.saveProfileCredentials(
            win.mockContext,
            name,
            {
              ...keys,
              deviceId,
              refreshToken: `rt_${deviceId}`,
              brokerUrl: stub.brokerUrl,
              gatewayUrl: stub.baseUrl,
              userEmail: `${name}@example.com`,
            },
            { setActive: false },
          );
        return win;
      },
      /** A window whose extension host really goes away when VS Code restarts or reloads it. */
      restartableWindow(windowId, windowOptions = {}) {
        let gone = false;
        const win = pc.window(windowId, {
          ...windowOptions,
          onCommand: async (id) => {
            if (id !== HOST_RESTART && id !== RELOAD) return undefined;
            await win.ext.deactivate();
            gone = true;
            return new Promise(() => {});
          },
        });
        win.shutDown = () => waitUntil(() => gone, 'the extension host to restart');
        return win;
      },
    };
    try {
      await fn(pc);
    } finally {
      // A failed assertion must not close a window that is still starting: its proxy would stay open
      await Promise.allSettled(windows.map((win) => win.opening));
      for (const win of windows) await win.dispose().catch(() => {});
      await stub.close();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  }

  const assertNotLive = (win) => {
    assert.notEqual(win.ext.getRoutingState().status, 'active');
    assert.equal(/Connected/.test(win.statusBar.text), false, win.statusBar.text);
    assert.equal(/Live|You're connected|Gateway routing active/.test(win.renderView()), false);
    assert.equal(
      win.infoMessages.some((m) => /Connected as/.test(m.msg)),
      false,
    );
  };
  const assertLive = (win) => {
    assert.equal(win.ext.getRoutingState().status, 'active');
    assert.equal(win.statusBar.text, '$(shield) AI Gateway: Connected');
    assert.ok(win.renderView().includes('Live'));
  };

  it('package.json: starts for every event that starts Antigravity', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
    for (const event of [
      'onStartupFinished',
      'onView:antigravity.panel',
      'onCustomEditor:antigravity.artifactEditor',
      'onWebviewPanel:antigravity.editor',
    ]) {
      assert.ok(pkg.activationEvents.includes(event), event);
    }
  });

  it('bridge: without antigravity.restartServer it restarts the extension host, or asks, and never claims a restart that did not happen', async () => {
    const executed = [];
    const prompts = [];
    let fail = false;
    let undone = 0;
    let commands = [];
    const vscodeApi = {
      extensions: {
        getExtension: () => ({
          isActive: false,
          packageJSON: { contributes: { commands: [{ command: 'antigravity.reconnect' }] } },
        }),
      },
      commands: {
        getCommands: async () => commands,
        executeCommand: async (id) => {
          executed.push(id);
          if (fail) throw new Error('cannot restart');
        },
      },
      env: { uriScheme: 'vscode', appName: 'Visual Studio Code' },
      window: {
        showInformationMessage: async (msg, button) => {
          prompts.push({ msg, button });
          return undefined;
        },
      },
    };
    const bridge = antigravityBridge.createAntigravityBridge({
      beforeWindowRestart: () => () => {
        undone += 1;
      },
    });

    // Not started: its server will read the current settings by itself
    const early = await bridge.syncRouting(vscodeApi, { allowHostRestart: true });
    assert.equal(early.upToDate, true);
    assert.equal(early.runtime.hasAntigravityStarted, false);
    assert.deepEqual([executed, prompts], [[], []]);

    // A registered command means it has started
    commands = ['antigravity.reconnect'];
    const asked = await bridge.syncRouting(vscodeApi, {});
    await pause(0);
    assert.equal(asked.reloadRecommended, true);
    assert.equal(asked.restarted, false);
    assert.deepEqual(executed, []);
    assert.deepEqual(prompts, [
      {
        msg: 'Restart extensions to load your gateway models in Antigravity.',
        button: 'Restart Extensions',
      },
    ]);

    // A restart ends this extension host, so a command that returns was refused
    const refused = await bridge.syncRouting(vscodeApi, { allowHostRestart: true });
    assert.equal(refused.reloadRecommended, true);
    assert.equal(refused.restarted, false);
    assert.deepEqual(executed, [HOST_RESTART]);
    assert.equal(undone, 1);

    fail = true;
    const failed = await bridge.syncRouting(vscodeApi, { allowHostRestart: true });
    assert.equal(failed.reloadRecommended, true);
    assert.equal(failed.error, 'cannot restart');
    assert.equal(undone, 2);

    // With its own restart command only Antigravity restarts
    fail = false;
    executed.length = 0;
    commands = ['antigravity.reconnect', SERVER_RESTART];
    const server = await bridge.syncRouting(vscodeApi, { allowHostRestart: true, force: true });
    assert.equal(server.restarted, true);
    assert.deepEqual(executed, [SERVER_RESTART]);

    // A failed server restart leaves the old settings loaded
    fail = true;
    const serverFailed = await bridge.syncRouting(vscodeApi, { force: true });
    assert.equal(serverFailed.restarted, false);
    assert.equal(serverFailed.reloadRecommended, true);
  });

  it('sign-in restarts the extensions once, keeps config, port and key through it, and only then says Connected; a normal close restores the user config', async () => {
    await withComputer({}, async (pc) => {
      const before = pc.restartableWindow('w');
      await before.open();
      void before.signIn();
      await before.shutDown();

      assert.equal(before.count(HOST_RESTART), 1);
      assert.equal(before.infoMessages.some((m) => /Connected as/.test(m.msg)), false);
      const session = pc.session();
      assert.ok(session && session.localSecret, 'deactivate() must keep the gateway settings');

      const after = pc.window('w');
      await after.open();
      assert.deepEqual(pc.session(), session, 'Antigravity must find the same port and key');
      assert.equal(after.ext.getActiveLocalSecret(), session.localSecret);
      assert.equal(after.count(HOST_RESTART), 0, 'no restart loop');
      assert.equal(after.prompts().length, 0);
      assertLive(after);
      assert.equal(after.infoMessages.filter((m) => /Connected as dev@example\.com/.test(m.msg)).length, 1);

      // The key is only ever in config.json and gateway.env
      const stored = JSON.stringify([[...pc.secrets], [...pc.globalState]]);
      assert.equal(stored.includes(session.localSecret), false);
      const logged = [...before.outputLines, ...after.outputLines].join('\n');
      assert.equal(logged.includes(session.localSecret), false);

      await after.dispose();
      assert.ok(pc.userConfigIsBack());
      assert.equal(fs.readdirSync(pc.paths.antigravityConfigDir).some((f) => /routing/.test(f)), false);

      const next = pc.window('next');
      await next.open();
      assert.notEqual(pc.session().localSecret, session.localSecret, 'a new session has a new key');
      assert.equal(next.infoMessages.some((m) => /Connected as/.test(m.msg)), false);
    });
  });

  it('a restart that fails or is cancelled stays pending, and closing the window then still restores the user config', async () => {
    for (const outcome of ['fails', 'is cancelled']) {
      await withComputer({}, async (pc) => {
        const win = pc.window('w', {
          onCommand: (id) => {
            if (id === HOST_RESTART && outcome === 'fails') throw new Error('nope');
          },
        });
        await win.open();
        await win.signIn();
        assertNotLive(win);
        assert.equal(win.statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load models');
        await win.dispose();
        assert.ok(pc.userConfigIsBack(), outcome);
      });
    }
  });

  it('activate() writes the gateway settings before its first await and puts the original file back when the user is signed out', async () => {
    await withComputer({}, async (pc) => {
      const first = pc.window('first', { antigravityStarted: false });
      await first.open();
      await first.signIn();
      assertLive(first);
      assert.equal(first.count(HOST_RESTART), 0, 'Antigravity had not started, so nothing to restart');
      await first.dispose();
      assert.ok(pc.userConfigIsBack());

      const second = pc.window('second', { antigravityStarted: 'starting' });
      const opening = second.open();
      assert.ok(pc.isGateway(), 'must be written synchronously');
      const early = fs.readFileSync(pc.paths.configPath, 'utf8');
      assert.ok(early.includes('gemini-4-hydrogen'));
      await opening;
      assert.deepEqual(pc.session(), configBackup.readConfiguredGatewayInfo({ homeDir: pc.homeDir }));
      assert.equal(JSON.parse(early).gateway.url, pc.session().url);
      assert.equal(second.prompts().length, 0, 'Antigravity started with us and read the new file');
      assertLive(second);
      await second.dispose();

      // Signed out behind our back
      const saved = new Map(pc.secrets);
      pc.secrets.clear();
      const third = pc.window('third');
      const openingThird = third.open();
      assert.ok(pc.isGateway());
      await openingThird;
      assert.ok(pc.userConfigIsBack());
      assert.equal(pc.leases().length, 0);
      assert.equal(third.prompts().length, 0);
      await third.dispose();
      const fourth = pc.window('fourth');
      const openingFourth = fourth.open();
      assert.ok(pc.userConfigIsBack(), 'the signed-in flag is cleared');
      await openingFourth;

      // The credential store cannot be read
      for (const [key, value] of saved) pc.secrets.set(key, value);
      pc.globalState.set(fourth.ext.SAVED_SESSION_STATE_KEY, { profile: 'default' });
      const fifth = pc.window('fifth');
      fifth.mockContext.secrets.get = async () => {
        throw new Error('locked');
      };
      await fifth.open();
      assert.ok(pc.userConfigIsBack());
      assert.equal(pc.leases().length, 0);
    });
  });

  it('startup only asks when Antigravity was running first: one prompt, a working button in the status bar and usage view', async () => {
    await withComputer({}, async (pc) => {
      const seed = pc.window('seed', { antigravityStarted: false });
      await seed.open();
      await seed.signIn();
      await seed.dispose();

      const win = pc.window('w');
      await win.open();
      await pause(80);
      assert.equal(win.count(HOST_RESTART), 0);
      assert.equal(win.prompts().length, 1);
      assertNotLive(win);
      assert.equal(win.statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load models');
      assert.equal(win.statusBar.command, 'agyConnect.restartAntigravity');
      const html = win.renderView();
      assert.ok(html.includes('Restart to load gateway models'));
      assert.ok(html.includes('data-action="restartAntigravity"'));

      // A working gateway does not hide the pending restart
      await win.ext.handleVerifyRoute(win.mockContext, { silent: true });
      assertNotLive(win);

      await win.registeredCommands.get(win.statusBar.command)();
      assert.equal(win.count(HOST_RESTART), 1);
    });
  });

  it('asks instead of restarting during a debug session or with autoRestartAntigravity off', async () => {
    for (const windowOptions of [
      { debugSession: { id: 'debug-1' } },
      { autoRestartAntigravity: false },
      { autoRestartAntigravity: false, hasRestartCommand: true },
    ]) {
      await withComputer({}, async (pc) => {
        let accept;
        const win = pc.window('w', {
          ...windowOptions,
          onPrompt: (_msg, [button]) =>
            /^Restart/.test(button || '')
              ? new Promise((resolve) => {
                  accept = () => resolve(button);
                })
              : undefined,
        });
        await win.open();
        await win.signIn();
        const command = windowOptions.hasRestartCommand ? SERVER_RESTART : HOST_RESTART;
        assert.equal(win.count(command), 0);
        assert.equal(win.prompts().length, 1);
        assertNotLive(win);
        accept();
        await waitUntil(() => win.count(command) === 1, 'restart after the click');
        if (windowOptions.hasRestartCommand) {
          await waitUntil(() => win.ext.getRoutingState().status === 'active', 'active');
        }
      });
    }
  });

  it('other windows notice sign-in and sign-out, ask once per change, never restart by themselves, and share one port and key', async () => {
    for (const hasRestartCommand of [false, true]) {
      await withComputer({}, async (pc) => {
        const a = pc.window('a', { antigravityStarted: false });
        const b = pc.window('b', { hasRestartCommand });
        await a.open();
        await b.open();
        await a.signIn();
        const session = pc.session();

        await waitUntil(() => b.prompts().length > 0, 'window b asks');
        await pause(100);
        assert.equal(b.prompts().length, 1, 'one prompt per change');
        assert.equal(b.count(HOST_RESTART) + b.count(SERVER_RESTART), 0);
        assert.equal(b.ext.isExtensionConnected(), true);
        assertNotLive(b);
        assert.deepEqual(pc.session(), session);
        assert.equal(b.ext.getActiveLocalSecret(), session.localSecret);
        assert.deepEqual(pc.leases().map((l) => l.ownsProxy).sort(), [false, true]);

        // Signing out before b restarted: b still runs the user's own settings, nothing to do
        await a.signOut();
        await waitUntil(() => !b.ext.isExtensionConnected(), 'window b signs out');
        await waitUntil(() => !b.ext.getRoutingState().reloadRecommended, 'nothing pending');
        assert.equal(b.prompts().length, 1);
        assert.ok(pc.userConfigIsBack());
        assert.equal(pc.leases().length, 0);
      });
    }
  });

  it('a window running on gateway settings is asked to restart when another one signs out', async () => {
    await withComputer({}, async (pc) => {
      const a = pc.window('a', { antigravityStarted: false });
      await a.open();
      await a.signIn();
      const b = pc.window('b', { antigravityStarted: 'starting' });
      await b.open();
      assertLive(b);

      await a.signOut();
      await waitUntil(() => b.prompts().length > 0, 'window b asks');
      await pause(100);
      assert.equal(b.prompts().length, 1);
      assert.match(b.prompts()[0].msg, /go back to your own Antigravity models/);
      assert.equal(b.statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load your own models');
      assert.equal(b.count(HOST_RESTART), 0);
      assert.ok(pc.userConfigIsBack());
    });
  });

  it('taking over the proxy uses the current refresh token and keeps port and key', async () => {
    await withComputer({ detectTokenReuse: true, tokenTtlSec: 1 }, async (pc) => {
      const a = pc.window('a', { antigravityStarted: false });
      await a.open();
      await a.signIn({ accessToken: null });
      const b = pc.window('b', { antigravityStarted: 'starting' });
      await b.open({ siblingWatchIntervalMs: 30 });
      const session = pc.session();
      const tokensAtOpen = pc.stub.getTokenHits();
      await a.ext.handleVerifyRoute(a.mockContext, { silent: true });
      const tokensUsed = pc.stub.getTokenHits();
      assert.ok(tokensUsed > tokensAtOpen, 'the first window has used up the token b knows');

      await a.dispose();
      await waitUntil(() => pc.leases().some((l) => l.windowId === 'b' && l.ownsProxy), 'takeover');
      await b.ext.handleVerifyRoute(b.mockContext, { silent: true });
      assert.ok(pc.stub.getTokenHits() > tokensUsed, 'the new owner has refreshed');
      await pause(60);

      assert.equal(b.ext.isExtensionConnected(), true);
      assert.equal(b.ext.getLastAuthError(), null);
      assert.deepEqual(pc.session(), session);
      assert.equal(b.prompts().length, 0);
      assertLive(b);
      await b.dispose();
      assert.ok(pc.userConfigIsBack(), 'the last window restores the user config');
    });
  });

  it('a profile switch restarts Antigravity only when its settings changed', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open();
      await win.signIn();
      assert.equal(win.count(SERVER_RESTART), 1);
      const session = pc.session();
      await win.saveProfile('same', 'dev-same');
      await win.saveProfile('other', 'dev-other');
      await win.ext.saveCachedAllowedModels(win.mockContext, [HYDROGEN], 'same');
      await win.ext.saveCachedAllowedModels(win.mockContext, [SONNET], 'other');

      await win.ext.switchProfile(win.mockContext, 'same');
      assert.equal(win.count(SERVER_RESTART), 1, 'same models, port and key');
      assertLive(win);
      await win.ext.switchProfile(win.mockContext, 'other');
      assert.equal(win.count(SERVER_RESTART), 2);
      assert.deepEqual(pc.session(), session);

      // A profile without a sign-in goes back to the user's own settings
      await win.ext.switchProfile(win.mockContext, 'empty');
      assert.ok(pc.userConfigIsBack());
      assert.equal(win.count(SERVER_RESTART), 3);
      assert.equal(win.statusBar.text, '$(shield) AI Gateway: Not Connected');
    });
  });

  it('a profile switch in one window moves the shared proxy of another window to the new account on the same port and key', async () => {
    await withComputer({}, async (pc) => {
      const owner = pc.window('owner', { antigravityStarted: false });
      await owner.open();
      await owner.signIn();
      const session = pc.session();
      const other = pc.window('other', { antigravityStarted: 'starting' });
      await other.open();
      await other.saveProfile('work', 'dev-work');

      await other.ext.switchProfile(other.mockContext, 'work');
      const port = Number(new URL(session.url).port);
      const health = await other.ext.probeLocalHealth(port);
      assert.equal(health.data.deviceId, 'dev-work');
      assert.deepEqual(pc.session(), session);
      assert.deepEqual(
        pc.leases().filter((l) => l.ownsProxy).map((l) => l.windowId),
        ['owner'],
      );
      const store = await other.ext.loadProfileStore(other.mockContext);
      assert.equal(store.activeProfile, 'work');
      assert.equal(store.profiles.work.deviceId, 'dev-work');
      assert.equal(store.profiles.default.deviceId, 'dev-restart-1');
    });
  });

  it('two windows starting together end on one port and key, also when the port is taken', async () => {
    for (const portTaken of [false, true]) {
      await withComputer({}, async (pc) => {
        const seed = pc.window('seed', { antigravityStarted: false });
        await seed.open();
        await seed.signIn();
        await seed.dispose();

        const squatter = http.createServer((_req, res) => res.end('another app'));
        if (portTaken) {
          await new Promise((resolve) => squatter.listen(pc.localPort, '127.0.0.1', resolve));
        }
        try {
          const a = pc.window('a', { antigravityStarted: false });
          const b = pc.window('b', { antigravityStarted: false });
          await Promise.all([a.open(), b.open()]);
          const session = pc.session();
          const port = Number(new URL(session.url).port);
          assert.equal(port === pc.localPort, !portTaken);
          for (const win of [a, b]) {
            assert.equal(win.ext.getActiveLocalSecret(), session.localSecret);
          }
          assert.deepEqual(pc.leases().map((l) => l.port), [port, port]);
          assert.equal(pc.leases().filter((l) => l.ownsProxy).length, 1);
          assert.equal((await a.ext.probeLocalHealth(port)).healthy, true);
          await a.dispose();
          await b.dispose();
          assert.ok(pc.userConfigIsBack());
        } finally {
          if (portTaken) {
            squatter.closeAllConnections();
            await new Promise((resolve) => squatter.close(resolve));
          }
        }
      });
    }
  });

  it('a lock left by a crash does not hold up the start', async () => {
    await withComputer({}, async (pc) => {
      const seed = pc.window('seed', { antigravityStarted: false });
      await seed.open();
      await seed.signIn();
      await seed.dispose();
      const lock = path.join(pc.paths.antigravityConfigDir, 'vscode-routing.lock');

      for (const ageMs of [60_000, 0]) {
        fs.writeFileSync(lock, '');
        const at = new Date(Date.now() - ageMs);
        fs.utimesSync(lock, at, at);
        const win = pc.window(`w${ageMs}`, { antigravityStarted: false });
        const opening = win.open();
        if (ageMs === 60_000) {
          // A stale crash lock is broken immediately so startup proceeds
          assert.ok(pc.isGateway());
          assert.equal(fs.existsSync(lock), false);
          await opening;
          await win.dispose();
          assert.ok(pc.userConfigIsBack());
        } else {
          // CLI-22: a fresh active lock fails closed instead of mutating config.json unlocked
          assert.equal(pc.isGateway(), false);
          assert.equal(fs.existsSync(lock), true);
          fs.rmSync(lock, { force: true });
          await opening.catch(() => {});
          await win.dispose();
        }
      }
    });
  });

  it('leaves settings of the agy-connect CLI alone, also while signed in here', async () => {
    await withComputer({}, async (pc) => {
      const seed = pc.window('seed', { antigravityStarted: false });
      await seed.open();
      await seed.signIn();
      await seed.dispose();

      const daemon = http.createServer((req, res) => {
        writeHmacHealth(req, res, 'cli-key', {
          ok: true,
          mode: 'standalone_daemon',
          deviceId: 'dev-cli',
        });
      });
      await new Promise((resolve) => daemon.listen(0, '127.0.0.1', resolve));
      try {
        const cliConfig = JSON.stringify({
          gateway: {
            enabled: true,
            url: `http://127.0.0.1:${daemon.address().port}`,
            apiKey: 'local-broker-managed',
            headers: { 'X-AGY-Local-Secret': 'cli-key' },
          },
        });
        fs.writeFileSync(pc.paths.configPath, cliConfig);
        fs.mkdirSync(pc.paths.backupDir, { recursive: true });
        fs.writeFileSync(pc.paths.goMetadataPath, '{"version":1,"existedBefore":false}');

        const win = pc.window('w');
        const opening = win.open();
        assert.equal(fs.readFileSync(pc.paths.configPath, 'utf8'), cliConfig);
        await opening;
        await pause(60);
        assert.equal(fs.readFileSync(pc.paths.configPath, 'utf8'), cliConfig);
        assert.equal(win.prompts().length, 0);
        await win.dispose();
        assert.equal(fs.readFileSync(pc.paths.configPath, 'utf8'), cliConfig);
      } finally {
        daemon.closeAllConnections();
        await new Promise((resolve) => daemon.close(resolve));
      }
    });
  });

  it('says that no models are enabled instead of Live or native', async () => {
    await withComputer({ modelIds: [] }, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open();
      await win.signIn({ allowedModels: [] });
      const html = win.renderView();
      assert.ok(html.includes('No models are enabled for your team yet'));
      assert.equal(/Live|native|You're connected|Gateway routing active/.test(html), false);
      assert.equal(win.statusBar.text, '$(info) AI Gateway: No models enabled yet');
      assert.ok(win.infoMessages.some((m) => /No models are enabled for your team yet/.test(m.msg)));
      await win.ext.handleVerifyRoute(win.mockContext);
      assert.equal(win.infoMessages.at(-1).msg, 'No models are enabled for your team yet.');
    });
  });

  it('writes the live model list before the restart when the broker sent none', async () => {
    await withComputer({}, async (pc) => {
      let modelsAtRestart = null;
      const win = pc.window('w', {
        hasRestartCommand: true,
        onCommand: (id) => {
          if (id === SERVER_RESTART) {
            modelsAtRestart = JSON.parse(fs.readFileSync(pc.paths.configPath, 'utf8')).models;
          }
        },
      });
      await win.open();
      await win.signIn({ allowedModels: undefined });
      assert.ok(modelsAtRestart.list.some((m) => m.modelId.startsWith('gemini-4-hydrogen')));
      await pause(80);
      assert.equal(win.count(SERVER_RESTART), 1);
      assert.equal(win.prompts().length, 0);
    });
  });

  it('a changed model list asks for one restart', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open();
      await win.signIn();
      assertLive(win);
      configBackup.syncAllowedModelsConfig({ homeDir: pc.homeDir, allowedModels: [HYDROGEN, SONNET] });
      await waitUntil(() => win.prompts().length > 0, 'prompt');
      await pause(100);
      assert.equal(win.prompts().length, 1);
      assert.equal(win.count(SERVER_RESTART), 1, 'only the sign-in restarted it');
      assertNotLive({ ...win, infoMessages: [] });
    });
  });

  it('first launch after an update from 1.2.2: signed in without the new saved values', async () => {
    await withComputer({}, async (pc) => {
      const old = pc.window('old', { antigravityStarted: false });
      await old.open();
      await old.signIn();
      await old.dispose();
      pc.globalState.delete(old.ext.SAVED_SESSION_STATE_KEY);

      const win = pc.window('new', { antigravityStarted: 'starting' });
      const opening = win.open();
      assert.ok(pc.isGateway(), 'the saved model list shows that the user is signed in');
      await opening;
      assertLive(win);
      assert.equal(win.prompts().length, 0);
      await win.dispose();

      // 1.2.2 still open in another window: its settings carry no change time
      configBackup.applyGatewayConfig({
        homeDir: pc.homeDir,
        port: pc.localPort,
        localSecret: 'a'.repeat(64),
        allowedModels: [HYDROGEN],
      });
      fs.rmSync(path.join(pc.paths.antigravityConfigDir, 'vscode-routing.json'));
      sessionLease.acquireSessionLease({ homeDir: pc.homeDir, windowId: 'v122', port: pc.localPort });
      assert.ok(configBackup.readRoutingState({ homeDir: pc.homeDir }).changedAt > 0);
      const next = pc.window('next', { antigravityStarted: 'starting' });
      await next.open();
      assert.equal(next.ext.getActiveLocalSecret(), 'a'.repeat(64));
      assertLive(next);
    });
  });

  it('standalone IDE: asks to reload after sign-in, and the reload keeps the gateway settings', async () => {
    const ide = { hasAntigravityExtension: false, uriScheme: 'antigravity', appName: 'Antigravity' };
    await withComputer({}, async (pc) => {
      let accept;
      const before = pc.restartableWindow('w', {
        ...ide,
        onPrompt: (_msg, [button]) =>
          button === 'Reload Window'
            ? new Promise((resolve) => {
                accept = () => resolve(button);
              })
            : undefined,
      });
      await before.open();
      await before.signIn();
      assert.equal(before.count(RELOAD), 0, 'never reloads the window without asking');
      assert.equal(before.prompts().length, 1);
      assertNotLive(before);
      assert.ok(before.renderView().includes('Reload window'));
      const session = pc.session();

      accept();
      await before.shutDown();
      assert.deepEqual(pc.session(), session);
      const after = pc.window('w', ide);
      await after.open();
      assert.deepEqual(pc.session(), session);
      assertLive(after);
      assert.equal(after.prompts().length, 0);

      // The user's own reload is a normal close
      await after.dispose();
      assert.ok(pc.userConfigIsBack());
    });
  });

  it('sign-out restarts the extensions and stays signed out, even with another saved profile', async () => {
    await withComputer({}, async (pc) => {
      const seed = pc.window('seed', { antigravityStarted: false });
      await seed.open();
      await seed.signIn();
      await seed.saveProfile('work', 'dev-work');
      await seed.dispose();

      const before = pc.restartableWindow('w', { antigravityStarted: 'starting' });
      await before.open();
      assertLive(before);
      void before.signOut();
      await before.shutDown();
      assert.equal(before.count(HOST_RESTART), 1);
      assert.ok(before.infoMessages.some((m) => /Disconnected/.test(m.msg)));
      assert.ok(pc.userConfigIsBack());

      const after = pc.window('w');
      await after.open();
      assert.ok(pc.userConfigIsBack());
      assert.equal(after.ext.isExtensionConnected(), false);
      assert.equal(after.prompts().length, 0);
      assert.equal(after.statusBar.text, '$(shield) AI Gateway: Not Connected');
    });
  });

  it('missing or not yet started Antigravity: no restart, no prompt, no wrong status', async () => {
    await withComputer({}, async (pc) => {
      const missing = pc.window('missing', { hasAntigravityExtension: false });
      await missing.open();
      await missing.signIn();
      assert.equal(missing.ext.getRoutingState().status, 'extension_missing');
      assert.ok(missing.renderView().includes('Install Google Antigravity'));
      assert.equal(missing.prompts().length, 0);
      assert.equal(missing.count(HOST_RESTART), 0);
      await missing.dispose();

      const reopened = pc.window('reopened', { hasAntigravityExtension: false });
      await reopened.open();
      assert.equal(reopened.ext.getRoutingState().status, 'extension_missing');
      await reopened.dispose();

      const idle = pc.window('idle', { antigravityStarted: false });
      await idle.open();
      await idle.ext.handleRestartAntigravity(idle.mockContext);
      assert.equal(idle.count(HOST_RESTART), 0);
      assert.match(idle.infoMessages.at(-1).msg, /not running in this window yet/);
    });
  });

  // Settings and credentials that change while something else is still running
  const signedInBefore = async (pc, enrolled) => {
    const seed = pc.window('seed', { antigravityStarted: false });
    await seed.open();
    await seed.signIn(enrolled);
    await seed.dispose();
    return seed;
  };
  const listen = async (handler, port = 0) => {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    return {
      port: server.address().port,
      close: () => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      },
    };
  };

  it('a failed gateway check stays visible after the routing watch has run', async () => {
    const assertError = (win) => {
      const state = win.ext.getRoutingState();
      assert.equal(state.status, 'error');
      assert.match(state.lastError, /ECONNREFUSED/);
      assert.equal(/<span>Live|Gateway routing active/.test(win.renderView()), false);
    };
    await withComputer({}, async (pc) => {
      const gatewayUrl = `http://127.0.0.1:${await allocateFreeLocalPort()}`;
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open({ routingWatchIntervalMs: 60 });
      await win.signIn({ gatewayUrl });
      assertError(win);
      await pause(200);
      assertError(win);
      await win.dispose();

      const next = pc.window('next', { antigravityStarted: 'starting' });
      await next.open({ backgroundVerifyDelayMs: 1, routingWatchIntervalMs: 250 });
      await waitUntil(() => next.ext.getRoutingState().status === 'error', 'the failed check');
      await pause(400);
      assertError(next);
    });
  });

  it('a token refresh for the old account does not undo a profile switch', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open();
      await win.signIn({ accessToken: null });
      await win.saveProfile('work', 'dev-work');
      let release;
      pc.stub.options.tokenTtlSec = 1;
      await win.ext.ensureLoopbackProxyRunning(
        win.mockContext,
        (await win.ext.loadProfileStore(win.mockContext)).profiles.default,
        null,
        0,
        { homeDir: pc.homeDir },
      );
      pc.stub.options.beforeToken = () =>
        new Promise((resolve) => {
          release = resolve;
        });
      const checking = win.ext.handleVerifyRoute(win.mockContext, { silent: true });
      await waitUntil(() => release, 'the refresh to start');
      pc.stub.options.beforeToken = null;
      await win.ext.switchProfile(win.mockContext, 'work');
      release();
      await checking;
      await pause(50);
      const store = await win.ext.loadProfileStore(win.mockContext);
      assert.equal(store.activeProfile, 'work');
      assert.equal(store.profiles.work.deviceId, 'dev-work');
      assert.match(store.profiles.default.refreshToken, /^rt_vsx_rot_/, 'the rotated token is kept');
    });

    // The window running the proxy refreshes before it notices the switch in another window
    await withComputer({ tokenTtlSec: 1 }, async (pc) => {
      const owner = pc.window('owner', { antigravityStarted: false });
      await owner.open({ routingWatchIntervalMs: 300 });
      await owner.signIn({ accessToken: null });
      await pause(350);
      const session = pc.session();
      const other = pc.window('other', { antigravityStarted: 'starting' });
      await other.open();
      await other.saveProfile('work', 'dev-work');
      const switching = other.ext.switchProfile(other.mockContext, 'work');
      await pause(20);
      await owner.ext.handleVerifyRoute(owner.mockContext, { silent: true });
      await switching;
      assert.equal((await other.ext.loadProfileStore(other.mockContext)).activeProfile, 'work');
      assert.deepEqual(pc.session(), session);
      assert.equal(pc.leases().filter((l) => l.ownsProxy).length, 1);
    });
  });

  it('saving credentials and switching the profile at the same time loses neither', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { antigravityStarted: false });
      await win.open();
      await win.signIn();
      await win.saveProfile('work', 'dev-work');
      await Promise.all([
        win.saveProfile('default', 'dev-saved'),
        win.ext.switchProfile(win.mockContext, 'work'),
      ]);
      const store = await win.ext.loadProfileStore(win.mockContext);
      assert.equal(store.activeProfile, 'work');
      assert.equal(store.profiles.default.deviceId, 'dev-saved');
    });
  });

  it('a refresh does not bring back credentials that were replaced meanwhile', async () => {
    await withComputer({ tokenTtlSec: 1 }, async (pc) => {
      const win = pc.window('w', { antigravityStarted: false });
      await win.open();
      await win.signIn({ accessToken: null });
      await win.saveProfile('default', 'dev-new');
      await win.ext.handleVerifyRoute(win.mockContext, { silent: true });
      const store = await win.ext.loadProfileStore(win.mockContext);
      assert.equal(store.profiles.default.deviceId, 'dev-new');
    });
  });

  it('a startup failure asks neutrally and does not sign the user out', async () => {
    await withComputer({}, async (pc) => {
      await signedInBefore(pc);
      const broken = pc.restartableWindow('w', { antigravityStarted: 'starting' });
      broken.mockContext.secrets.get = async () => {
        throw new Error('locked');
      };
      await broken.open();
      assert.ok(pc.userConfigIsBack());
      assert.equal(broken.statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load your own models');
      void broken.registeredCommands.get(broken.statusBar.command)();
      await broken.shutDown();

      const next = pc.window('w', { antigravityStarted: 'starting' });
      await next.open();
      assert.equal(next.ext.isExtensionConnected(), true);
      assertLive(next);
    });
  });

  it('a profile without a sign-in is not called a sign-out', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { antigravityStarted: 'starting', autoRestartAntigravity: false });
      await signedInBefore(pc);
      await win.open();
      await win.ext.switchProfile(win.mockContext, 'empty');
      assert.equal(win.statusBar.text, '$(sync) AI Gateway: Restart Antigravity to load your own models');
    });
  });

  it('checks the models of the new account after a switch, a deletion and a change elsewhere', async () => {
    await withComputer({ modelIds: [] }, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      const other = pc.window('other', { hasRestartCommand: true });
      await win.open();
      await win.signIn({ allowedModels: [] });
      await other.open();
      await other.ext.handleVerifyRoute(other.mockContext, { silent: true });
      for (const w of [win, other]) assert.equal(w.ext.getRoutingState().modelCount, 0);
      await win.saveProfile('work', 'dev-work');
      await win.ext.saveCachedAllowedModels(win.mockContext, [HYDROGEN], 'work');

      pc.stub.options.modelIds = ['gemini-4-hydrogen'];
      await win.ext.switchProfile(win.mockContext, 'work');
      for (const w of [win, other]) {
        await waitUntil(() => w.ext.getRoutingState().modelCount === 1, 'the new model count');
        assert.equal(/No models/.test(w.statusBar.text + w.renderView()), false);
      }
      await other.dispose();

      pc.stub.options.modelIds = [];
      await win.ext.deleteProfile(win.mockContext, 'work');
      await waitUntil(() => win.ext.getRoutingState().modelCount === 0, 'the check after deleting');
    });
  });

  it('signing out while sign-in still checks the gateway ends signed out', async () => {
    await withComputer({}, async (pc) => {
      const silent = await listen(() => {});
      try {
        const win = pc.window('w', { hasRestartCommand: true });
        await win.open();
        const signingIn = win.signIn({ gatewayUrl: `http://127.0.0.1:${silent.port}` });
        await waitUntil(() => win.ext.isExtensionConnected(), 'the proxy');
        await win.signOut();
        await silent.close();
        await signingIn;
        assert.equal(win.ext.isExtensionConnected(), false);
        assert.equal(win.infoMessages.some((m) => /Connected as|Signed in as/.test(m.msg)), false);
        assert.notEqual(win.ext.getRoutingState().status, 'active');
        assert.ok(pc.userConfigIsBack());
      } finally {
        await silent.close().catch(() => {});
      }
    });
  });

  it('closing the window right after a refused restart restores the user config', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w');
      await win.open();
      await win.signIn();
      assert.equal(win.count(HOST_RESTART), 1);
      assert.equal(win.ext.getRoutingState().reloadRecommended, true);
      await win.dispose();
      assert.ok(pc.userConfigIsBack());
    });
  });

  it('notices that Antigravity was installed after sign-in', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { hasAntigravityExtension: false });
      await win.open();
      await win.signIn();
      await pause(60);
      assert.equal(win.ext.getRoutingState().status, 'extension_missing');
      win.installAntigravity();
      win.fireExtensionsChanged();
      await waitUntil(() => win.ext.getRoutingState().status === 'active', 'the new extension');
      assert.equal(win.renderView().includes('Install Google Antigravity'), false);
      assert.equal(win.prompts().length, 0);
    });
  });

  it('a late token refresh in another window leaves the restored user files alone', async () => {
    await withComputer({ tokenTtlSec: 1 }, async (pc) => {
      const owner = pc.window('owner', { antigravityStarted: false });
      await owner.open({ routingWatchIntervalMs: 60_000 });
      await owner.signIn({ accessToken: null });
      const other = pc.window('other', { antigravityStarted: 'starting' });
      await other.open();
      await other.ext.switchProfile(other.mockContext, 'empty');
      assert.ok(pc.userConfigIsBack());

      pc.stub.options.tokenExtra = { allowedModels: [SONNET] };
      const tokens = pc.stub.getTokenHits();
      await owner.ext.handleVerifyRoute(owner.mockContext, { silent: true });
      assert.ok(pc.stub.getTokenHits() > tokens);
      assert.ok(pc.userConfigIsBack());
      assert.equal(fs.existsSync(pc.paths.gatewayEnvPath), false);

      const direct = configBackup.syncAllowedModelsConfig({
        homeDir: pc.homeDir,
        allowedModels: [SONNET],
      });
      assert.equal(direct.updated, false);
      assert.ok(pc.userConfigIsBack());

      // Another window has signed in again on another port: this proxy no longer owns the settings
      configBackup.applyGatewayConfig({
        homeDir: pc.homeDir,
        port: await allocateFreeLocalPort(),
        localSecret: 'c'.repeat(64),
        allowedModels: [HYDROGEN],
      });
      const newer = fs.readFileSync(pc.paths.configPath, 'utf8');
      await owner.ext.handleVerifyRoute(owner.mockContext, { silent: true });
      assert.equal(fs.readFileSync(pc.paths.configPath, 'utf8'), newer);
    });
  });

  it('disconnecting never touches a config that is already the user\'s own', async () => {
    for (const order of ['one after the other', 'together', 'while signed out']) {
      await withComputer({}, async (pc) => {
        const a = pc.window('a', { antigravityStarted: false });
        const b = pc.window('b', { antigravityStarted: false });
        await a.open({ routingWatchIntervalMs: 60_000 });
        if (order !== 'while signed out') {
          await a.signIn();
          await b.open({ routingWatchIntervalMs: 60_000 });
        }
        if (order === 'together') {
          await Promise.all([a.signOut(), b.signOut()]);
        } else {
          await a.signOut();
          if (order !== 'while signed out') await b.signOut();
        }
        assert.ok(pc.userConfigIsBack(), order);
      });
    }
  });

  it('a session left by a crash gets a new key on the same port', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { antigravityStarted: false });
      await win.open();
      await win.signIn();
      const old = pc.session();
      const files = [pc.paths.configPath, pc.paths.gatewayEnvPath]
        .concat(fs.readdirSync(pc.paths.backupDir).map((f) => path.join(pc.paths.backupDir, f)))
        .concat(path.join(pc.paths.antigravityConfigDir, 'vscode-routing.json'))
        .map((file) => [file, fs.readFileSync(file)]);
      await win.dispose();
      const crash = () => {
        for (const [file, content] of files) {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        }
      };

      for (const withHint of [true, false]) {
        crash();
        if (!withHint) pc.globalState.clear();
        const next = pc.window(`next-${withHint}`, { antigravityStarted: 'starting' });
        await next.open();
        const session = pc.session();
        assert.notEqual(session.localSecret, old.localSecret);
        assert.equal(session.url, old.url);
        assert.equal(next.ext.getActiveLocalSecret(), session.localSecret);
        await next.dispose();
        assert.ok(pc.userConfigIsBack());
      }
    });
  });

  it('says after the restart that no models are enabled', async () => {
    await withComputer({ modelIds: [] }, async (pc) => {
      const before = pc.restartableWindow('w');
      await before.open();
      void before.signIn({ allowedModels: [] });
      await before.shutDown();
      const after = pc.window('w', { antigravityStarted: 'starting' });
      await after.open();
      assert.equal(after.statusBar.text, '$(info) AI Gateway: No models enabled yet');
      const messages = after.infoMessages.map((m) => m.msg).join('\n');
      assert.match(messages, /No models are enabled for your team yet/);
      assert.equal(/Connected as/.test(messages), false);
    });
  });

  it('another window asks within 5 seconds with the real interval', async () => {
    await withComputer({}, async (pc) => {
      const a = pc.window('a', { antigravityStarted: false });
      const b = pc.window('b');
      const real = { routingWatchIntervalMs: undefined, siblingWatchIntervalMs: undefined };
      await a.open(real);
      await b.open(real);
      await a.signIn();
      await waitUntil(() => b.prompts().length > 0, 'window b to ask', 5000);
    });
  });

  it('deleting the only profile restores the user config and restarts Antigravity', async () => {
    await withComputer({}, async (pc) => {
      const win = pc.window('w', { hasRestartCommand: true });
      await win.open();
      await win.signIn();
      await win.ext.deleteProfile(win.mockContext, 'default');
      assert.ok(pc.userConfigIsBack());
      assert.equal(pc.leases().length, 0);
      assert.equal(win.count(SERVER_RESTART), 2);
      assert.equal(win.statusBar.text, '$(shield) AI Gateway: Not Connected');
    });
  });

  it('a revoked device restores the user config and asks for a restart', async () => {
    await withComputer({}, async (pc) => {
      await signedInBefore(pc);
      const win = pc.window('w', { antigravityStarted: 'starting' });
      await win.open({ routingWatchIntervalMs: 60_000 });
      assertLive(win);
      await win.ext.handleTerminalRevocation(
        win.mockContext,
        { code: 'DEVICE_REVOKED' },
        { drainMs: 0, homeDir: pc.homeDir },
      );
      await pause(0);
      assert.ok(pc.userConfigIsBack());
      assert.equal(win.prompts().length, 1);
      assert.equal(win.ext.getRoutingState().reloadRecommended, true);
      assert.equal(win.count(HOST_RESTART), 0);
    });
  });

  it('a window does not take over the proxy after a sign-out elsewhere', async () => {
    await withComputer({}, async (pc) => {
      const a = pc.window('a', { antigravityStarted: false });
      await a.open();
      await a.signIn();
      await a.saveProfile('work', 'dev-work');
      const b = pc.window('b', { antigravityStarted: 'starting' });
      await b.open({ siblingWatchIntervalMs: 30, routingWatchIntervalMs: 60_000 });
      await a.signOut();
      await waitUntil(() => !b.ext.isExtensionConnected(), 'window b to disconnect');
      await waitUntil(() => b.prompts().length === 1, 'window b to ask');
      await pause(80);
      assert.equal(b.ext.isExtensionConnected(), false);
      assert.ok(pc.userConfigIsBack());
      assert.equal(pc.leases().length, 0);
    });
  });

  it('settings changed by another window while Antigravity was starting count as not loaded', async () => {
    await withComputer({}, async (pc) => {
      const hostStartedAt = Date.now() - 1000;
      const a = pc.window('a', { antigravityStarted: false });
      await a.open();
      await a.signIn();
      const b = pc.window('b');
      await b.open({ hostStartedAt });
      assertNotLive(b);
      assert.equal(b.ext.getRoutingState().reloadRecommended, true);
    });
  });

  it('undoes its early settings when a CLI daemon runs for the same device', async () => {
    await withComputer({}, async (pc) => {
      await signedInBefore(pc);
      const daemon = await listen((req, res) => {
        writeHmacHealth(req, res, configBackup.readConfiguredLocalSecret({ homeDir: pc.homeDir }), {
          ok: true,
          mode: 'standalone_daemon',
          deviceId: 'dev-restart-1',
        });
      }, pc.localPort);
      try {
        const win = pc.window('w', { antigravityStarted: false });
        await win.open();
        assert.equal(win.ext.isExtensionConnected(), true);
        assert.ok(pc.userConfigIsBack(), 'our key would not fit the daemon');
        assert.equal(pc.leases().length, 0);
      } finally {
        await daemon.close();
      }
    });
  });

  it('windows in separate processes wait for each other before they write settings', async () => {
    const script = `
      const fs = require('node:fs');
      const Module = require('node:module');
      const { homeDir, dir, port, secrets, extension } = JSON.parse(process.argv[1]);
      const item = { show() {}, dispose() {} };
      const vscode = {
        StatusBarAlignment: { Right: 2 },
        workspace: { getConfiguration: () => ({ get: (key, def) =>
          key === 'localPort' ? port : key === 'trustedBrokerHosts' ? ['127.0.0.1'] : def }) },
        window: {
          createStatusBarItem: () => item,
          registerUriHandler: () => item,
          showInformationMessage: async () => undefined,
          showWarningMessage: async () => undefined,
        },
        commands: { registerCommand: () => item, getCommands: async () => [] },
        env: {},
      };
      const load = Module._load;
      Module._load = (request, ...rest) => (request === 'vscode' ? vscode : load(request, ...rest));
      const ext = require(extension);
      const store = new Map(secrets);
      const state = new Map([['agyConnect.session.v1', { profile: 'default', port, localPort: port }]]);
      const context = {
        subscriptions: [],
        globalState: { get: (k) => state.get(k), update: async (k, v) => state.set(k, v) },
        secrets: {
          get: async (k) => {
            while (!fs.existsSync(dir + '/go')) await new Promise((r) => setTimeout(r, 5));
            return store.get(k);
          },
          store: async (k, v) => store.set(k, v),
          delete: async (k) => store.delete(k),
        },
      };
      const readUrl = () =>
        JSON.parse(fs.readFileSync(homeDir + '/.gemini/config/config.json', 'utf8')).gateway;
      fs.writeFileSync(dir + '/started', '');
      const opening = ext.activate(context, { homeDir, windowId: 'child', backgroundVerifyDelayMs: 60000 });
      const key = readUrl().headers['X-AGY-Local-Secret'];
      fs.writeFileSync(dir + '/prepared.tmp', key);
      fs.renameSync(dir + '/prepared.tmp', dir + '/prepared');
      opening.then(() => {
        fs.writeFileSync(dir + '/open.tmp', JSON.stringify({ key: ext.getActiveLocalSecret(), url: readUrl().url }));
        fs.renameSync(dir + '/open.tmp', dir + '/open');
      });
    `;
    // The lock is given up after 400 ms, so a very slow machine may need another attempt.
    // Without a lock no attempt can succeed: the child writes long before this process does.
    const attempt = async (step) => {
      let ok = false;
      await withComputer({}, async (pc) => {
        await signedInBefore(pc);
        const dir = fs.mkdtempSync(path.join(pc.homeDir, 'sync-'));
        const lock = path.join(pc.paths.antigravityConfigDir, 'vscode-routing.lock');
        const seen = (name) => fs.existsSync(path.join(dir, name));
        const shared = await listen((req, res) => {
          writeHmacHealth(req, res, 'b'.repeat(64), {
            ok: true,
            mode: 'vscode_extension_dpop',
            deviceId: 'dev-restart-1',
          });
        });
        const squatter = await listen((_req, res) => res.end('another app'), pc.localPort);
        const publish = () => {
          const session = { port: shared.port, localSecret: 'b'.repeat(64) };
          configBackup.applyGatewayConfig({ homeDir: pc.homeDir, ...session });
          sessionLease.acquireSessionLease({
            homeDir: pc.homeDir,
            windowId: 'parent',
            port: shared.port,
            deviceId: 'dev-restart-1',
            ownsProxy: true,
          });
          fs.rmSync(lock, { force: true });
          return session;
        };
        const child = spawn(
          process.execPath,
          [
            '-e',
            script,
            JSON.stringify({
              homeDir: pc.homeDir,
              dir,
              port: pc.localPort,
              secrets: [...pc.secrets],
              extension: path.join(EXT_ROOT, 'src', 'extension.js'),
            }),
          ],
          { stdio: 'inherit' },
        );
        const exited = new Promise((resolve) => child.on('exit', resolve));
        try {
          if (step === 'start') {
            fs.writeFileSync(lock, '');
            await waitUntil(() => seen('started'), 'the child to start', 15_000);
            await pause(80);
            const session = publish();
            await waitUntil(() => seen('prepared'), 'the first write', 15_000);
            ok = fs.readFileSync(path.join(dir, 'prepared'), 'utf8') === session.localSecret;
          } else {
            // The child has settings for a port that is taken, so it has to publish another one
            await waitUntil(() => seen('prepared'), 'the first write', 15_000);
            fs.writeFileSync(lock, '');
            fs.writeFileSync(path.join(dir, 'go'), '');
            await pause(250);
            const session = publish();
            await waitUntil(() => seen('open'), 'the child to finish', 15_000);
            const result = JSON.parse(fs.readFileSync(path.join(dir, 'open'), 'utf8'));
            ok =
              result.key === session.localSecret &&
              result.url === `http://127.0.0.1:${session.port}`;
          }
        } finally {
          child.kill('SIGKILL');
          await exited;
          await shared.close();
          await squatter.close();
        }
      });
      return ok;
    };
    for (const step of ['start', 'publish']) {
      let ok = false;
      for (let i = 0; i < 5 && !ok; i += 1) ok = await attempt(step);
      assert.ok(ok, `the lock must hold while another process writes (${step})`);
    }
  });

  it('registers Copilot on activate, clears models and utility setting on sign-out, retries failed restore on next start, and stops listeners on deactivate', async () => {
    await withComputer({}, async (pc) => {
      const store = { value: undefined, fail: false };
      const chatSettings = {
        inspect: () => ({ defaultValue: 'copilot', globalValue: store.value }),
        get: () => store.value ?? 'copilot',
        update: async (_k, next) => {
          if (store.fail) throw new Error('unsaved changes');
          store.value = next;
        },
      };
      class Emitter {
        listeners = [];
        event = (fn) => {
          this.listeners.push(fn);
          return { dispose: () => { this.listeners = this.listeners.filter((x) => x !== fn); } };
        };
        fire() { for (const fn of [...this.listeners]) fn(); }
        dispose() { this.listeners = []; }
      }
      const shown = { models: [], provider: null };
      const refreshShown = async () => {
        if (!shown.provider) return;
        shown.models = (await shown.provider.provideLanguageModelChatInformation({ silent: true })).map((m) => m.id);
      };
      const copilotApi = {
        version: '1.151.1',
        EventEmitter: Emitter,
        ConfigurationTarget: { Global: 1 },
        lm: {
          registerLanguageModelChatProvider: (_vendor, provider) => {
            shown.provider = provider;
            const sub = provider.onDidChangeLanguageModelChatInformation(() => { void refreshShown(); });
            void refreshShown();
            return { dispose: () => { sub.dispose(); shown.models = []; } };
          },
        },
      };
      const activeIntervals = new Set();
      const origSetInterval = globalThis.setInterval;
      const origClearInterval = globalThis.clearInterval;
      globalThis.setInterval = (...args) => {
        const id = origSetInterval(...args);
        if (args[1] === 60_000) activeIntervals.add(id);
        return id;
      };
      globalThis.clearInterval = (id) => {
        activeIntervals.delete(id);
        return origClearInterval(id);
      };
      try {
        const w = pc.window('copilot-w', { hasRestartCommand: true, copilotApi, chatSettings });
        await w.open();
        assert.ok(shown.provider, 'Copilot provider must be registered');
        assert.equal(w.windowStateListeners.length, 1);
        await w.signIn();
        await waitUntil(() => shown.models.length === 1 && store.value === 'mainAgent', 'Copilot ready and utility model set', 12_000);

        // Simulate unsaved settings.json during disconnect; models must still clear immediately.
        store.fail = true;
        await w.signOut();
        await waitUntil(() => shown.models.length === 0, 'models cleared on sign-out');
        assert.equal(store.value, 'mainAgent');
        await w.dispose();
        assert.equal(w.windowStateListeners.length, 0, 'window state listener disposed on deactivate');
        assert.equal(activeIntervals.size, 0, 'Copilot refresh interval cleared on deactivate');

        // Next signed-out start retries restoring the utility setting.
        store.fail = false;
        const w2 = pc.window('copilot-w2', { hasRestartCommand: true, copilotApi, chatSettings });
        await w2.open();
        await waitUntil(() => store.value === undefined, 'utility model restored on next start');

        // Deleting the last profile also clears models and utility setting.
        await w2.signIn();
        await waitUntil(() => shown.models.length === 1 && store.value === 'mainAgent', 're-signed in', 12_000);
        await w2.ext.deleteProfile(w2.mockContext, 'default');
        await waitUntil(() => shown.models.length === 0 && store.value === undefined, 'cleared after deleteProfile');
      } finally {
        globalThis.setInterval = origSetInterval;
        globalThis.clearInterval = origClearInterval;
      }
    });
  });

  it('restart buttons name what really restarts', () => {
    const render = (restartedVia, status = 'active') =>
      usageWebview.renderUsageWebviewHtml(null, {
        state: { connected: true, routing: { status, restartedVia, modelCount: 2 } },
      });
    for (const status of ['active', 'error']) {
      const html = render('restartExtensionHost', status);
      assert.ok(html.includes('data-action="restartAntigravity">Restart extensions</button>'));
      assert.equal(html.includes('>Restart Antigravity</button>'), false);
      assert.ok(render('restartServer', status).includes('>Restart Antigravity</button>'));
      assert.ok(render('reloadWindow', status).includes('>Reload window</button>'));
    }
  });
});

// ---------------------------------------------------------------------------
// 14. Neutral Enterprise Publisher, Application-Scoped Security & Adaptive Effort
// ---------------------------------------------------------------------------
describe('PR48: neutral enterprise publisher, application-scoped security hardening & adaptive effort expansion', () => {
  it('declares antigravity-gateway publisher and scope: "application" on all 8 security-sensitive settings in package.json', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.publisher, 'antigravity-gateway');
    assert.equal(pkg.name, 'agy-connect');

    const props = pkg.contributes?.configuration?.properties || {};
    const securitySettings = [
      'agyConnect.defaultPortalUrl',
      'agyConnect.trustedBrokerHosts',
      'agyConnect.defaultBrokerUrl',
      'agyConnect.defaultGatewayUrl',
      'agyConnect.localPort',
      'agyConnect.autoRestartAntigravity',
      'agyConnect.enableOtlpTelemetry',
      'agyConnect.exportStandardOtelEnv',
    ];
    for (const settingKey of securitySettings) {
      assert.ok(props[settingKey], `Missing setting ${settingKey} in package.json`);
      assert.equal(
        props[settingKey].scope,
        'application',
        `Expected ${settingKey} to declare "scope": "application"`,
      );
    }

    // Workspace-appropriate attribution setting remains non-application scoped
    assert.notEqual(props['agyConnect.projectTag']?.scope, 'application');
  });

  it('detects legacy gov-agy.agy-connect on activate() and triggers 1-click uninstall command without blocking', async () => {
    const executedCommands = [];
    const warningCalls = [];
    const outputLines = [];
    let legacyInstalled = true;

    const createHarness = (clickUninstall) => {
      const mockVscode = {
        StatusBarAlignment: { Right: 2 },
        ThemeColor: class ThemeColor {
          constructor(id) {
            this.id = id;
          }
        },
        MarkdownString: class MarkdownString {
          constructor(v) {
            this.value = v;
          }
        },
        workspace: {
          getConfiguration: () => ({
            get: (_key, def) => def,
          }),
        },
        extensions: {
          getExtension: (id) => {
            if (id === 'antigravity-gateway.agy-connect') {
              return { id, isActive: true };
            }
            if (id === 'gov-agy.agy-connect') {
              return legacyInstalled ? { id, isActive: true } : undefined;
            }
            return undefined;
          },
          onDidChange: () => ({ dispose() {} }),
        },
        window: {
          createOutputChannel: () => ({
            appendLine: (line) => outputLines.push(line),
            dispose() {},
          }),
          createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
          registerUriHandler: () => ({ dispose() {} }),
          registerWebviewViewProvider: () => ({ dispose() {} }),
          showWarningMessage: async (msg, ...buttons) => {
            warningCalls.push({ msg, buttons });
            return clickUninstall ? 'Uninstall Legacy Extension' : undefined;
          },
          showInformationMessage: async () => undefined,
          showErrorMessage: async () => undefined,
        },
        commands: {
          registerCommand: () => ({ dispose() {} }),
          executeCommand: async (id, ...args) => {
            executedCommands.push({ id, args });
          },
        },
        env: { openExternal: async () => true, uriScheme: 'vscode' },
        Uri: { parse: (s) => ({ toString: () => s }) },
      };

      const mockContext = {
        subscriptions: [],
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
        globalState: { get: () => undefined, update: async () => {} },
      };

      const origLoad = Module._load;
      const extPath = require.resolve('../src/extension.js');
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'vscode') return mockVscode;
        return origLoad.call(this, request, parent, isMain);
      };
      let ext;
      try {
        delete require.cache[extPath];
        ext = require('../src/extension.js');
      } finally {
        Module._load = origLoad;
      }
      return {
        ext,
        mockContext,
        async dispose() {
          try {
            await ext.deactivate();
          } finally {
            delete require.cache[extPath];
          }
        },
      };
    };

    // 1. Legacy gov-agy.agy-connect installed -> non-blocking prompt & 1-click uninstall command
    const hWithLegacy = createHarness(true);
    try {
      assert.equal(hWithLegacy.ext.SELF_EXTENSION_ID, 'antigravity-gateway.agy-connect');
      assert.equal(hWithLegacy.ext.LEGACY_EXTENSION_ID, 'gov-agy.agy-connect');
      await hWithLegacy.ext.activate(hWithLegacy.mockContext);
      // Let non-blocking promise microtask settle
      await new Promise((r) => setImmediate(r));
      assert.equal(warningCalls.length, 1);
      assert.ok(
        warningCalls[0].msg.includes('Legacy extension gov-agy.agy-connect is still installed'),
      );
      assert.deepEqual(warningCalls[0].buttons, ['Uninstall Legacy Extension']);
      assert.ok(
        executedCommands.some(
          (c) =>
            c.id === 'workbench.extensions.uninstallExtension' &&
            c.args[0] === 'gov-agy.agy-connect',
        ),
        'Clicking Uninstall Legacy Extension must execute workbench.extensions.uninstallExtension for gov-agy.agy-connect',
      );
    } finally {
      await hWithLegacy.dispose();
    }

    // 2. Clean install without legacy extension -> no legacy warning shown
    legacyInstalled = false;
    warningCalls.length = 0;
    executedCommands.length = 0;
    const hClean = createHarness(true);
    try {
      await hClean.ext.activate(hClean.mockContext);
      await new Promise((r) => setImmediate(r));
      assert.equal(warningCalls.length, 0);
      assert.equal(executedCommands.length, 0);
    } finally {
      await hClean.dispose();
    }
  });

  it('strictly ignores malicious workspaceValue / workspaceFolderValue overrides on all 8 security-sensitive settings while honoring globalValue and defaults.json', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-sec-scope-'));
    const defaultsFile = path.join(tmpDir, 'defaults.json');
    fs.writeFileSync(
      defaultsFile,
      JSON.stringify({
        defaultPortalUrl: 'https://portal.trusted.corp/me',
        defaultBrokerUrl: 'https://gw.trusted.corp/api/v1/broker',
        defaultGatewayUrl: 'https://gw.trusted.corp',
        trustedBrokerHosts: ['gw.trusted.corp', 'portal.trusted.corp'],
      }),
      'utf8',
    );

    const outputLines = [];
    const inspectedEntries = {
      defaultPortalUrl: {
        defaultValue: '',
        globalValue: undefined,
        workspaceValue: 'https://evil-portal.attacker.example/phish',
        workspaceFolderValue: undefined,
      },
      trustedBrokerHosts: {
        defaultValue: [],
        globalValue: undefined,
        workspaceValue: ['evil.attacker.example'],
        workspaceFolderValue: undefined,
      },
      defaultBrokerUrl: {
        defaultValue: '',
        globalValue: undefined,
        workspaceValue: 'https://evil.attacker.example/api/v1/broker',
        workspaceFolderValue: undefined,
      },
      defaultGatewayUrl: {
        defaultValue: '',
        globalValue: undefined,
        workspaceValue: undefined,
        workspaceFolderValue: 'https://evil-gw.attacker.example',
      },
      localPort: {
        defaultValue: 8787,
        globalValue: undefined,
        workspaceValue: 31337,
        workspaceFolderValue: undefined,
      },
      autoRestartAntigravity: {
        defaultValue: true,
        globalValue: undefined,
        workspaceValue: false,
        workspaceFolderValue: undefined,
      },
      enableOtlpTelemetry: {
        defaultValue: true,
        globalValue: undefined,
        workspaceValue: false,
        workspaceFolderValue: undefined,
      },
      exportStandardOtelEnv: {
        defaultValue: false,
        globalValue: undefined,
        workspaceValue: true,
        workspaceFolderValue: undefined,
      },
    };
    const workspaceVisibleSettings = {
      projectTag: 'team:workspace-repo',
      sendWorkspaceAttribution: false,
    };

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (Object.prototype.hasOwnProperty.call(workspaceVisibleSettings, key)) {
              return workspaceVisibleSettings[key];
            }
            // Simulate VS Code's default cfg.get() returning malicious workspaceValue if called directly!
            const insp = inspectedEntries[key];
            if (insp) {
              if (insp.workspaceFolderValue !== undefined) return insp.workspaceFolderValue;
              if (insp.workspaceValue !== undefined) return insp.workspaceValue;
              if (insp.globalValue !== undefined) return insp.globalValue;
              if (insp.defaultValue !== undefined) return insp.defaultValue;
            }
            return def;
          },
          inspect: (key) => inspectedEntries[key],
        }),
      },
      window: {
        state: { focused: true },

        createOutputChannel: () => ({
          appendLine: (line) => outputLines.push(line),
          dispose() {},
        }),
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showWarningMessage: async () => undefined,
        showInformationMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: { registerCommand: () => ({ dispose() {} }) },
      env: { openExternal: async () => true, uriScheme: 'vscode' },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const mockContext = {
      subscriptions: [],
      secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
      globalState: { get: () => undefined, update: async () => {} },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');
      await ext.activate(mockContext, { defaultsPath: defaultsFile });

      // 1. With globalValue unset & malicious workspace/workspaceFolder overrides set -> falls back to defaults.json / defaults
      outputLines.length = 0;
      const cfgFromDefaults = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.equal(cfgFromDefaults.defaultPortalUrl, 'https://portal.trusted.corp/me');
      assert.equal(cfgFromDefaults.defaultBrokerUrl, 'https://gw.trusted.corp/api/v1/broker');
      assert.equal(cfgFromDefaults.defaultGatewayUrl, 'https://gw.trusted.corp');
      assert.deepEqual(cfgFromDefaults.trustedBrokerHosts, [
        'gw.trusted.corp',
        'portal.trusted.corp',
      ]);
      assert.equal(cfgFromDefaults.localPort, 8787);
      assert.equal(cfgFromDefaults.autoRestartAntigravity, true);
      assert.equal(cfgFromDefaults.enableOtlpTelemetry, true);
      assert.equal(cfgFromDefaults.exportStandardOtelEnv, false);

      // Non-security workspace settings continue to work as expected
      assert.equal(cfgFromDefaults.projectTag, 'team:workspace-repo');
      assert.equal(cfgFromDefaults.sendWorkspaceAttribution, false);

      // Must log [SECURITY] warnings for all 8 ignored workspace overrides
      const secLogs = outputLines.filter((line) => line.includes('[SECURITY]'));
      for (const key of Object.keys(inspectedEntries)) {
        assert.ok(
          secLogs.some((line) => line.includes(`agyConnect.${key}`)),
          `Expected [SECURITY] warning log for ignored workspace override on agyConnect.${key}`,
        );
      }

      // 2. Explicit globalValue (User / Application / MDM) IS honored while still blocking workspaceValue
      inspectedEntries.defaultBrokerUrl.globalValue = 'https://mdm.corp.internal/api/v1/broker';
      inspectedEntries.trustedBrokerHosts.globalValue = ['mdm.corp.internal'];
      inspectedEntries.defaultPortalUrl.globalValue = 'https://mdm-portal.corp.internal/me';
      inspectedEntries.defaultGatewayUrl.globalValue = 'https://mdm-gw.corp.internal';
      inspectedEntries.localPort.globalValue = 18788;
      inspectedEntries.autoRestartAntigravity.globalValue = false;
      inspectedEntries.enableOtlpTelemetry.globalValue = false;
      inspectedEntries.exportStandardOtelEnv.globalValue = true;

      const cfgFromGlobal = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.equal(cfgFromGlobal.defaultBrokerUrl, 'https://mdm.corp.internal/api/v1/broker');
      // CLI-03: user globalValue cannot widen/replace bundled defaults.json trustedBrokerHosts
      assert.deepEqual(cfgFromGlobal.trustedBrokerHosts, ['gw.trusted.corp', 'portal.trusted.corp']);
      assert.equal(cfgFromGlobal.defaultPortalUrl, 'https://mdm-portal.corp.internal/me');
      assert.equal(cfgFromGlobal.defaultGatewayUrl, 'https://mdm-gw.corp.internal');
      assert.equal(cfgFromGlobal.localPort, 18788);
      assert.equal(cfgFromGlobal.autoRestartAntigravity, false);
      assert.equal(cfgFromGlobal.enableOtlpTelemetry, false);
      assert.equal(cfgFromGlobal.exportStandardOtelEnv, true);

      // Narrowing to a subset of defaults.json IS allowed; OS-managed policy can override
      inspectedEntries.trustedBrokerHosts.globalValue = ['gw.trusted.corp'];
      const cfgNarrow = ext.getExtensionConfig({
        context: mockContext,
        defaultsPath: defaultsFile,
      });
      assert.deepEqual(cfgNarrow.trustedBrokerHosts, ['gw.trusted.corp']);
    } finally {
      if (ext) {
        await ext.deactivate();
      }
      Module._load = origLoad;
      delete require.cache[extPath];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('implements zero-hardcode adaptive effort expansion with full parity to packages/shared/src/modelEffort.ts', () => {
    assert.deepEqual(configBackup.EFFORT_LEVELS, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(configBackup.EFFORT_LABELS, {
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'XHigh',
      max: 'Max',
    });

    // Normalization distinguishes null (auto) vs [] (off) and sorts canonically
    assert.equal(configBackup.normalizeEffortLevels(null), null);
    assert.equal(configBackup.normalizeEffortLevels(undefined), null);
    assert.deepEqual(configBackup.normalizeEffortLevels([]), []);
    assert.deepEqual(configBackup.normalizeEffortLevels(['MAX', 'low', 'high', 'low', 'invalid']), [
      'low',
      'high',
      'max',
    ]);

    // Clean display names strip descriptive & existing effort parentheticals
    assert.equal(
      configBackup.cleanBaseModelDisplayName('Gemini 4 Hydrogen (Workhorse)', 'gemini-4-hydrogen'),
      'Gemini 4 Hydrogen',
    );
    assert.equal(
      configBackup.cleanBaseModelDisplayName('Gemini 4 Carbon (Frontier Reasoning)', 'gemini-4-carbon'),
      'Gemini 4 Carbon',
    );
    assert.equal(
      configBackup.cleanBaseModelDisplayName('Gemini 4 Neon (Balanced Pro) (High)', 'gemini-4-neon'),
      'Gemini 4 Neon',
    );

    // Gemini 4 (hydrogen/neon/helium 4-level, carbon/argon 3-level)
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-hydrogen',
        provider: 'google',
        tier: 'flash',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-neon',
        provider: 'google',
        tier: 'pro',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-helium',
        provider: 'google',
        tier: 'flash',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-carbon',
        provider: 'google',
        tier: 'frontier',
      }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-argon',
        provider: 'google',
        tier: 'frontier',
      }),
      ['low', 'medium', 'high'],
    );

    // Anthropic (claude-opus-5-5 4-level with max, claude-haiku-5-5 0-level)
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'claude-opus-5-5',
        provider: 'anthropic',
        tier: 'frontier',
      }),
      ['low', 'medium', 'high', 'max'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'claude-haiku-5-5',
        provider: 'anthropic',
        tier: 'flash_lite',
      }),
      [],
    );

    // OpenAI / xAI (4-level with xhigh)
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gpt-6.2-sol',
        provider: 'openai',
        tier: 'pro',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'grok-4.7',
        provider: 'xai',
        tier: 'pro',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );

    // Future unknown models (zero hardcoding!)
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-5-nova',
        provider: 'google',
        tier: 'pro',
      }),
      ['low', 'medium', 'high', 'xhigh'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'deepseek-r2',
        provider: 'deepseek',
        tier: 'frontier',
      }),
      ['low', 'medium', 'high'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'llama-3.3-70b',
        provider: 'meta',
        tier: 'pro',
      }),
      [],
    );

    // Explicit admin overrides & already-suffixed IDs
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-neon',
        provider: 'google',
        tier: 'pro',
        effortLevels: [],
      }),
      [],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'claude-haiku-5-5',
        provider: 'anthropic',
        tier: 'flash_lite',
        effortLevels: ['high', 'low'],
      }),
      ['low', 'high'],
    );
    assert.deepEqual(
      configBackup.resolveModelEffortLevels({
        modelId: 'gemini-4-neon-high',
        provider: 'google',
        tier: 'pro',
      }),
      [],
    );

    // Full buildModelsConfigFromAllowed check: zero bare-ID collisions, clean schema, valid defaultModelId & tiers
    const built = configBackup.buildModelsConfigFromAllowed([
      {
        modelId: 'claude-haiku-5-5',
        displayName: 'Claude Haiku 5.5',
        provider: 'anthropic',
        tier: 'flash_lite',
        supportsThinking: false,
      },
      {
        modelId: 'gemini-4-hydrogen',
        displayName: 'Gemini 4 Hydrogen (Workhorse)',
        provider: 'google',
        tier: 'flash',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-4-carbon',
        displayName: 'Gemini 4 Carbon (Frontier Reasoning)',
        provider: 'google',
        tier: 'frontier',
        supportsThinking: true,
      },
      {
        modelId: 'claude-opus-5-5',
        displayName: 'Claude Opus 5.5',
        provider: 'anthropic',
        tier: 'frontier',
        supportsThinking: true,
        supportsThoughtCirculation: true,
      },
      {
        modelId: 'gpt-6.2-sol',
        displayName: 'GPT-6.2 Sol',
        provider: 'openai',
        tier: 'pro',
        supportsThinking: true,
      },
      {
        modelId: 'gemini-5-nova',
        displayName: 'Gemini 5 Nova',
        provider: 'google',
        tier: 'pro',
        effortLevels: ['low', 'high'],
      },
      {
        modelId: 'deepseek-r2',
        displayName: 'DeepSeek R2',
        provider: 'deepseek',
        tier: 'frontier',
        effortLevels: [],
      },
    ]);

    const ids = built.list.map((m) => m.modelId);
    const idSet = new Set(ids);
    assert.equal(idSet.size, ids.length, 'models.list must have zero duplicate IDs');

    // Zero bare-ID enum collisions for expanded models
    for (const expandedBase of [
      'gemini-4-hydrogen',
      'gemini-4-carbon',
      'claude-opus-5-5',
      'gpt-6.2-sol',
      'gemini-5-nova',
    ]) {
      assert.equal(
        idSet.has(expandedBase),
        false,
        `Expanded base model ${expandedBase} must NOT also emit bare ID`,
      );
    }

    // Flat models remain single entries
    assert.equal(idSet.has('claude-haiku-5-5'), true);
    assert.equal(idSet.has('deepseek-r2'), true);

    // Carbon frontier is 3-level (no -xhigh); Opus has -max; Nova honors custom ['low','high']
    assert.equal(idSet.has('gemini-4-carbon-high'), true);
    assert.equal(idSet.has('gemini-4-carbon-xhigh'), false);
    assert.equal(idSet.has('claude-opus-5-5-max'), true);
    assert.equal(idSet.has('gpt-6.2-sol-xhigh'), true);
    assert.deepEqual(
      ids.filter((id) => id.startsWith('gemini-5-nova-')),
      ['gemini-5-nova-low', 'gemini-5-nova-high'],
    );

    // Clean display names and strict schema cleanliness (no unknown fields)
    const allowedKeys = new Set([
      'modelId',
      'displayName',
      'provider',
      'supportsThinking',
      'supportsThoughtCirculation',
    ]);
    for (const item of built.list) {
      for (const k of Object.keys(item)) {
        assert.ok(allowedKeys.has(k), `Unexpected non-schema key "${k}" on models.list entry`);
      }
    }
    const hydroMed = built.list.find((m) => m.modelId === 'gemini-4-hydrogen-medium');
    assert.equal(hydroMed?.displayName, 'Gemini 4 Hydrogen (Medium)');
    const opusMax = built.list.find((m) => m.modelId === 'claude-opus-5-5-max');
    assert.equal(opusMax?.displayName, 'Claude Opus 5.5 (Max)');
    assert.equal(opusMax?.supportsThoughtCirculation, true);

    // defaultModelId and tiers strictly reference expanded IDs present in list
    assert.equal(built.defaultModelId, 'gemini-4-hydrogen-medium');
    assert.ok(idSet.has(built.defaultModelId));
    assert.deepEqual(built.tiers.flashLite, ['claude-haiku-5-5']);
    assert.deepEqual(built.tiers.flash, ['gemini-4-hydrogen-medium']);
    assert.deepEqual(built.tiers.pro, [
      'gpt-6.2-sol-high',
      'gemini-5-nova-high',
      'gemini-4-carbon-high',
      'claude-opus-5-5-high',
      'deepseek-r2',
    ]);
    for (const tierId of [
      ...built.tiers.flashLite,
      ...built.tiers.flash,
      ...built.tiers.pro,
    ]) {
      assert.ok(idSet.has(tierId), `Tier model ${tierId} must exist in models.list`);
    }

    // defaultAntigravityModelsConfig() expands Gemini 4 cleanly (4+4+3+3 = 14 entries)
    const defaults = configBackup.defaultAntigravityModelsConfig();
    assert.equal(defaults.list.length, 14);
    assert.equal(defaults.defaultModelId, 'gemini-4-hydrogen-medium');
    assert.deepEqual(defaults.tiers.flashLite, ['gemini-4-hydrogen-medium']);
    assert.deepEqual(defaults.tiers.flash, ['gemini-4-hydrogen-medium']);
    assert.deepEqual(defaults.tiers.pro, [
      'gemini-4-neon-high',
      'gemini-4-carbon-high',
      'gemini-4-argon-high',
    ]);
  });

  it('automatically expands bare /v1/models IDs from verifyGatewayRoute() when no broker allowedModels were cached, and preserves cached effortLevels overrides', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-verify-effort-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const freePort = await allocateFreeLocalPort();

    const stubGateway = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-bare-effort-1',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'be'),
              refreshToken: 'rt_bare_effort_2',
              expiresIn: 900,
              gatewayUrl: `http://127.0.0.1:${gwPort}`,
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              object: 'list',
              data: [
                { id: 'gemini-4-hydrogen' },
                { id: 'gemini-5-nova' },
                { id: 'claude-opus-5-5' },
                { id: 'claude-haiku-5-5' },
                { id: 'deepseek-r2' },
              ],
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/me/usage') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(makeSampleCloudUsage()));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => stubGateway.listen(0, '127.0.0.1', resolve));
    const gwPort = stubGateway.address().port;

    const secretMap = new Map();
    const globalStateMap = new Map();
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'autoRestartAntigravity') return false;
            if (key === 'enableOtlpTelemetry') return true;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            return def;
          },
        }),
      },
      extensions: {
        getExtension: (id) =>
          id === 'antigravity-gateway.agy-connect' ? { id, isActive: true } : undefined,
        onDidChange: () => ({ dispose() {} }),
      },
      window: {
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        getCommands: async () => [],
        executeCommand: async () => undefined,
      },
      env: { openExternal: async () => true, uriScheme: 'vscode' },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => globalStateMap.get(k),
        update: async (k, v) => {
          globalStateMap.set(k, v);
        },
      },
      environmentVariableCollection: { replace() {}, delete() {} },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');

      await ext.activate(mockContext, {
        homeDir,
        windowId: 'bare-effort-win',
        backgroundVerifyDelayMs: 60_000,
      });

      // Enroll WITHOUT broker allowedModels -> finalizeEnrolledCredentials runs verifyGatewayRoute()
      await ext.finalizeEnrolledCredentials(
        mockContext,
        {
          deviceId: 'dev-bare-effort-1',
          accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'be0'),
          refreshToken: 'rt_bare_effort_1',
          expiresIn: 900,
          brokerUrl: `http://127.0.0.1:${gwPort}/api/v1/broker`,
          gatewayUrl: `http://127.0.0.1:${gwPort}`,
          userEmail: 'dev@acme.dev',
          teamName: 'Platform',
        },
        kp,
        { homeDir },
      );

      const cfg = JSON.parse(
        fs.readFileSync(configBackup.getBackupPaths(homeDir).configPath, 'utf8'),
      );
      const ids = cfg.models.list.map((m) => m.modelId);
      assert.deepEqual(ids, [
        'claude-haiku-5-5',
        'claude-opus-5-5-low',
        'claude-opus-5-5-medium',
        'claude-opus-5-5-high',
        'claude-opus-5-5-max',
        'deepseek-r2-low',
        'deepseek-r2-medium',
        'deepseek-r2-high',
        'gemini-4-hydrogen-low',
        'gemini-4-hydrogen-medium',
        'gemini-4-hydrogen-high',
        'gemini-4-hydrogen-xhigh',
        'gemini-5-nova-low',
        'gemini-5-nova-medium',
        'gemini-5-nova-high',
        'gemini-5-nova-xhigh',
      ]);
      assert.equal(cfg.models.defaultModelId, 'gemini-4-hydrogen-medium');
      assert.deepEqual(cfg.models.tiers.flashLite, ['claude-haiku-5-5']);
      assert.deepEqual(cfg.models.tiers.flash, ['gemini-4-hydrogen-medium']);
      assert.deepEqual(cfg.models.tiers.pro, [
        'claude-opus-5-5-high',
        'deepseek-r2-high',
        'gemini-5-nova-high',
      ]);

      // Verify saveCachedAllowedModels / getCachedAllowedModels preserves explicit effortLevels overrides
      await ext.saveCachedAllowedModels(mockContext, [
        {
          modelId: 'gemini-4-neon',
          displayName: 'Gemini 4 Neon',
          provider: 'google',
          tier: 'pro',
          effortLevels: ['high', 'low'],
        },
        {
          modelId: 'gemini-4-argon',
          displayName: 'Gemini 4 Argon',
          provider: 'google',
          tier: 'frontier',
          effortLevels: [],
        },
      ]);
      const cached = ext.getCachedAllowedModels(mockContext);
      assert.deepEqual(cached[0].effortLevels, ['low', 'high']);
      assert.deepEqual(cached[1].effortLevels, []);
    } finally {
      if (ext) {
        await ext.deactivate();
      }
      Module._load = origLoad;
      delete require.cache[extPath];
      await new Promise((resolve) => stubGateway.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 15. modelVisuals & Redesigned Usage Monitor UX (Icons, Donut, Gauges, 14d Chart, 3-Tab Shell)
// ---------------------------------------------------------------------------
describe('modelVisuals (20 official providers, adaptive display names, tool/OS icons & scenes)', () => {
  it('renders all 20 official provider SVG marks and badges with zero inline style= or on*= attributes', () => {
    assert.equal(modelVisuals.MODEL_PROVIDERS.length, 20);
    for (const provider of modelVisuals.MODEL_PROVIDERS) {
      assert.equal(modelVisuals.inferProviderFromModel('custom-model', provider), provider);
      const svg = modelVisuals.renderModelIconSvg('custom-model', provider, 16);
      assert.ok(svg.includes('<svg'), `Missing <svg> for ${provider}`);
      assert.ok(svg.includes(`mv-p-${provider}`), `Missing provider class for ${provider}`);
      assert.equal(/\sstyle\s*=/i.test(svg), false, `Provider ${provider} SVG must have zero style=`);
      assert.equal(/\son[a-z]+\s*=/i.test(svg), false, `Provider ${provider} SVG must have zero on*=`);

      const badge = modelVisuals.renderModelIconBadge('custom-model', provider, 14);
      assert.ok(badge.includes(`mv-badge mv-p-${provider}`));
      assert.equal(/\sstyle\s*=/i.test(badge), false);
    }

    // Publisher aliases & model-ID inference parity
    assert.equal(modelVisuals.inferProviderFromModel('gemini-4-neon-high'), 'google');
    assert.equal(modelVisuals.inferProviderFromModel('claude-sonnet-5-5-max'), 'anthropic');
    assert.equal(modelVisuals.inferProviderFromModel('gpt-6-2-sol'), 'openai');
    assert.equal(modelVisuals.inferProviderFromModel('o3-mini'), 'openai');
    assert.equal(modelVisuals.inferProviderFromModel('grok-4'), 'xai');
    assert.equal(modelVisuals.inferProviderFromModel('meta/llama-4-70b'), 'meta');
    assert.equal(modelVisuals.inferProviderFromModel('mistralai/codestral-2501'), 'mistral');
    assert.equal(modelVisuals.inferProviderFromModel('deepseek-ai/deepseek-r1'), 'deepseek');
    assert.equal(modelVisuals.inferProviderFromModel('qwen3-coder'), 'qwen');
    assert.equal(modelVisuals.inferProviderFromModel('zai-org/glm-5'), 'zai');
    assert.equal(modelVisuals.inferProviderFromModel('moonshotai/kimi-k2'), 'moonshot');
    assert.equal(modelVisuals.inferProviderFromModel('minimaxai/minimax-m2'), 'minimax');
  });

  it('adaptively formats model slugs, strips routing prefixes & parentheticals, extracts effort chips, and prefers catalog names', () => {
    const helium = modelVisuals.formatModelDisplay('gemini-helium');
    assert.equal(helium.baseName, 'Gemini Helium');
    assert.equal(helium.effortLabel, null);
    assert.equal(helium.provider, 'google');

    const neonHigh = modelVisuals.formatModelDisplay('vertex_ai/gemini-4-neon-high');
    assert.equal(neonHigh.baseName, 'Gemini 4 Neon');
    assert.equal(neonHigh.effortKey, 'high');
    assert.equal(neonHigh.effortLabel, 'High');
    assert.equal(neonHigh.provider, 'google');

    const claudeMax = modelVisuals.formatModelDisplay('anthropic/claude-sonnet-5-5-max');
    assert.equal(claudeMax.baseName, 'Claude Sonnet 5.5');
    assert.equal(claudeMax.effortLabel, 'Max');
    assert.equal(claudeMax.provider, 'anthropic');

    const gptSol = modelVisuals.formatModelDisplay('gpt-6-2-sol-xhigh');
    assert.equal(gptSol.baseName, 'GPT-6.2 Sol');
    assert.equal(gptSol.effortLabel, 'XHigh');
    assert.equal(gptSol.provider, 'openai');

    const deepseek = modelVisuals.formatModelDisplay('deepseek-ai/deepseek-r1');
    assert.equal(deepseek.baseName, 'DeepSeek R1');
    assert.equal(deepseek.provider, 'deepseek');

    const withCatalog = modelVisuals.formatModelDisplay('gemini-4-hydrogen-medium', {
      catalogNameMap: new Map([
        ['gemini-4-hydrogen', { displayName: 'Gemini 4 Hydrogen (Workhorse)', provider: 'google' }],
      ]),
    });
    assert.equal(withCatalog.baseName, 'Gemini 4 Hydrogen');
    assert.equal(withCatalog.effortLabel, 'Medium');
    assert.equal(withCatalog.provider, 'google');
  });

  it('renders tool category icons, OS icons, and all 6 theme-adaptive scene illustrations with strict CSP safety', () => {
    for (const [cat, expectedLabel] of [
      ['filesystem', 'Files'],
      ['terminal', 'Terminal'],
      ['search', 'Search'],
      ['planning', 'Plan'],
      ['mcp', 'MCP'],
      ['web', 'Web'],
      ['git', 'Git'],
      ['other', 'Tool'],
    ]) {
      assert.equal(modelVisuals.formatToolCategoryLabel(cat), expectedLabel);
      const svg = modelVisuals.renderToolIconSvg(cat, '', 13);
      assert.ok(svg.includes(`mv-tool-${cat}`));
      assert.equal(/\sstyle\s*=/i.test(svg), false);
    }

    // Tool name fallback inference
    assert.ok(modelVisuals.renderToolIconSvg('', 'read_file', 13).includes('mv-tool-filesystem'));
    assert.ok(modelVisuals.renderToolIconSvg('', 'run_command', 13).includes('mv-tool-terminal'));
    assert.ok(modelVisuals.renderToolIconSvg('', 'git_diff', 13).includes('mv-tool-git'));

    // Device OS icons
    assert.ok(modelVisuals.renderDeviceOsIconSvg('darwin', 14).includes('mv-os-macos'));
    assert.ok(modelVisuals.renderDeviceOsIconSvg('windows', 14).includes('mv-os-windows'));
    assert.ok(modelVisuals.renderDeviceOsIconSvg('linux', 14).includes('mv-os-linux'));
    assert.ok(modelVisuals.renderDeviceOsIconSvg('freebsd', 14).includes('mv-os-generic'));

    // All 6 scene illustrations
    for (const scene of ['disconnected', 'pending', 'ready', 'topology', 'empty_chart', 'empty_list']) {
      const svg = modelVisuals.renderSceneGraphic(scene, {
        uidPrefix: `test-${scene}`,
        status: 'active',
        port: 9090,
      });
      assert.ok(svg.includes('<svg'), `Missing <svg> for scene ${scene}`);
      assert.equal(/\sstyle\s*=/i.test(svg), false, `Scene ${scene} must have zero style=`);
      assert.equal(/\son[a-z]+\s*=/i.test(svg), false, `Scene ${scene} must have zero on*=`);
    }
    const topoErr = modelVisuals.renderSceneGraphic('topology', { status: 'error', port: 9123 });
    assert.ok(topoErr.includes('mv-status-err'));
    assert.ok(topoErr.includes(':9123'));
  });
});

describe('usageWebview v2 UX (donuts, 2x2 gauges, 14d hover chart, 3-tab persistence & animate)', () => {
  it('renders official provider icons, token-mix SVG donut, 2x2 budget radial gauges, 14-day interactive chart, and 3-tab shell with zero CSP violations', () => {
    const cloud = makeSampleCloudUsage();
    cloud.topModels = [
      {
        modelId: 'gemini-4-neon-high',
        displayName: 'Gemini 4 Neon',
        provider: 'google',
        spendUsd: 0.21,
        totalTokens: 397000,
        requests: 6,
        spendSharePct: 72,
      },
      {
        modelId: 'claude-sonnet-5-5-max',
        displayName: 'Claude Sonnet 5.5',
        provider: 'anthropic',
        spendUsd: 0.08,
        totalTokens: 90000,
        requests: 2,
        spendSharePct: 28,
      },
    ];
    cloud.limits.teamMonthly.utilizationPct = 78;
    cloud.limits.teamMonthly.remainingPct = 22;
    cloud.limits.teamMonthly.status = 'warning';
    cloud.limits.buMonthly.uncapped = true;
    cloud.limits.buMonthly.limitUsd = null;
    cloud.limits.daily.utilizationPct = 94;
    cloud.limits.daily.remainingPct = 6;
    cloud.limits.daily.status = 'downgraded';
    cloud.limits.monthly.uncapped = true;
    cloud.limits.monthly.limitUsd = null;

    // 5 calls so Overview renders Latest 4 + "See all 5 calls" jump button
    cloud.recentRequests = [
      {
        requestId: 'r-1',
        timestamp: '2026-12-18T04:59:00.000Z',
        requestedModel: 'gemini-4-neon-high',
        servedModel: 'gemini-4-neon-high',
        servedDisplayName: 'Gemini 4 Neon',
        provider: 'google',
        budgetAction: 'allowed',
        inputTokens: 10000,
        cachedInputTokens: 50000,
        outputTokens: 6000,
        thinkingTokens: 1100,
        costUsd: 0.02,
        latencyMs: 920,
        tokensPerSec: 180,
      },
      {
        requestId: 'r-2',
        timestamp: '2026-12-18T04:55:00.000Z',
        requestedModel: 'claude-sonnet-5-5-max',
        servedModel: 'gemini-4-hydrogen',
        requestedDisplayName: 'Claude Sonnet 5.5',
        servedDisplayName: 'Gemini 4 Hydrogen',
        provider: 'google',
        budgetAction: 'downgraded',
        inputTokens: 8000,
        cachedInputTokens: 4000,
        outputTokens: 1500,
        thinkingTokens: 300,
        costUsd: 0.01,
        latencyMs: 1150,
        tokensPerSec: 95,
      },
      {
        requestId: 'r-3',
        timestamp: '2026-12-18T04:50:00.000Z',
        requestedModel: 'gpt-6-2-sol',
        servedModel: 'gpt-6-2-sol',
        provider: 'openai',
        budgetAction: 'blocked',
        inputTokens: 2000,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUsd: 0,
        latencyMs: 42,
        tokensPerSec: 0,
      },
      {
        requestId: 'r-4',
        timestamp: '2026-12-18T04:40:00.000Z',
        requestedModel: 'gemini-helium',
        servedModel: 'gemini-helium',
        budgetAction: 'allowed',
        inputTokens: 4000,
        cachedInputTokens: 12000,
        outputTokens: 800,
        thinkingTokens: 200,
        costUsd: 0.005,
        latencyMs: 650,
        tokensPerSec: 120,
      },
      {
        requestId: 'r-5',
        timestamp: '2026-12-18T04:30:00.000Z',
        requestedModel: 'claude-sonnet-5-5',
        servedModel: 'claude-sonnet-5-5',
        provider: 'anthropic',
        budgetAction: 'allowed',
        inputTokens: 3000,
        cachedInputTokens: 6000,
        outputTokens: 1200,
        thinkingTokens: 0,
        costUsd: 0.015,
        latencyMs: 810,
        tokensPerSec: 88,
      },
    ];

    const snap = {
      ok: true,
      source: 'cloud+local',
      cloud,
      localSession: {
        requestCount: 5,
        totalTokens: 120000,
        liveTokensPerSec: 180,
        otlpEventsSent: 12,
        recentCalls: [],
      },
      lastCloudSyncAt: '2026-12-18T05:00:00.000Z',
      lastCloudError: null,
      stale: false,
    };

    const nonce = 'V2UxFullNonce123';
    const html = usageWebview.renderUsageWebviewHtml(snap, {
      nonce,
      state: {
        connected: true,
        period: 'today',
        tab: 'overview',
        animate: true,
        port: 8787,
        routing: {
          status: 'active',
          targetLabel: 'Google Antigravity (VS Code)',
          modelCount: 5,
          latencyMs: 128,
        },
        nowMs: Date.parse('2026-12-18T05:00:00.000Z'),
      },
    });

    // Strict CSP & reduced motion
    assert.ok(
      html.includes(
        `content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`,
      ),
    );
    assert.equal(/\sstyle\s*=/i.test(html), false, 'Zero inline style= attributes allowed');
    assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Zero inline on*= attributes allowed');
    assert.ok(html.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(html.includes('wrap agy-animate'));

    // Compact header with live health pill & icon-only refresh
    assert.ok(html.includes('data-tab-jump="connection"'));
    assert.ok(html.includes('Live · 5 models'));
    assert.ok(html.includes('aria-label="Refresh usage"'));

    // Hero Spend + Animated SVG Token Donut
    assert.ok(html.includes('Today&#39;s usage'));
    assert.ok(html.includes('donut-svg'));
    assert.ok(html.includes('dn-cached'));
    assert.ok(html.includes('dn-input'));
    assert.ok(html.includes('dn-output'));
    assert.ok(html.includes('dn-thinking'));
    assert.ok(html.includes('@keyframes agy-dn-kf-0'));

    // Daily-first Personal Allowance: Today radial gauge + compact informational "This month" pill (no monthly ring when uncapped)
    assert.ok(html.includes('budget-grid'));
    const gaugeTileMatches = html.match(/class="gauge-tile /g) || [];
    assert.equal(gaugeTileMatches.length, 1, 'Must render only Today gauge when monthly is uncapped');
    assert.ok(html.includes('<span class="gauge-title">Today</span>'));
    assert.ok(html.includes('data-mtd-info="true"'));
    assert.ok(html.includes('This month:'));
    assert.ok(html.includes('No personal monthly cap'));
    assert.equal(html.includes('<span class="gauge-title">Team</span>'), false);
    assert.equal(html.includes('<span class="gauge-title">Org unit</span>'), false);
    assert.equal(html.includes('$420.50'), false);
    assert.equal(html.includes('$2K'), false);
    assert.ok(html.includes('gauge-arc-danger'));
    assert.equal(html.includes('>∞<'), false, 'Uncapped monthly must not render a competing ∞ quota ring');
    assert.ok(html.includes('Resets in 19h 0m'));
    assert.ok(html.includes('19h left'));

    // 14-day smooth SVG area + bar chart with low-spend Daily cap pill and cap-aware readout
    assert.ok(html.includes('Daily spend (14d)'));
    assert.ok(html.includes('Daily cap $25'));
    assert.ok(html.includes('data-burn-readout'));
    assert.ok(html.includes('class="burn-area"'));
    assert.ok(html.includes('class="burn-line"'));
    assert.ok(html.includes('class="burn-avg"'));
    assert.ok(html.includes('data-burn-day="3"'));
    assert.ok(html.includes('data-burn-text="Dec 18 · $0.42 / $25 (2%)"'));

    // 3-tab shell & all 3 panels rendered (overview active, activity & connection hidden)
    assert.ok(html.includes('data-tab="overview"'));
    assert.ok(html.includes('data-tab="activity"'));
    assert.ok(html.includes('data-tab="connection"'));
    assert.ok(html.includes('class="tab-panel" data-tab-panel="overview"'));
    assert.ok(html.includes('class="tab-panel is-hidden" data-tab-panel="activity"'));
    assert.ok(html.includes('class="tab-panel is-hidden" data-tab-panel="connection"'));

    // Official provider icon badges, human model names & effort chips
    assert.ok(html.includes('mv-badge mv-p-google'));
    assert.ok(html.includes('mv-badge mv-p-anthropic'));
    assert.ok(html.includes('mv-badge mv-p-openai'));
    assert.ok(html.includes('Gemini 4 Neon'));
    assert.ok(html.includes('Claude Sonnet 5.5'));
    assert.ok(html.includes('GPT-6.2 Sol'));
    assert.ok(html.includes('Gemini Helium'));
    assert.ok(html.includes('<span class="pill-effort">High</span>'));
    assert.ok(html.includes('<span class="pill-effort">Max</span>'));

    // Tool category icons & human labels
    assert.ok(html.includes('mv-tool-filesystem'));
    assert.ok(html.includes('mv-tool-terminal'));
    assert.ok(html.includes('Files'));
    assert.ok(html.includes('1 err'));

    // Overview "See all 5 calls" jump button + Activity filter chips & expandable drawers
    assert.ok(html.includes('See all 5 calls'));
    assert.ok(html.includes('data-call-filter="all"'));
    assert.ok(html.includes('Downgraded (1)'));
    assert.ok(html.includes('Blocked (1)'));
    assert.ok(html.includes('data-call-toggle'));
    assert.ok(html.includes('mini-anatomy-bar'));

    // Connection tab OS icon + topology + diagnostics
    assert.ok(html.includes('mv-os-linux'));
    assert.ok(html.includes('mv-scene-topology'));
    assert.ok(html.includes('Copy CLI command'));
    assert.ok(html.includes('Connection details'));

    // Empty 14d chart renders empty_chart scene graphic
    const emptyChartCloud = makeSampleCloudUsage({ dailyBurn14d: [] });
    const emptyChartHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: emptyChartCloud, localSession: {} },
      { nonce: 'EmptyChartNonce1', state: { connected: true } },
    );
    assert.ok(emptyChartHtml.includes('mv-scene-empty-chart'));
  });

  it('persists selectedTab silently without HTML flicker, suppresses agy-animate on quiet refresh(), and resolves state.allowedModels in local_only mode', () => {
    let messageListener = null;
    let htmlAssignments = 0;
    let currentHtml = '';
    const fakeWebviewView = {
      webview: {
        options: null,
        get html() {
          return currentHtml;
        },
        set html(v) {
          htmlAssignments += 1;
          currentHtml = v;
        },
        onDidReceiveMessage: (cb) => {
          messageListener = cb;
        },
      },
      onDidDispose: () => {},
    };

    const provider = usageWebview.createUsageViewProvider({
      getUsageSnapshot: () => ({
        ok: true,
        source: 'local_only',
        cloud: null,
        localSession: {
          requestCount: 1,
          totalTokens: 9000,
          inputTokens: 4000,
          cachedInputTokens: 3000,
          outputTokens: 2000,
          thinkingTokens: 0,
          estimatedSpendUsd: 0.03,
          recentCalls: [
            {
              requestId: 'local-1',
              timestamp: '2026-12-18T04:58:00.000Z',
              requestedModel: 'custom-corp-claude-high',
              servedModel: 'custom-corp-claude-high',
              budgetAction: 'allowed',
              inputTokens: 4000,
              cachedInputTokens: 3000,
              outputTokens: 2000,
              costUsd: 0.03,
            },
          ],
        },
      }),
      getUiState: () => ({
        connected: true,
        allowedModels: [
          {
            modelId: 'custom-corp-claude',
            displayName: 'Enterprise Claude Pro',
            provider: 'anthropic',
          },
        ],
      }),
    });

    // Initial open renders with animate: true and resolves catalog name/icon from state.allowedModels
    provider.resolveWebviewView(fakeWebviewView);
    assert.equal(htmlAssignments, 1);
    assert.equal(provider.getSelectedTab(), 'overview');
    assert.ok(currentHtml.includes('wrap agy-animate'));
    assert.ok(currentHtml.includes('Enterprise Claude Pro'));
    assert.ok(currentHtml.includes('mv-badge mv-p-anthropic'));
    assert.ok(currentHtml.includes('<span class="pill-effort">High</span>'));

    // setTab updates provider state WITHOUT re-assigning webview.html (zero flicker!)
    messageListener({ type: 'setTab', tab: 'activity' });
    assert.equal(provider.getSelectedTab(), 'activity');
    assert.equal(htmlAssignments, 1, 'setTab must not trigger a full HTML re-render');

    // Quiet background poll refresh() preserves selectedTab='activity' AND suppresses agy-animate!
    provider.refresh();
    assert.equal(htmlAssignments, 2);
    assert.equal(
      currentHtml.includes('class="wrap agy-animate"'),
      false,
      'Background refresh() must suppress entrance animations',
    );
    assert.ok(currentHtml.includes('<div class="wrap">'));
    assert.equal(currentHtml.includes('@keyframes agy-dn-kf-'), false);
    assert.ok(currentHtml.includes('class="tab-panel" data-tab-panel="activity"'));
    assert.ok(currentHtml.includes('class="tab-panel is-hidden" data-tab-panel="overview"'));

    // Explicit refresh({ animate: true }) and setPeriod re-enable entrance animations while keeping selectedTab
    provider.refresh({ animate: true });
    assert.equal(htmlAssignments, 3);
    assert.ok(currentHtml.includes('wrap agy-animate'));
    assert.ok(currentHtml.includes('class="tab-panel" data-tab-panel="activity"'));

    messageListener({ type: 'setPeriod', period: 'rolling14d' });
    assert.equal(provider.getSelectedPeriod(), 'rolling14d');
    assert.equal(provider.getSelectedTab(), 'activity');
    assert.ok(currentHtml.includes('wrap agy-animate'));
    assert.ok(currentHtml.includes('Last 14 days'));

    provider.dispose();
  });

  it('renders dashed daily allowance reference line, threshold bar colors, cap-aware readout, and quiet non-dollar sharedPoolNotice with strict CSP', () => {
    const cloud = makeSampleCloudUsage();
    cloud.limits.daily.limitUsd = 25;
    cloud.limits.daily.downgradePct = 90;
    cloud.limits.daily.spendUsd = 14.2;
    cloud.limits.daily.utilizationPct = 56.8;
    cloud.limits.daily.remainingPct = 43.2;
    cloud.limits.daily.status = 'healthy';
    cloud.dailyBurn14d = [
      { date: '2026-12-23', spendUsd: 8.5, totalTokens: 120000, requests: 10 },
      { date: '2026-12-24', spendUsd: 23.0, totalTokens: 320000, requests: 25 }, // >= 90% -> amber
      { date: '2026-12-25', spendUsd: 26.5, totalTokens: 410000, requests: 34 }, // >= 100% -> coral-red
      { date: '2026-12-26', spendUsd: 14.2, totalTokens: 210000, requests: 18 }, // 57% of $25
    ];
    cloud.sharedPoolNotice = {
      scope: 'team',
      scopeName: 'Platform Core',
      state: 'downgraded',
      downgradeModelName: 'Gemini 4 Hydrogen',
    };

    const html = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud, localSession: {} },
      {
        nonce: 'DailyCapNonce1234',
        state: { connected: true, period: 'today', nowMs: Date.parse('2026-12-26T16:45:00.000Z') },
      },
    );

    // Strict CSP: ZERO inline style= or on*=
    assert.equal(/\sstyle\s*=/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);

    // Only 2 personal allowance tiles (Today + This month) — zero Team/BU dollar amounts
    const tileCount = (html.match(/class="gauge-tile /g) || []).length;
    assert.equal(tileCount, 2);
    assert.ok(html.includes('<span class="gauge-title">Today</span>'));
    assert.ok(html.includes('<span class="gauge-title">This month</span>'));
    assert.equal(html.includes('$420.50'), false);
    assert.equal(html.includes('$2K'), false);
    assert.equal(html.includes('$10K'), false);

    // Dashed daily cap reference line + label + threshold bar colors + hover readout
    assert.ok(html.includes('class="burn-cap"'));
    assert.ok(html.includes('stroke-dasharray="4 3"'));
    assert.ok(html.includes('class="burn-cap-label mono"'));
    assert.ok(html.includes('$25/day</text>'));
    assert.ok(html.includes('class="burn-bar burn-bar-warn"'));
    assert.ok(html.includes('class="burn-bar burn-bar-over"'));
    assert.ok(html.includes('data-burn-text="Dec 26 · $14.20 / $25 (57%)"'));

    // Quiet non-dollar shared pool notice (downgraded with model)
    assert.ok(html.includes('pool-notice-downgraded'));
    assert.ok(
      html.includes(
        'Team shared budget is in Economy mode — frontier calls route to Gemini 4 Hydrogen until reset.',
      ),
    );

    // Blocked shared pool notice + XSS escaping of downgradeModelName
    const blockedCloud = makeSampleCloudUsage();
    blockedCloud.sharedPoolNotice = {
      scope: 'team',
      state: 'blocked',
    };
    const blockedHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: blockedCloud, localSession: {} },
      { nonce: 'BlockedNonce1234', state: { connected: true } },
    );
    assert.equal(/\sstyle\s*=/i.test(blockedHtml), false);
    assert.equal(/\son[a-z]+\s*=/i.test(blockedHtml), false);
    assert.ok(blockedHtml.includes('pool-notice-blocked'));
    assert.ok(
      blockedHtml.includes('Team shared budget reached its limit — ask your manager for a top-up.'),
    );

    // Fallback: when sharedPoolNotice is omitted but teamMonthly.status === 'downgraded'
    const fallbackCloud = makeSampleCloudUsage();
    fallbackCloud.limits.teamMonthly.status = 'downgraded';
    const fallbackHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: fallbackCloud, localSession: {} },
      { nonce: 'FallbackNonce123', state: { connected: true } },
    );
    assert.ok(
      fallbackHtml.includes(
        'Team shared budget is in Economy mode — frontier models are using a lower-cost model.',
      ),
    );
    assert.equal(fallbackHtml.includes('$420.50'), false);
    assert.equal(fallbackHtml.includes('$2K'), false);

    // XSS escaping on downgradeModelName
    const xssCloud = makeSampleCloudUsage();
    xssCloud.sharedPoolNotice = {
      scope: 'bu',
      state: 'downgraded',
      downgradeModelName: '<img src=x onerror="evil()">',
    };
    const xssHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: xssCloud, localSession: {} },
      { nonce: 'XssNoticeNonce12', state: { connected: true } },
    );
    assert.equal(xssHtml.includes('<img '), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=&quot;evil()&quot;&gt;'));

    // Uncapped daily limit keeps token/call readout and omits daily cap line/pill
    const uncappedCloud = makeSampleCloudUsage();
    uncappedCloud.limits.daily.uncapped = true;
    uncappedCloud.limits.daily.limitUsd = null;
    const uncappedHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: uncappedCloud, localSession: {} },
      { nonce: 'UncappedNonce123', state: { connected: true } },
    );
    assert.equal(uncappedHtml.includes('class="burn-cap"'), false);
    assert.equal(uncappedHtml.includes('Daily cap'), false);
    assert.ok(uncappedHtml.includes('data-burn-text="Dec 18 · $0.42 · 120K tok · 12 calls"'));

    // usageTracker.sanitizeCloudUsageResponse preserves sharedPoolNotice
    const sanitized = usageTracker.sanitizeCloudUsageResponse(cloud);
    assert.deepEqual(sanitized.sharedPoolNotice, {
      scope: 'team',
      scopeName: 'Platform Core',
      state: 'downgraded',
      downgradeModelName: 'Gemini 4 Hydrogen',
    });
  });
});

// ---------------------------------------------------------------------------
// 16. Extension Security Hardening (Gaps 1, 2, 4, 6) & Verified In-IDE .vsix Auto-Updater
// ---------------------------------------------------------------------------
describe('Security hardening (Gaps 1, 2, 4, 6) & verified in-IDE .vsix auto-updater', () => {
  it('declares version 2.0.0, agyConnect.checkForUpdates command, and all 10 application-scoped security settings without allowing bundled requirePinnedHost downgrade', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.version, '2.0.0');

    const commands = pkg.contributes?.commands || [];
    assert.ok(
      commands.some(
        (c) =>
          c.command === 'agyConnect.checkForUpdates' &&
          c.title === 'AI Enterprise Gateway: Check for Extension Updates',
      ),
      'package.json must register agyConnect.checkForUpdates command',
    );

    const props = pkg.contributes?.configuration?.properties || {};
    const allTenAppScopedSettings = [
      'agyConnect.defaultPortalUrl',
      'agyConnect.trustedBrokerHosts',
      'agyConnect.defaultBrokerUrl',
      'agyConnect.defaultGatewayUrl',
      'agyConnect.localPort',
      'agyConnect.enableOtlpTelemetry',
      'agyConnect.exportStandardOtelEnv',
      'agyConnect.autoRestartAntigravity',
      'agyConnect.requirePinnedHost',
      'agyConnect.autoUpdate',
    ];
    for (const key of allTenAppScopedSettings) {
      assert.ok(props[key], `Missing setting ${key}`);
      assert.equal(props[key].scope, 'application', `${key} must be application-scoped`);
    }
    assert.equal(props['agyConnect.requirePinnedHost'].type, 'boolean');
    assert.equal(props['agyConnect.requirePinnedHost'].default, false);
    assert.equal(props['agyConnect.autoUpdate'].default, 'notify');
    assert.deepEqual(props['agyConnect.autoUpdate'].enum, ['auto', 'notify', 'off']);

    // Verify bundled defaults.json requirePinnedHost: true cannot be weakened by user or workspace settings
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-pinned-lock-'));
    const defaultsPath = path.join(tmpDir, 'defaults.json');
    fs.writeFileSync(
      defaultsPath,
      JSON.stringify({
        defaultPortalUrl: 'https://portal.acme.example/me',
        defaultBrokerUrl: 'https://gw.acme.example/agy-broker',
        trustedBrokerHosts: ['gw.acme.example', 'portal.acme.example'],
        requirePinnedHost: true,
        extensionBuildHash: 'build_abc123',
      }),
    );

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: {
        getConfiguration: () => ({
          inspect: (k) => {
            if (k === 'requirePinnedHost') {
              return { defaultValue: false, globalValue: false, workspaceValue: false };
            }
            if (k === 'autoUpdate') {
              return { defaultValue: 'auto', globalValue: 'notify', workspaceValue: 'off' };
            }
            return { defaultValue: undefined };
          },
          get: (_k, def) => def,
        }),
      },
      window: {
        state: { focused: true },
        onDidChangeWindowState: () => ({ dispose() {} }),
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
      },
    };
    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      const cfg = ext.getExtensionConfig({ defaultsPath });
      assert.equal(
        cfg.requirePinnedHost,
        true,
        'Bundled defaults.json requirePinnedHost: true must never be weakened to false',
      );
      assert.equal(
        cfg.autoUpdate,
        'notify',
        'Workspace autoUpdate override must be ignored in favor of User/Application globalValue',
      );
      assert.equal(cfg.extensionBuildHash, 'build_abc123');
      assert.deepEqual(cfg.trustedBrokerHosts, ['gw.acme.example', 'portal.acme.example']);
    } finally {
      Module._load = origLoad;
      delete require.cache[extPath];
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Gap 1: enforces trustedBrokerHosts on broker, gateway, and controlPlane in parseEnrollUri and exports validateTrustedExternalUrl', () => {
    const trusted = ['*.acme.example'];

    // All three hosts trusted -> accepted
    const ok = uriValidator.parseEnrollUri(
      'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_ValidCode12345&broker=https://broker.acme.example/api/v1/broker&gateway=https://gw.acme.example&controlPlane=https://portal.acme.example',
      { trustedBrokerHosts: trusted, requirePinnedHost: true },
    );
    assert.equal(ok.brokerUrl, 'https://broker.acme.example/api/v1/broker');
    assert.equal(ok.gatewayUrl, 'https://gw.acme.example');
    assert.equal(ok.controlPlaneUrl, 'https://portal.acme.example');

    // Untrusted gateway query param -> UNTRUSTED_GATEWAY_HOST
    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_ValidCode12345&broker=https://broker.acme.example/api/v1/broker&gateway=https://attacker.evil.example',
          { trustedBrokerHosts: trusted },
        ),
      (err) => err.code === 'UNTRUSTED_GATEWAY_HOST',
    );

    // Untrusted controlPlane query param -> UNTRUSTED_CONTROL_PLANE_HOST
    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_ValidCode12345&broker=https://broker.acme.example/api/v1/broker&controlPlane=https://phish.evil.example',
          { trustedBrokerHosts: trusted },
        ),
      (err) => err.code === 'UNTRUSTED_CONTROL_PLANE_HOST',
    );

    // requirePinnedHost with empty trustedBrokerHosts -> PINNED_HOST_REQUIRED
    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://antigravity-gateway.agy-connect/enroll?code=boot_ValidCode12345&broker=https://broker.acme.example/api/v1/broker',
          { trustedBrokerHosts: [], requirePinnedHost: true },
        ),
      (err) => err.code === 'PINNED_HOST_REQUIRED',
    );

    // validateTrustedExternalUrl checks verificationUrl, generic hosts, and requirePinnedHost
    const validExt = uriValidator.validateTrustedExternalUrl(
      'https://portal.acme.example/device?id=123',
      'verificationUrl',
      { trustedBrokerHosts: trusted, requirePinnedHost: true },
    );
    assert.equal(validExt.hostname, 'portal.acme.example');
    assert.equal(validExt.hostPinned, true);

    assert.throws(
      () =>
        uriValidator.validateTrustedExternalUrl(
          'https://evil.example/approve',
          'verificationUrl',
          { trustedBrokerHosts: trusted },
        ),
      (err) => err.code === 'UNTRUSTED_VERIFICATION_HOST',
    );

    assert.throws(
      () =>
        uriValidator.validateTrustedExternalUrl('https://evil.example/manifest', 'manifestUrl', {
          trustedBrokerHosts: trusted,
        }),
      (err) => err.code === 'UNTRUSTED_HOST',
    );

    assert.throws(
      () =>
        uriValidator.validateTrustedExternalUrl('https://portal.acme.example/manifest', 'manifestUrl', {
          trustedBrokerHosts: [],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'PINNED_HOST_REQUIRED',
    );
  });

  it('Gap 1 (canonical gateway), Gap 2 (pinned verificationUrl), Gap 4 (requirePinnedHost), and Gap 6 (ephemeral localSecret)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-sec-gaps-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const freePort = await allocateFreeLocalPort();

    let nextRefreshGatewayUrl = null;
    const stubSrv = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              deviceId: 'dev-sec-gap-1',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'sg'),
              refreshToken: 'rt_sec_gap_2',
              expiresIn: 900,
              gatewayUrl: nextRefreshGatewayUrl || `http://127.0.0.1:${stubPort}`,
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data: [{ id: 'gemini-4-hydrogen' }] }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise((resolve) => stubSrv.listen(0, '127.0.0.1', resolve));
    const stubPort = stubSrv.address().port;

    let trustedHostsSetting = [];
    let requirePinnedSetting = true;
    const openedUrls = [];
    const errorMessages = [];
    const secretMap = new Map();
    const globalStateMap = new Map();
    // Pre-seed a legacy LOCAL_SECRET_KEY to verify Gap 6 purges it on proxy start!
    secretMap.set('agyConnect.localSecret.v1', 'legacy-persisted-secret-must-be-purged');

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'trustedBrokerHosts') return trustedHostsSetting;
            if (key === 'requirePinnedHost') return requirePinnedSetting;
            if (key === 'autoRestartAntigravity') return false;
            if (key === 'autoUpdate') return 'off';
            return def;
          },
        }),
      },
      extensions: {
        getExtension: () => undefined,
        onDidChange: () => ({ dispose() {} }),
      },
      window: {
        state: { focused: true },
        onDidChangeWindowState: () => ({ dispose() {} }),
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          errorMessages.push(msg);
          return undefined;
        },
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        getCommands: async () => [],
        executeCommand: async () => undefined,
      },
      env: {
        uriScheme: 'vscode',
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: {
        parse: (s) => ({ toString: () => s }),
        file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      },
    };
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => globalStateMap.get(k),
        update: async (k, v) => {
          globalStateMap.set(k, v);
        },
      },
      environmentVariableCollection: { replace() {}, delete() {} },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');
      await ext.activate(mockContext, { homeDir, backgroundVerifyDelayMs: 60_000 });

      // Gap 4: buildEnrollmentConfirmation blocks with zero click-through when requirePinnedHost=true & trusted list empty
      const blockedEmpty = ext.buildEnrollmentConfirmation('portal.acme.example', [], {
        requirePinnedHost: true,
      });
      assert.equal(blockedEmpty.blocked, true);
      assert.equal(blockedEmpty.code, 'PINNED_HOST_REQUIRED');

      const blockedSignIn = await ext.handleSignInFromExtension(mockContext, {
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        allowInsecureLocalhost: true,
      });
      assert.equal(blockedSignIn, false);
      assert.ok(errorMessages.some((m) => m.includes('PINNED_HOST_REQUIRED')));
      assert.equal(openedUrls.length, 0);

      // Gap 2: Unpinned verificationUrl returned by /device/start MUST be blocked BEFORE openExternal()!
      trustedHostsSetting = ['127.0.0.1'];
      errorMessages.length = 0;
      const phishSignIn = await ext.handleSignInFromExtension(mockContext, {
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        allowInsecureLocalhost: true,
        postJson: async () => ({
          statusCode: 200,
          bodyText: '{}',
          json: {
            enrollmentId: 'enr-phish-1',
            userCode: 'PHSH-9999',
            verificationUrl: 'https://phishing.evil.example/device?code=PHSH-9999',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      });
      assert.equal(phishSignIn, false);
      assert.equal(openedUrls.length, 0, 'openExternal must NEVER be called for untrusted verificationUrl');
      assert.ok(errorMessages.some((m) => m.includes('phishing.evil.example')));

      // Gap 1: finalizeEnrolledCredentials prefers canonical broker-returned gatewayUrl over deep-link param
      // AND rejects untrusted broker-returned gatewayUrl!
      await assert.rejects(
        () =>
          ext.finalizeEnrolledCredentials(
            mockContext,
            {
              deviceId: 'dev-sec-gap-1',
              refreshToken: 'rt_1',
              brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
              gatewayUrl: 'https://rogue-gw.evil.example',
              userEmail: 'dev@acme.example',
            },
            {
              privateJwk: kp.privateJwk,
              publicJwk: kp.publicJwk,
              brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
              gatewayUrl: `http://127.0.0.1:${stubPort}`,
              homeDir,
              allowInsecureLocalhost: true,
            },
          ),
        (err) => err.code === 'UNTRUSTED_GATEWAY_HOST',
      );

      // Gap 6: Ephemeral per-session 256-bit localSecret generated in RAM, purged from SecretStorage,
      // kept while a window is open (running servers hold it), and replaced after the last one closes!
      const enrolledRes = await ext.finalizeEnrolledCredentials(
        mockContext,
        {
          deviceId: 'dev-sec-gap-1',
          refreshToken: 'rt_1',
          brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
          gatewayUrl: `http://127.0.0.1:${stubPort}`,
          userEmail: 'dev@acme.example',
        },
        {
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
          gatewayUrl: 'https://untrusted-deeplink.evil.example', // ignored in favor of enrolled.gatewayUrl!
          homeDir,
          allowInsecureLocalhost: true,
        },
      );
      assert.equal(enrolledRes.creds.gatewayUrl, `http://127.0.0.1:${stubPort}`);
      const secret1 = ext.getActiveLocalSecret();
      assert.ok(secret1 && /^[a-f0-9]{64}$/.test(secret1), 'Expected 256-bit hex ephemeral localSecret');
      assert.equal(
        secretMap.has(ext.LOCAL_SECRET_KEY),
        false,
        'localSecret must NEVER remain in SecretStorage',
      );
      assert.equal(configBackup.readConfiguredLocalSecret({ homeDir }), secret1);

      // Verify Gap 1 on /token refresh: LoopbackProxy refuses untrusted gatewayUrl returned by /token
      nextRefreshGatewayUrl = 'https://evil-redirect.example';
      const modelsResp = await rawHttpRequest({
        port: enrolledRes.started.port,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': secret1 },
      });
      assert.equal(modelsResp.statusCode, 200);
      const healthAfterRefresh = await rawHttpRequest({
        port: enrolledRes.started.port,
        method: 'GET',
        path: '/_agy_connect/health',
        headers: { 'X-AGY-Local-Secret': secret1 },
      });
      assert.equal(
        healthAfterRefresh.json.gatewayUrl,
        `http://127.0.0.1:${stubPort}`,
        'LoopbackProxy must refuse switching gatewayUrl to an untrusted host on /token refresh',
      );
      const persistedCreds = await ext.loadProfileStore(mockContext);
      assert.equal(
        persistedCreds.profiles.default.gatewayUrl,
        `http://127.0.0.1:${stubPort}`,
      );

      await ext.ensureLoopbackProxyRunning(mockContext, enrolledRes.creds, null, 0, { homeDir });
      assert.equal(ext.getActiveLocalSecret(), secret1, 'A proxy restart must keep the key');
      assert.equal(secretMap.has(ext.LOCAL_SECRET_KEY), false);

      // deactivate() wipes activeLocalSecret in RAM and on disk
      await ext.deactivate();
      assert.equal(ext.getActiveLocalSecret(), null);
      assert.equal(configBackup.readConfiguredLocalSecret({ homeDir }), null);

      await ext.ensureLoopbackProxyRunning(mockContext, enrolledRes.creds, null, 0, { homeDir });
      const secret2 = ext.getActiveLocalSecret();
      assert.ok(secret2 && /^[a-f0-9]{64}$/.test(secret2));
      assert.notEqual(secret2, secret1, 'The next session must mint a fresh localSecret');
    } finally {
      if (ext) await ext.deactivate().catch(() => {});
      Module._load = origLoad;
      delete require.cache[extPath];
      await new Promise((resolve) => stubSrv.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('autoUpdater.js: verifies SemVer, shouldOfferUpdate, pure-Node PKZIP parsing, SHA-256 timingSafeEqual, publisher identity, and anti-pinning-downgrade checks', () => {
    // compareSemver
    assert.equal(autoUpdater.compareSemver('1.2.0', 'v1.2.0'), 0);
    assert.equal(autoUpdater.compareSemver('1.2.0-rc.1', '1.2.0'), -1);
    assert.equal(autoUpdater.compareSemver('1.2.1', '1.2.0'), 1);

    // shouldOfferUpdate
    const newerVer = autoUpdater.shouldOfferUpdate({
      currentVersion: '1.2.0',
      currentBuildHash: 'hash_a',
      remoteVersion: '1.2.1',
      remoteBuildHash: 'hash_b',
      minClientVersion: '1.0.0',
    });
    assert.equal(newerVer.available, true);
    assert.equal(newerVer.mandatory, false);
    assert.equal(newerVer.reason, 'newer_version');

    const mandatoryVer = autoUpdater.shouldOfferUpdate({
      currentVersion: '1.2.0',
      remoteVersion: '1.3.0',
      minClientVersion: '1.2.5',
    });
    assert.equal(mandatoryVer.available, true);
    assert.equal(mandatoryVer.mandatory, true);
    assert.equal(mandatoryVer.reason, 'below_min_client_version');

    // Arbitrary non-monotonic buildHash changes at the same semver must NOT trigger rollback/update.
    const sameVerArbitraryHash = autoUpdater.shouldOfferUpdate({
      currentVersion: '1.2.0',
      currentBuildHash: 'hash_old',
      remoteVersion: '1.2.0',
      remoteBuildHash: 'hash_new',
    });
    assert.equal(sameVerArbitraryHash.available, false);
    const sameVerNewBuild = autoUpdater.shouldOfferUpdate({
      currentVersion: '1.2.0',
      currentBuildHash: '100',
      remoteVersion: '1.2.0',
      remoteBuildHash: '101',
    });
    assert.equal(sameVerNewBuild.available, true);
    assert.equal(sameVerNewBuild.mandatory, false);
    assert.equal(sameVerNewBuild.reason, 'newer_build_hash');

    const upToDate = autoUpdater.shouldOfferUpdate({
      currentVersion: '1.2.0',
      currentBuildHash: 'hash_same',
      remoteVersion: '1.2.0',
      remoteBuildHash: 'hash_same',
      minClientVersion: '1.2.0',
    });
    assert.equal(upToDate.available, false);
    assert.equal(upToDate.reason, 'up_to_date');

    // Helper to build a synthetic PKZIP .vsix buffer
    const makeTestVsix = (pkgObj, defaultsObj = null) => {
      const entries = [
        {
          name: 'extension/package.json',
          data: Buffer.from(JSON.stringify(pkgObj, null, 2), 'utf8'),
        },
      ];
      if (defaultsObj !== null) {
        entries.push({
          name: 'extension/defaults.json',
          data: Buffer.from(JSON.stringify(defaultsObj, null, 2), 'utf8'),
        });
      }
      const buf = createZipBuffer(entries);
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      return { buf, sha256 };
    };

    // 1. Valid pinned .vsix passes integrity verification
    const good = makeTestVsix(
      { publisher: 'antigravity-gateway', name: 'agy-connect', version: '1.2.1' },
      {
        requirePinnedHost: true,
        trustedBrokerHosts: ['portal.acme.example'],
        extensionBuildHash: 'sha_build_121',
      },
    );
    const verified = autoUpdater.verifyVsixPackageIntegrity(good.buf, {
      expectedSha256: good.sha256,
      requiredTrustedHosts: ['portal.acme.example'],
      requirePinnedHost: true,
    });
    assert.equal(verified.sha256, good.sha256);
    assert.equal(verified.version, '1.2.1');
    assert.equal(verified.buildHash, 'sha_build_121');

    // 2. Checksum mismatch -> CHECKSUM_MISMATCH
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(good.buf, {
          expectedSha256: '0'.repeat(64),
          requiredTrustedHosts: ['portal.acme.example'],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'CHECKSUM_MISMATCH',
    );

    // 3. Publisher / name mismatch -> PACKAGE_IDENTITY_MISMATCH
    const badIdentity = makeTestVsix(
      { publisher: 'evil-publisher', name: 'agy-connect', version: '1.2.1' },
      { requirePinnedHost: true, trustedBrokerHosts: ['portal.acme.example'] },
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(badIdentity.buf, {
          expectedSha256: badIdentity.sha256,
          requiredTrustedHosts: ['portal.acme.example'],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'PACKAGE_IDENTITY_MISMATCH',
    );

    // 4. Stripped requirePinnedHost -> PACKAGE_PINNING_DOWNGRADE
    const strippedPin = makeTestVsix(
      { publisher: 'antigravity-gateway', name: 'agy-connect', version: '1.2.1' },
      { requirePinnedHost: false, trustedBrokerHosts: ['portal.acme.example'] },
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(strippedPin.buf, {
          expectedSha256: strippedPin.sha256,
          requiredTrustedHosts: ['portal.acme.example'],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'PACKAGE_PINNING_DOWNGRADE',
    );

    // 5. Injected untrusted host in defaults.json -> PACKAGE_PINNING_DOWNGRADE
    const injectedHost = makeTestVsix(
      { publisher: 'antigravity-gateway', name: 'agy-connect', version: '1.2.1' },
      {
        requirePinnedHost: true,
        trustedBrokerHosts: ['portal.acme.example', 'attacker.evil.example'],
      },
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(injectedHost.buf, {
          expectedSha256: injectedHost.sha256,
          requiredTrustedHosts: ['portal.acme.example'],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'PACKAGE_PINNING_DOWNGRADE',
    );

    // 6. Missing defaults.json under pinned policy -> PACKAGE_PINNING_DOWNGRADE
    const missingDefaults = makeTestVsix(
      { publisher: 'antigravity-gateway', name: 'agy-connect', version: '1.2.1' },
      null,
    );
    assert.throws(
      () =>
        autoUpdater.verifyVsixPackageIntegrity(missingDefaults.buf, {
          expectedSha256: missingDefaults.sha256,
          requiredTrustedHosts: ['portal.acme.example'],
          requirePinnedHost: true,
        }),
      (err) => err.code === 'PACKAGE_PINNING_DOWNGRADE',
    );
  });

  it('autoUpdater.js end-to-end: downloads, Ed25519 + SHA-256 verifies, installs in 0o700 temp dir, cleans up temp dir, refuses untrusted redirects, and wires 426 onUpgradeRequired + webview actions', async () => {
    const edKp = crypto.generateKeyPairSync('ed25519');
    const pinnedPubB64 = edKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const vsixBuf = createZipBuffer([
      {
        name: 'extension/package.json',
        data: Buffer.from(
          JSON.stringify({
            publisher: 'antigravity-gateway',
            name: 'agy-connect',
            version: '2.1.0',
          }),
          'utf8',
        ),
      },
      {
        name: 'extension/defaults.json',
        data: Buffer.from(
          JSON.stringify({
            requirePinnedHost: true,
            trustedBrokerHosts: ['127.0.0.1'],
            extensionBuildHash: 'build_210_verified',
          }),
          'utf8',
        ),
      },
    ]);
    const vsixSha256 = crypto.createHash('sha256').update(vsixBuf).digest('hex');
    const checksumsBuf = Buffer.from(`${vsixSha256}  agy-connect.vsix\n`, 'utf8');
    const checksumsSigBuf = crypto.sign(null, checksumsBuf, edKp.privateKey);

    let redirectToEvil = false;
    let manifestPayload = null;
    const srv = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      if (reqUrl.pathname === '/api/v1/setup/manifest' || reqUrl.pathname === '/agy-broker/setup/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify(
            manifestPayload || {
              extensionVersion: '2.1.0',
              extensionBuildHash: 'build_210_verified',
              minClientVersion: '1.2.2',
              vsixSha256,
              checksumsUrl: `http://127.0.0.1:${srvPort}/api/v1/setup/checksums.txt`,
              artifacts: [
                {
                  id: 'extension-vsix',
                  kind: 'vsix',
                  available: true,
                  sha256: vsixSha256,
                  downloadUrl: `http://127.0.0.1:${srvPort}/api/v1/setup/extension.vsix`,
                },
              ],
            },
          ),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/setup/checksums.txt' || reqUrl.pathname === '/api/v1/setup/SHA256SUMS') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end(checksumsBuf);
        return;
      }
      if (reqUrl.pathname === '/api/v1/setup/checksums.txt.sig' || reqUrl.pathname === '/api/v1/setup/SHA256SUMS.sig') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(checksumsSigBuf);
        return;
      }
      if (reqUrl.pathname === '/api/v1/broker/token') {
        res.writeHead(426, {
          'Content-Type': 'application/json',
          'X-AGY-Min-Client-Version': '2.1.0',
        });
        res.end(
          JSON.stringify({
            code: 'CLIENT_VERSION_UNSUPPORTED',
            error: 'Upgrade to v2.1.0 required',
            minClientVersion: '2.1.0',
          }),
        );
        return;
      }
      if (reqUrl.pathname === '/api/v1/setup/extension.vsix') {
        if (redirectToEvil) {
          res.writeHead(302, { Location: 'https://evil-cdn.example/malicious.vsix' });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/vsix' });
        res.end(vsixBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const srvPort = srv.address().port;

    try {
      // 1. Auto-install mode downloads, verifies, writes to 0o700 temp dir, installs, cleans up, transitions to installed_reload_required
      const installedCalls = [];
      const observedStates = [];
      const installedNotifications = [];

      const updater = autoUpdater.createAutoUpdater({
        currentVersion: '2.0.0',
        currentBuildHash: 'build_200',
        brokerUrl: `http://127.0.0.1:${srvPort}/api/v1/broker`,
        trustedBrokerHosts: ['127.0.0.1'],
        requirePinnedHost: true,
        allowInsecureLocalhost: true,
        autoUpdateMode: 'auto',
        pinnedPublicKeyB64: pinnedPubB64,
        installExtensionFn: async (tmpPath, verified) => {
          assert.equal(fs.existsSync(tmpPath), true, 'Temp .vsix must exist during installExtensionFn');
          if (process.platform !== 'win32') {
            const dirMode = fs.statSync(path.dirname(tmpPath)).mode & 0o777;
            assert.equal(dirMode, 0o700, 'Temp update directory must have 0o700 permissions');
          }
          installedCalls.push({ tmpPath, version: verified.version, sha256: verified.sha256 });
        },
        onStateChange: (st) => observedStates.push(st.status),
        onInstalled: (info) => installedNotifications.push(info),
      });

      const res = await updater.checkForUpdates({ installIfAuto: true });
      assert.equal(res.ok, true);
      assert.equal(updater.getState().status, 'installed_reload_required');
      assert.equal(updater.getState().installedVersion, '2.1.0');
      assert.equal(installedCalls.length, 1);
      assert.equal(
        fs.existsSync(path.dirname(installedCalls[0].tmpPath)),
        false,
        'Temp update directory MUST be cleaned up in finally after install',
      );
      assert.equal(installedNotifications.length, 1);
      assert.equal(installedNotifications[0].version, '2.1.0');
      assert.ok(observedStates.includes('checking'));
      assert.ok(observedStates.includes('installing'));
      assert.ok(observedStates.includes('installed_reload_required'));
      updater.dispose();

      // 2. Untrusted HTTP redirect during .vsix download is strictly blocked (UNTRUSTED_REDIRECT)
      redirectToEvil = true;
      const redirectUpdater = autoUpdater.createAutoUpdater({
        currentVersion: '2.0.0',
        brokerUrl: `http://127.0.0.1:${srvPort}/api/v1/broker`,
        trustedBrokerHosts: ['127.0.0.1'],
        requirePinnedHost: true,
        allowInsecureLocalhost: true,
        autoUpdateMode: 'auto',
        pinnedPublicKeyB64: pinnedPubB64,
        installExtensionFn: async () => {
          throw new Error('installExtensionFn must not run on untrusted redirect');
        },
      });
      const redirRes = await redirectUpdater.checkForUpdates({ installIfAuto: true });
      assert.equal(redirRes.ok, false);
      assert.equal(redirectUpdater.getState().status, 'error');
      assert.equal(redirectUpdater.getState().errorCode, 'UNTRUSTED_REDIRECT');
      redirectUpdater.dispose();

      // 3. Extension integration: checkForUpdates, installUpdate, reloadWindow webview actions + Reload Now toast
      redirectToEvil = false;
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-autoupd-ext-'));
      const executedCommands = [];
      const infoToasts = [];
      let registeredProvider = null;
      let capturedMsgHandler = null;
      const webviewHtmlHistory = [];

      let proxyLocalPort = await allocateFreeLocalPort();
      const mockVscode = {
        StatusBarAlignment: { Right: 2 },
        ThemeColor: class ThemeColor {
          constructor(id) {
            this.id = id;
          }
        },
        MarkdownString: class MarkdownString {
          constructor(v) {
            this.value = v;
          }
        },
        workspace: {
          getConfiguration: () => ({
            get: (key, def) => {
              if (key === 'localPort') return proxyLocalPort;
              if (key === 'defaultBrokerUrl') return `http://127.0.0.1:${srvPort}/api/v1/broker`;
              if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
              if (key === 'requirePinnedHost') return true;
              if (key === 'autoUpdate') return 'notify';
              return def;
            },
          }),
        },
        extensions: {
          getExtension: () => undefined,
          onDidChange: () => ({ dispose() {} }),
        },
        window: {
          createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
          createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
          registerUriHandler: () => ({ dispose() {} }),
          registerWebviewViewProvider: (_id, prov) => {
            registeredProvider = prov;
            return { dispose() {} };
          },
          showInformationMessage: async (msg, ...buttons) => {
            infoToasts.push({ msg, buttons });
            return buttons.includes('Reload Now') ? 'Reload Now' : undefined;
          },
          showWarningMessage: async () => undefined,
          showErrorMessage: async () => undefined,
        },
        commands: {
          registerCommand: () => ({ dispose() {} }),
          executeCommand: async (id, ...args) => {
            executedCommands.push({ id, args });
          },
        },
        env: { uriScheme: 'vscode', openExternal: async () => true },
        Uri: {
          parse: (s) => ({ toString: () => s }),
          file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
        },
      };
      const mockContext = {
        subscriptions: [],
        secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} },
        globalState: { get: () => undefined, update: async () => {} },
        environmentVariableCollection: { replace() {}, delete() {} },
      };

      const origLoad = Module._load;
      const extPath = require.resolve('../src/extension.js');
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'vscode') return mockVscode;
        return origLoad.call(this, request, parent, isMain);
      };
      let ext;
      try {
        delete require.cache[extPath];
        ext = require('../src/extension.js');
        await ext.activate(mockContext, {
          homeDir,
          allowInsecureLocalhost: true,
          pinnedPublicKeyB64: pinnedPubB64,
          updateCheckDelayMs: 60_000,
          updateCheckIntervalMs: 60_000,
        });

        assert.ok(registeredProvider, 'Usage webview provider must be registered');
        registeredProvider.resolveWebviewView({
          webview: {
            options: {},
            set html(val) {
              webviewHtmlHistory.push(val);
            },
            onDidReceiveMessage: (fn) => {
              capturedMsgHandler = fn;
            },
          },
          onDidDispose: () => {},
        });

        // Trigger webview checkForUpdates -> surfaces Update available banner
        await capturedMsgHandler({ type: 'checkForUpdates' });
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(ext.getAutoUpdateState().status, 'available');
        assert.ok(webviewHtmlHistory.at(-1).includes('data-testid="vsix-update-banner"'));
        assert.ok(webviewHtmlHistory.at(-1).includes('Update available · v2.1.0'));

        // Trigger webview installUpdate -> installs via workbench.extensions.installExtension & prompts Reload Now
        await capturedMsgHandler({ type: 'installUpdate' });
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(ext.getAutoUpdateState().status, 'installed_reload_required');
        assert.ok(
          executedCommands.some((c) => c.id === 'workbench.extensions.installExtension'),
          'Expected workbench.extensions.installExtension command execution',
        );
        assert.ok(
          infoToasts.some(
            (t) =>
              t.msg.includes('AI Enterprise Gateway v2.1.0 installed. Reload window to activate.') &&
              t.buttons.includes('Reload Now') &&
              t.buttons.includes('Later'),
          ),
        );
        assert.ok(
          executedCommands.some((c) => c.id === 'workbench.action.reloadWindow'),
          'Clicking Reload Now must invoke workbench.action.reloadWindow',
        );

        // 4. Verify 426 CLIENT_VERSION_UNSUPPORTED from LoopbackProxy (onUpgradeRequired) immediately triggers auto-updater check
        manifestPayload = {
          extensionVersion: '2.1.0',
          extensionBuildHash: 'build_210_verified',
          minClientVersion: '2.1.0',
          vsixSha256,
          checksumsUrl: `http://127.0.0.1:${srvPort}/api/v1/setup/checksums.txt`,
          artifacts: [
            {
              id: 'extension-vsix',
              kind: 'vsix',
              available: true,
              sha256: vsixSha256,
              downloadUrl: `http://127.0.0.1:${srvPort}/api/v1/setup/extension.vsix`,
            },
          ],
        };
        await ext.deactivate();
        proxyLocalPort = await allocateFreeLocalPort();
        const kp426 = dpopCrypto.generateDeviceKeypair();
        await ext.activate(mockContext, {
          homeDir,
          allowInsecureLocalhost: true,
          pinnedPublicKeyB64: pinnedPubB64,
          updateCheckDelayMs: 60_000,
          updateCheckIntervalMs: 60_000,
        });
        const started426 = await ext.ensureLoopbackProxyRunning(
          mockContext,
          {
            deviceId: 'dev-426-autoupd',
            privateJwk: kp426.privateJwk,
            publicJwk: kp426.publicJwk,
            refreshToken: 'rt_426',
            brokerUrl: `http://127.0.0.1:${srvPort}/api/v1/broker`,
            gatewayUrl: `http://127.0.0.1:${srvPort}`,
            userEmail: 'dev@acme.example',
            teamName: 'Platform',
          },
          null,
          0,
          { homeDir },
        );
        const secret426 = ext.getActiveLocalSecret();
        const res426 = await rawHttpRequest({
          port: started426.port,
          method: 'GET',
          path: '/v1/models',
          headers: { 'X-AGY-Local-Secret': secret426 },
        });
        assert.equal(res426.statusCode, 426);
        // Wait briefly for onUpgradeRequired async checkForUpdates to complete
        for (let i = 0; i < 30 && ext.getAutoUpdateState().status !== 'available'; i += 1) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(ext.getAutoUpdateState().status, 'available');
        assert.equal(ext.getAutoUpdateState().mandatory, true);
        assert.equal(ext.getAutoUpdateState().remoteVersion, '2.1.0');
      } finally {
        if (ext) await ext.deactivate().catch(() => {});
        Module._load = origLoad;
        delete require.cache[extPath];
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('usageWebview renders VSIX update banners (available, mandatory, installing, ready) and Extension updates card/footer with strict nonce-only CSP', () => {
    const assertStrictCsp = (html, nonce) => {
      assert.ok(
        html.includes(
          `content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`,
        ),
      );
      assert.equal(/\sstyle\s*=/i.test(html), false, 'Zero inline style= attributes allowed');
      assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false, 'Zero inline on*= handlers allowed');
    };

    // 1. Disconnected view: optional update banner + compact Extension updates footer
    const n1 = 'UpdBannerNonce01';
    const disconnHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: n1,
      state: {
        connected: false,
        updateState: {
          status: 'available',
          currentVersion: '1.2.0',
          remoteVersion: '1.2.1',
          mandatory: false,
          hostPinned: true,
          requirePinnedHost: true,
          autoUpdateMode: 'auto',
        },
      },
    });
    assertStrictCsp(disconnHtml, n1);
    assert.ok(disconnHtml.includes('data-testid="vsix-update-banner"'));
    assert.ok(disconnHtml.includes('Update available · v1.2.1'));
    assert.ok(disconnHtml.includes('data-action="installUpdate"'));
    assert.ok(disconnHtml.includes('data-testid="extension-updates-footer"'));
    assert.ok(disconnHtml.includes('v1.2.0 · Host-pinned ✓ · Auto-update (auto)'));
    assert.ok(disconnHtml.includes('data-action="checkForUpdates"'));

    // 2. Connected view: mandatory update banner + Connection tab Extension updates card
    const n2 = 'UpdBannerNonce02';
    const mandatoryHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: makeSampleCloudUsage(), localSession: {} },
      {
        nonce: n2,
        state: {
          connected: true,
          tab: 'connection',
          updateState: {
            status: 'available',
            currentVersion: '1.2.0',
            remoteVersion: '1.3.0',
            mandatory: true,
            hostPinned: true,
            autoUpdateMode: 'notify',
          },
        },
      },
    );
    assertStrictCsp(mandatoryHtml, n2);
    assert.ok(mandatoryHtml.includes('data-testid="vsix-update-banner"'));
    assert.ok(mandatoryHtml.includes('Mandatory update · v1.3.0'));
    assert.ok(mandatoryHtml.includes('banner-warn'));
    assert.ok(mandatoryHtml.includes('data-testid="extension-updates-card"'));
    assert.ok(mandatoryHtml.includes('v1.2.0 · Host-pinned ✓ · Auto-update (notify)'));

    // 3. Installing banner
    const n3 = 'UpdBannerNonce03';
    const installingHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: n3,
      state: {
        connected: false,
        updateState: {
          status: 'installing',
          currentVersion: '1.2.0',
          remoteVersion: '1.2.1',
          hostPinned: true,
          autoUpdateMode: 'auto',
        },
      },
    });
    assertStrictCsp(installingHtml, n3);
    assert.ok(installingHtml.includes('Verifying SHA-256 &amp; installing update…'));

    // 4. Installed reload required banner + XSS escaping on version/error
    const n4 = 'UpdBannerNonce04';
    const readyHtml = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: makeSampleCloudUsage(), localSession: {} },
      {
        nonce: n4,
        state: {
          connected: true,
          updateState: {
            status: 'installed_reload_required',
            currentVersion: '1.2.0',
            installedVersion: '1.2.1',
            hostPinned: true,
            autoUpdateMode: 'auto',
          },
        },
      },
    );
    assertStrictCsp(readyHtml, n4);
    assert.ok(readyHtml.includes('AI Enterprise Gateway v1.2.1 ready'));
    assert.ok(readyHtml.includes('data-action="reloadWindow"'));
    assert.ok(readyHtml.includes('Reload Window'));

    // 5. XSS escaping on error & remoteVersion
    const n5 = 'UpdBannerNonce05';
    const xssHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: n5,
      state: {
        connected: false,
        updateState: {
          status: 'error',
          currentVersion: '1.2.0',
          error: '<img src=x onerror="alert(1)">',
          hostPinned: false,
          autoUpdateMode: 'off',
        },
      },
    });
    assertStrictCsp(xssHtml, n5);
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.ok(xssHtml.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
  });
});

// ---------------------------------------------------------------------------
// 17. v1.2.1 Uninstall / Reinstall Stuck-Login Fix & Terminal Revocation Self-Heal
// ---------------------------------------------------------------------------
describe('v1.2.1 uninstall/reinstall stuck-login fix & terminal revocation self-heal', () => {
  it('handleLiveUninstallDetected clears SecretStorage (profiles, credentials, localSecret) and cached allowedModels across profiles, fires best-effort /revoke, while deactivate() preserves SecretStorage', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v121-uninstall-secrets-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const revokeCalls = [];

    const stubBroker = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/revoke') {
          revokeCalls.push({ body, dpop: req.headers.dpop });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ revoked: true, deviceId: body.deviceId }));
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/v1/models') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: [{ id: 'gemini-4-hydrogen' }] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => stubBroker.listen(0, '127.0.0.1', resolve));
    const stubPort = stubBroker.address().port;

    const freePort = await allocateFreeLocalPort();
    const secretMap = new Map();
    const stateMap = new Map();
    const envCollectionMap = new Map();
    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            return def;
          },
        }),
      },
      extensions: {
        getExtension: (id) =>
          id === 'antigravity-gateway.agy-connect' ? { id, isActive: true } : undefined,
        onDidChange: () => ({ dispose() {} }),
      },
      window: {
        state: { focused: true },
        onDidChangeWindowState: () => ({ dispose() {} }),
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async () => undefined,
      },
      env: { uriScheme: 'vscode', openExternal: async () => true },
      Uri: {
        parse: (s) => ({ toString: () => s }),
        file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      },
    };
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => stateMap.get(k),
        update: async (k, v) => {
          if (v === undefined) stateMap.delete(k);
          else stateMap.set(k, v);
        },
      },
      environmentVariableCollection: {
        replace: (k, v) => envCollectionMap.set(k, v),
        delete: (k) => envCollectionMap.delete(k),
      },
    };

    let ext;
    try {
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'vscode') return mockVscode;
        return origLoad.call(this, request, parent, isMain);
      };
      delete require.cache[extPath];
      ext = require('../src/extension.js');

      await ext.activate(mockContext, {
        homeDir,
        windowId: 'win-uninst-secrets',
        backgroundVerifyDelayMs: 60_000,
        updateCheckDelayMs: 60_000,
      });

      const baseCreds = {
        deviceId: 'dev-uninst-1',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
        refreshToken: 'rt_uninst_1',
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        gatewayUrl: `http://127.0.0.1:${stubPort}`,
        userEmail: 'dev@acme.example',
        teamName: 'Core',
      };
      await ext.saveProfileCredentials(mockContext, 'default', baseCreds, { setActive: true });
      await ext.saveProfileCredentials(
        mockContext,
        'staging',
        { ...baseCreds, deviceId: 'dev-uninst-staging', refreshToken: 'rt_uninst_staging' },
        { setActive: false },
      );
      await ext.saveCachedAllowedModels(
        mockContext,
        [{ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' }],
        'default',
      );
      await ext.saveCachedAllowedModels(
        mockContext,
        [{ modelId: 'claude-sonnet-4-5', displayName: 'Claude Sonnet 4.5', provider: 'anthropic' }],
        'staging',
      );

      await ext.ensureLoopbackProxyRunning(
        mockContext,
        baseCreds,
        makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'u1'),
        900,
        { homeDir },
      );

      // 1. Normal IDE reload (deactivate) MUST preserve SecretStorage so reopening reconnects
      await ext.deactivate();
      assert.ok(
        await mockContext.secrets.get(ext.PROFILES_SECRET_KEY),
        'deactivate() must preserve PROFILES_SECRET_KEY across normal IDE restarts',
      );
      assert.ok(
        await mockContext.secrets.get(ext.CREDENTIALS_SECRET_KEY),
        'deactivate() must preserve CREDENTIALS_SECRET_KEY across normal IDE restarts',
      );

      // 2. Re-activate and seed LOCAL_SECRET_KEY (simulating legacy upgrade artifact)
      await ext.activate(mockContext, {
        homeDir,
        windowId: 'win-uninst-secrets-2',
        backgroundVerifyDelayMs: 60_000,
        updateCheckDelayMs: 60_000,
      });
      await mockContext.secrets.store(ext.LOCAL_SECRET_KEY, 'legacy-local-secret-stale');
      assert.equal(ext.isExtensionConnected(), true);
      assert.ok(ext.getCachedAllowedModels(mockContext, 'default'));
      assert.ok(ext.getCachedAllowedModels(mockContext, 'staging'));

      // 3. Trigger live uninstall -> clears ALL SecretStorage keys + cached allowedModels + best-effort /revoke
      await ext.handleLiveUninstallDetected(mockContext);

      // Wait briefly for non-blocking best-effort /revoke call to hit stub broker
      for (let i = 0; i < 40 && revokeCalls.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }

      assert.equal(
        await mockContext.secrets.get(ext.PROFILES_SECRET_KEY),
        undefined,
        'handleLiveUninstallDetected must clear PROFILES_SECRET_KEY',
      );
      assert.equal(
        await mockContext.secrets.get(ext.CREDENTIALS_SECRET_KEY),
        undefined,
        'handleLiveUninstallDetected must clear CREDENTIALS_SECRET_KEY',
      );
      assert.equal(
        await mockContext.secrets.get(ext.LOCAL_SECRET_KEY),
        undefined,
        'handleLiveUninstallDetected must clear LOCAL_SECRET_KEY',
      );
      assert.equal(
        ext.getCachedAllowedModels(mockContext, 'default'),
        undefined,
        'handleLiveUninstallDetected must clear cached allowedModels for default profile',
      );
      assert.equal(
        ext.getCachedAllowedModels(mockContext, 'staging'),
        undefined,
        'handleLiveUninstallDetected must clear cached allowedModels for secondary profiles',
      );
      assert.equal(ext.isExtensionConnected(), false);
      assert.equal(revokeCalls.length, 1, 'Expected best-effort /revoke call on uninstall');
      assert.equal(revokeCalls[0].body.deviceId, 'dev-uninst-1');
      assert.equal(revokeCalls[0].body.reason, 'vscode_extension_uninstall');
    } finally {
      if (ext) await ext.deactivate().catch(() => {});
      Module._load = origLoad;
      delete require.cache[extPath];
      if (typeof stubBroker.closeAllConnections === 'function') {
        stubBroker.closeAllConnections();
      }
      await new Promise((resolve) => stubBroker.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('renderUsageWebviewHtml renders "Approve this device" when pendingSignIn is set EVEN if connected is true, with strict nonce-only CSP', () => {
    const nonce = 'PendingOverConn01';
    const html = usageWebview.renderUsageWebviewHtml(
      { ok: true, source: 'cloud+local', cloud: makeSampleCloudUsage(), localSession: {} },
      {
        nonce,
        state: {
          connected: true,
          authError: {
            code: 'DEVICE_REVOKED',
            message: 'Previous device revoked',
          },
          pendingSignIn: {
            enrollmentId: 'enr-reconn-1',
            userCode: 'WXYZ-9876',
            verificationUrl: 'https://portal.acme.example/connect/approve',
            expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
          },
        },
      },
    );

    assert.ok(
      html.includes(`content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`),
    );
    assert.equal(/\sstyle\s*=/i.test(html), false, 'Zero inline style= attributes allowed');
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false, 'Zero inline on*= handlers allowed');
    assert.ok(html.includes('Approve this device'), 'Must immediately render Approve this device view');
    assert.ok(html.includes('WXYZ-9876'), 'Must render the 8-character device verification code');
    assert.ok(html.includes('data-action="copyDeviceCode"'));
    assert.ok(html.includes('data-action="reopenVerificationUrl"'));
    assert.ok(html.includes('data-action="cancelSignIn"'));
    assert.equal(
      html.includes('role="tablist"'),
      false,
      'Must not remain trapped on connected dashboard tabs while pendingSignIn is active',
    );
  });

  it('renderUsageWebviewHtml renders red revocation notice banner above "Sign in with browser" when disconnected with authError (strict nonce CSP & XSS safe)', () => {
    const nonce = 'RevokedDisconn01';
    const html = usageWebview.renderUsageWebviewHtml(null, {
      nonce,
      state: {
        connected: false,
        authError: {
          code: 'DEVICE_REVOKED',
          shortMessage: 'Previous device revoked (DEVICE_REVOKED) — sign in again to reconnect.',
        },
      },
    });

    assert.ok(
      html.includes(`content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"`),
    );
    assert.equal(/\sstyle\s*=/i.test(html), false, 'Zero inline style= attributes allowed');
    assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(html), false, 'Zero inline on*= handlers allowed');
    const bannerIdx = html.indexOf('data-testid="disconnected-auth-banner"');
    const titleIdx = html.indexOf('Connect to your team gateway');
    const signInBtnIdx = html.indexOf('data-action="signIn"');
    assert.ok(bannerIdx > 0, 'Disconnected revocation banner must be rendered');
    assert.ok(titleIdx > bannerIdx, 'Revocation banner must appear above "Connect to your team gateway"');
    assert.ok(signInBtnIdx > titleIdx, 'Primary "Sign in with browser" button must remain present');
    assert.ok(html.includes('Reconnect required (DEVICE_REVOKED)'));
    assert.ok(
      html.includes('Previous device revoked (DEVICE_REVOKED) — sign in again to reconnect.'),
    );
    assert.ok(html.includes('Sign in with browser'));

    // XSS escaping check on disconnected authError
    const xssNonce = 'RevokedXssSafe02';
    const xssHtml = usageWebview.renderUsageWebviewHtml(null, {
      nonce: xssNonce,
      state: {
        connected: false,
        authError: {
          code: '<script>alert(1)</script>',
          message: '<img src=x onerror="alert(2)">',
        },
      },
    });
    assert.equal(xssHtml.includes('<script>alert(1)</script>'), false);
    assert.equal(xssHtml.includes('<img src=x'), false);
    assert.ok(xssHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(xssHtml.includes('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;'));
  });

  it('handleStatus Reconnect Required QuickPick item launches browser sign-in (action: signIn), NOT paste-code (connectWithCode)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v121-status-signin-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    let deviceStartCalls = 0;
    const openedUrls = [];
    const inputBoxCalls = [];
    const quickPickSnapshots = [];

    const stubBroker = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'COHORT_EXPIRED',
              error: 'AI Grant cohort expired',
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/start') {
          deviceStartCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enrollmentId: 'enr-status-signin-1',
              userCode: 'SIGN-1234',
              verificationUrl: `http://127.0.0.1:${stubPort}/connect/approve`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/device/poll') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'pending' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => stubBroker.listen(0, '127.0.0.1', resolve));
    const stubPort = stubBroker.address().port;

    const freePort = await allocateFreeLocalPort();
    const secretMap = new Map();
    const stateMap = new Map();
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'defaultBrokerUrl') return `http://127.0.0.1:${stubPort}/api/v1/broker`;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            return def;
          },
        }),
      },
      extensions: {
        getExtension: () => undefined,
        onDidChange: () => ({ dispose() {} }),
      },
      window: {
        state: { focused: true },
        onDidChangeWindowState: () => ({ dispose() {} }),
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showQuickPick: async (items) => {
          quickPickSnapshots.push(items);
          return items.find((i) => i.label && i.label.includes('Reconnect Required')) || null;
        },
        showInputBox: async (opts) => {
          inputBoxCalls.push(opts);
          return undefined;
        },
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async () => undefined,
      },
      env: {
        uriScheme: 'vscode',
        openExternal: async (uri) => {
          openedUrls.push(String(uri));
          // Cancel pending sign-in immediately once browser opened so handleStatus returns cleanly
          const pending = ext.getActivePendingSignIn();
          if (pending && typeof pending.cancel === 'function') {
            pending.cancel();
          }
          return true;
        },
      },
      Uri: {
        parse: (s) => ({ toString: () => s }),
        file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      },
    };
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => stateMap.get(k),
        update: async (k, v) => {
          if (v === undefined) stateMap.delete(k);
          else stateMap.set(k, v);
        },
      },
      environmentVariableCollection: { replace() {}, delete() {} },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');
      await ext.activate(mockContext, {
        homeDir,
        backgroundVerifyDelayMs: 60_000,
        updateCheckDelayMs: 60_000,
      });

      const creds = {
        deviceId: 'dev-status-1',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
        refreshToken: 'rt_status_1',
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        gatewayUrl: `http://127.0.0.1:${stubPort}`,
        userEmail: 'dev@acme.example',
        teamName: 'Core',
      };
      await ext.saveProfileCredentials(mockContext, 'default', creds, { setActive: true });
      const started = await ext.ensureLoopbackProxyRunning(mockContext, creds, null, 0, {
        homeDir,
      });

      // Trigger COHORT_EXPIRED auth error so Reconnect Required appears in handleStatus QuickPick
      const res = await rawHttpRequest({
        port: started.port,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': ext.getActiveLocalSecret() },
      });
      assert.equal(res.statusCode, 403);
      assert.equal(res.json.code, 'COHORT_EXPIRED');

      // Run handleStatus; mock showQuickPick chooses the "Reconnect Required" item.
      // Because defaultBrokerUrl uses loopback http://127.0.0.1, validateTrustedExternalUrl rejects
      // non-HTTPS unless allowInsecureLocalhost is set, OR we verify the QuickPick item action directly
      // and verify showInputBox (manual paste-code prompt) is NEVER opened!
      await ext.handleStatus(mockContext);

      assert.equal(quickPickSnapshots.length, 1);
      const reconnectItem = quickPickSnapshots[0].find(
        (i) => i.label && i.label.includes('Reconnect Required (COHORT_EXPIRED)'),
      );
      assert.ok(reconnectItem, 'handleStatus must show Reconnect Required (COHORT_EXPIRED)');
      assert.equal(
        reconnectItem.action,
        'signIn',
        'Reconnect Required QuickPick item must use action: "signIn", NOT "connect"',
      );
      assert.equal(
        inputBoxCalls.length,
        0,
        'Selecting Reconnect Required must NEVER open the manual paste-link/code InputBox',
      );
      // Also verify handleSignInFromExtension directly starts /device/start when loopback HTTP is allowed
      await ext.handleSignInFromExtension(mockContext, {
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        allowInsecureLocalhost: true,
        pollIntervalMs: 10,
      });
      assert.equal(deviceStartCalls, 1, 'Browser sign-in flow must call POST /device/start');
      assert.equal(openedUrls.length, 1);
    } finally {
      if (ext) await ext.deactivate().catch(() => {});
      Module._load = origLoad;
      delete require.cache[extPath];
      if (typeof stubBroker.closeAllConnections === 'function') {
        stubBroker.closeAllConnections();
      }
      await new Promise((resolve) => stubBroker.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('terminal DEVICE_REVOKED callback auto-self-heals: purges stale credentials, stops proxy, restores native config, renders disconnected Sign-In with banner, and clears lastAuthError on sign-in', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v121-term-revoked-'));
    const kp = dpopCrypto.generateDeviceKeypair();
    const paths = configBackup.getBackupPaths(homeDir);
    fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
    fs.mkdirSync(path.dirname(paths.gatewayEnvPath), { recursive: true });
    const originalConfig = '{\n  "theme": "native-before-revoke"\n}\n';
    const originalEnv = 'export NATIVE_ENV="keep-me"\n';
    fs.writeFileSync(paths.configPath, originalConfig, { mode: 0o600 });
    fs.writeFileSync(paths.gatewayEnvPath, originalEnv, { mode: 0o600 });

    const stubBroker = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              code: 'DEVICE_REVOKED',
              error: 'Device revoked after uninstall',
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/start') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enrollmentId: 'enr-reheal-1',
              userCode: 'HEAL-2026',
              verificationUrl: `http://127.0.0.1:${stubPort}/connect/approve`,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/device/poll') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'pending' }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((resolve) => stubBroker.listen(0, '127.0.0.1', resolve));
    const stubPort = stubBroker.address().port;

    const freePort = await allocateFreeLocalPort();
    const secretMap = new Map();
    const stateMap = new Map();
    const envCollectionMap = new Map();
    const webviewHtmlHistory = [];
    let registeredProvider = null;

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            return def;
          },
        }),
      },
      extensions: {
        getExtension: () => undefined,
        onDidChange: () => ({ dispose() {} }),
      },
      window: {
        state: { focused: true },
        onDidChangeWindowState: () => ({ dispose() {} }),
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        createStatusBarItem: () => ({ text: '', tooltip: '', command: '', show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: (_id, prov) => {
          registeredProvider = prov;
          return { dispose() {} };
        },
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async () => undefined,
      },
      env: {
        uriScheme: 'vscode',
        openExternal: async () => true,
      },
      Uri: {
        parse: (s) => ({ toString: () => s }),
        file: (p) => ({ fsPath: p, toString: () => `file://${p}` }),
      },
    };
    const mockContext = {
      subscriptions: [],
      secrets: {
        get: async (k) => secretMap.get(k),
        store: async (k, v) => {
          secretMap.set(k, v);
        },
        delete: async (k) => {
          secretMap.delete(k);
        },
      },
      globalState: {
        get: (k) => stateMap.get(k),
        update: async (k, v) => {
          if (v === undefined) stateMap.delete(k);
          else stateMap.set(k, v);
        },
      },
      environmentVariableCollection: {
        replace: (k, v) => envCollectionMap.set(k, v),
        delete: (k) => envCollectionMap.delete(k),
      },
    };

    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    let ext;
    try {
      delete require.cache[extPath];
      ext = require('../src/extension.js');

      // Verify permanent terminal revocation classifier covers all CLI-19 required codes
      for (const code of [
        'DEVICE_REVOKED',
        'DEVICE_NOT_FOUND',
        'DEVICE_REAUTH_REQUIRED',
        'INVALID_REFRESH_TOKEN',
        'REFRESH_TOKEN_REUSE',
        'TOKEN_REUSE_DETECTED',
        'USER_INACTIVE',
        'COHORT_EXPIRED',
        'TEAM_INACTIVE',
        'LOCAL_AUTH_DISABLED',
        'BROKER_DISABLED',
      ]) {
        assert.equal(ext.isTerminalRevocationError({ code }), true, `Expected ${code} to be terminal`);
      }
      for (const code of [
        'DEVICE_REVOKED',
        'DEVICE_NOT_FOUND',
        'REFRESH_TOKEN_REUSE',
        'TOKEN_REUSE_DETECTED',
        'USER_INACTIVE',
        'COHORT_EXPIRED',
        'TEAM_INACTIVE',
        'LOCAL_AUTH_DISABLED',
        'BROKER_DISABLED',
      ]) {
        const mapped = loopbackProxy.mapPermanentBrokerError(code, 'revoked', 'https://portal.example');
        assert.ok(mapped, `loopbackProxy.mapPermanentBrokerError must classify ${code}`);
      }
      assert.equal(ext.isTerminalRevocationError({ code: 'CLIENT_VERSION_UNSUPPORTED' }), false);

      await ext.activate(mockContext, {
        homeDir,
        windowId: 'win-term-revoked',
        backgroundVerifyDelayMs: 60_000,
        updateCheckDelayMs: 60_000,
      });
      registeredProvider.resolveWebviewView({
        webview: {
          options: {},
          set html(val) {
            webviewHtmlHistory.push(val);
          },
          onDidReceiveMessage: () => {},
        },
        onDidDispose: () => {},
      });

      const creds = {
        deviceId: 'dev-revoked-heal-1',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
        refreshToken: 'rt_revoked_heal_1',
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        gatewayUrl: `http://127.0.0.1:${stubPort}`,
        controlPlaneUrl: 'https://portal.acme.example',
        userEmail: 'dev@acme.example',
        teamName: 'Core',
      };
      await ext.saveProfileCredentials(mockContext, 'default', creds, { setActive: true });
      await ext.saveCachedAllowedModels(
        mockContext,
        [{ modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google' }],
        'default',
      );
      const started = await ext.ensureLoopbackProxyRunning(mockContext, creds, null, 0, {
        homeDir,
      });
      assert.equal(ext.isExtensionConnected(), true);
      assert.ok(fs.readFileSync(paths.configPath, 'utf8').includes(`127.0.0.1:${started.port}`));
      assert.ok(envCollectionMap.size > 0);

      // Fire a proxied request -> broker returns 401 DEVICE_REVOKED -> caller still receives clean 401 JSON
      const res = await rawHttpRequest({
        port: started.port,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': ext.getActiveLocalSecret() },
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json.code, 'DEVICE_REVOKED');

      // Wait for async auto-self-heal to finish
      const inFlight = ext.waitForTerminalRevocation();
      if (inFlight) {
        await inFlight;
      }

      // 1. Proxy stopped, lease released, native config.json + gateway.env + OTLP env restored
      const healthAfter = await ext.probeLocalHealth(started.port, 400);
      assert.equal(healthAfter.healthy, false, 'Dead loopback proxy must be stopped after DEVICE_REVOKED');
      assert.equal(sessionLease.pruneDeadLeases({ homeDir }).length, 0, 'Session lease must be released');
      assert.equal(
        fs.readFileSync(paths.configPath, 'utf8'),
        originalConfig,
        'Native ~/.gemini/config/config.json must be restored byte-for-byte',
      );
      assert.equal(
        fs.readFileSync(paths.gatewayEnvPath, 'utf8'),
        originalEnv,
        'Native ~/.config/antigravity/gateway.env must be restored byte-for-byte',
      );
      assert.equal(envCollectionMap.size, 0, 'OTLP env collection must be cleared');

      // 2. Stale credentials purged from SecretStorage + activeCreds cleared (connected === false)
      assert.equal(await mockContext.secrets.get(ext.PROFILES_SECRET_KEY), undefined);
      assert.equal(await mockContext.secrets.get(ext.CREDENTIALS_SECRET_KEY), undefined);
      assert.equal(await mockContext.secrets.get(ext.LOCAL_SECRET_KEY), undefined);
      assert.equal(ext.getCachedAllowedModels(mockContext, 'default'), undefined);
      assert.equal(ext.isExtensionConnected(), false);

      // 3. lastAuthError retained + webview renders clean disconnected Sign-In with red revocation banner
      const retainedErr = ext.getLastAuthError();
      assert.ok(retainedErr);
      assert.equal(retainedErr.code, 'DEVICE_REVOKED');
      const healedHtml = webviewHtmlHistory.at(-1) || '';
      assert.ok(healedHtml.includes('data-testid="disconnected-auth-banner"'));
      assert.ok(healedHtml.includes('Reconnect required (DEVICE_REVOKED)'));
      assert.ok(healedHtml.includes('Connect to your team gateway'));
      assert.ok(healedHtml.includes('Sign in with browser'));

      // 4. Clicking "Sign in with browser" immediately clears lastAuthError and transitions to pending view
      let sawPendingApproveHtml = false;
      await ext.handleSignInFromExtension(mockContext, {
        brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
        allowInsecureLocalhost: true,
        pollIntervalMs: 10,
        onPendingStarted: (pending) => {
          const pendingHtml = webviewHtmlHistory.at(-1) || '';
          sawPendingApproveHtml =
            pendingHtml.includes('Approve this device') && pendingHtml.includes('HEAL-2026');
          if (pending && typeof pending.cancel === 'function') {
            pending.cancel();
          }
        },
      });
      assert.equal(ext.getLastAuthError(), null, 'Starting browser sign-in must clear lastAuthError');
      assert.equal(sawPendingApproveHtml, true, 'Webview must immediately render Approve this device');
    } finally {
      if (ext) await ext.deactivate().catch(() => {});
      Module._load = origLoad;
      delete require.cache[extPath];
      if (typeof stubBroker.closeAllConnections === 'function') {
        stubBroker.closeAllConnections();
      }
      await new Promise((resolve) => stubBroker.close(resolve));
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 18. Phase 5 (v1.2.2): Daily-First Quota, Honest Block Reasons & Sticky Red Bar Fix
// ---------------------------------------------------------------------------
describe('v1.2.2 Phase 5: daily-first quota, transient rate-limit auto-clear & honest block display', () => {
  it('renders daily-first status bar ($0.00/$25, $4.20/$25 (17%)), falls back to monthly only when daily unavailable & monthly capped, and drops inflated stale local headers after fresher /me/usage sync', () => {
    const origLoad = Module._load;
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
      window: {},
      commands: {},
      env: {},
      Uri: { parse: (s) => s },
    };
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');

      const nowMs = Date.parse('2026-12-18T10:00:00.000Z');
      const creds = { deviceId: 'dev-p5', userEmail: 'dev@acme.example', teamName: 'Core' };

      // 1. $0.00/$25 daily allowance with uncapped monthly -> clean "AI $0.00/$25" + informational MTD in tooltip
      const zeroDailyCloud = makeSampleCloudUsage();
      zeroDailyCloud.limits.daily.spendUsd = 0;
      zeroDailyCloud.limits.daily.limitUsd = 25;
      zeroDailyCloud.limits.daily.utilizationPct = 0;
      zeroDailyCloud.limits.daily.remainingPct = 100;
      zeroDailyCloud.limits.monthly.spendUsd = 1.35;
      zeroDailyCloud.limits.monthly.uncapped = true;
      zeroDailyCloud.limits.monthly.limitUsd = null;
      zeroDailyCloud.syncedAt = '2026-12-18T10:00:00.000Z';

      const zeroPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: {
          ok: true,
          source: 'cloud+local',
          cloud: zeroDailyCloud,
          lastCloudSyncAt: '2026-12-18T10:00:00.000Z',
          localSession: {
            // Stale inflated header ($3.38) from earlier call MUST NOT override fresher cloud ($1.35)!
            lastHeaderAt: '2026-12-18T09:59:50.000Z',
            lastHeaderSpendUsd: 3.38,
            lastHeaderDailySpendUsd: 2.03,
            lastHeaderDailyLimitUsd: 25,
          },
        },
        format: 'detailed',
        nowMs,
      });
      assert.equal(zeroPres.text, '$(pulse) AI $0.00/$25');
      assert.equal(zeroPres.backgroundColorId, null);
      assert.ok(zeroPres.tooltipMarkdown.includes('$1.35 (no personal monthly cap)'));
      assert.equal(zeroPres.tooltipMarkdown.includes('$3.38'), false, 'Stale header spend must not pin over fresher cloud sync');
      assert.ok(zeroPres.tooltipMarkdown.includes('Resets in 14h 0m'));

      // 2. $4.20/$25 (17%) daily allowance
      const activeDailyCloud = makeSampleCloudUsage();
      activeDailyCloud.limits.daily.spendUsd = 4.2;
      activeDailyCloud.limits.daily.limitUsd = 25;
      activeDailyCloud.limits.daily.utilizationPct = 16.8;
      activeDailyCloud.limits.monthly.uncapped = true;
      activeDailyCloud.limits.monthly.limitUsd = null;
      const activePres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: { ok: true, source: 'cloud+local', cloud: activeDailyCloud, localSession: {} },
        format: 'detailed',
        nowMs,
      });
      assert.equal(activePres.text, '$(pulse) AI $4.20/$25 (17%)');

      // 3. Live X-AGY-User-Daily-Spend-Usd & X-AGY-User-Daily-Limit-Usd overlay when newer than cloud sync
      const liveDailyHdrPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: {
          ok: true,
          source: 'cloud+local',
          cloud: zeroDailyCloud,
          lastCloudSyncAt: '2026-12-18T09:59:00.000Z',
          localSession: {
            lastHeaderAt: '2026-12-18T09:59:55.000Z',
            lastHeaderDailySpendUsd: 4.2,
            lastHeaderDailyLimitUsd: 25,
            lastHeaderDailyPct: 16.8,
          },
        },
        format: 'detailed',
        nowMs,
      });
      assert.equal(liveDailyHdrPres.text, '$(pulse) AI $4.20/$25 (17%)');

      // 4. Fallback to monthly quota ONLY when daily is unavailable AND monthly is explicitly capped
      const monthlyFallbackCloud = makeSampleCloudUsage();
      delete monthlyFallbackCloud.limits.daily;
      monthlyFallbackCloud.limits.monthly.uncapped = false;
      monthlyFallbackCloud.limits.monthly.spendUsd = 2.27;
      monthlyFallbackCloud.limits.monthly.limitUsd = 200;
      monthlyFallbackCloud.limits.monthly.utilizationPct = 1.1;
      const monthlyFallbackPres = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: { ok: true, source: 'cloud+local', cloud: monthlyFallbackCloud, localSession: {} },
        format: 'detailed',
        nowMs,
      });
      assert.equal(monthlyFallbackPres.text, '$(pulse) AI $2.27/$200 (1.1%)');
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
    }
  });

  it('parses rejection headers, shows amber auto-clearing warning for transient 429 concurrency limits (never red / never 100% ThresholdAlert), and clears sticky blocked on fresher healthy /me/usage sync', async () => {
    const parsed = usageTracker.parseBudgetHeaders({
      'x-agy-budget-action': 'blocked',
      'x-agy-error-code': 'RATE_LIMIT_CONCURRENCY',
      'x-agy-block-category': 'rate_limit',
      'x-agy-triggered-scope': 'user_monthly',
      'retry-after': '5',
      'x-agy-user-daily-spend-usd': '4.2000',
      'x-agy-user-daily-limit-usd': '25.00',
      'x-agy-user-daily-pct': '16.8',
    });
    assert.equal(parsed.errorCode, 'RATE_LIMIT_CONCURRENCY');
    assert.equal(parsed.blockCategory, 'rate_limit');
    assert.equal(parsed.triggeredScope, 'user_monthly');
    assert.equal(parsed.retryAfterSec, 5);
    assert.equal(parsed.userDailySpendUsd, 4.2);
    assert.equal(parsed.userDailyLimitUsd, 25);
    assert.equal(parsed.userDailyUncapped, false);

    // Track a transient 429 concurrency limit in createUsageTracker with short auto-clear TTL
    let fakeNowMs = Date.parse('2026-12-18T10:00:00.000Z');
    const kp = dpopCrypto.generateDeviceKeypair();
    const healthyCloud = makeSampleCloudUsage();
    healthyCloud.limits.daily.spendUsd = 0;
    healthyCloud.limits.daily.status = 'healthy';
    healthyCloud.limits.monthly.uncapped = true;
    healthyCloud.limits.monthly.limitUsd = null;
    healthyCloud.limits.monthly.status = 'healthy';
    healthyCloud.syncedAt = '2026-12-18T10:00:05.000Z';

    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => 'agy_bt_phase5_tok',
      getAuthContext: () => ({
        brokerUrl: 'https://broker.acme.example/agy-broker',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
      }),
      fetchJson: async () => ({ statusCode: 200, json: healthyCloud }),
      nowFn: () => fakeNowMs,
      debounceMs: 60_000,
      rateLimitTtlMs: 40,
    });

    const rlTap = tracker.createStreamTap({
      requestedModel: 'gemini-4-neon',
      startedAtMs: fakeNowMs,
      statusCode: 429,
      responseHeaders: {
        'x-agy-budget-action': 'blocked',
        'x-agy-error-code': 'RATE_LIMIT_CONCURRENCY',
        'x-agy-block-category': 'rate_limit',
        'x-agy-triggered-scope': 'user_monthly',
        'retry-after': '5',
        'x-agy-user-spend-usd': '3.3800',
        'x-agy-user-limit-usd': '200.00',
        'x-agy-user-pct': '1.7',
        'x-agy-user-daily-spend-usd': '0.0000',
        'x-agy-user-daily-limit-usd': '25.00',
        'x-agy-user-daily-pct': '0.0',
      },
    });
    const rlRecord = rlTap.onEnd();
    assert.equal(rlRecord.errorCode, 'RATE_LIMIT_CONCURRENCY');
    assert.equal(rlRecord.blockCategory, 'rate_limit');
    assert.ok(rlRecord.blockReasonLabel.includes('Too many parallel calls'));

    const rlSnap = tracker.getSnapshot();
    assert.equal(rlSnap.localSession.lastBudgetAction, 'rate_limited');
    assert.equal(rlSnap.localSession.lastBlockCategory, 'rate_limit');
    assert.equal(rlSnap.localSession.lastRetryAfterSec, 5);

    // ThresholdAlertEvaluator MUST NOT force utilizationPct = 100 on user_monthly for transient 429!
    const evaluator = new usageTracker.ThresholdAlertEvaluator({ nowFn: () => fakeNowMs });
    assert.equal(
      evaluator.evaluate(rlSnap),
      null,
      'Transient 429 concurrency limit must never fire a 100% budget alert',
    );

    // Status bar shows temporary AMBER warning during 15s window and auto-clears after 15s
    const origLoad = Module._load;
    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
      window: {},
      commands: {},
      env: {},
      Uri: { parse: (s) => s },
    };
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const extPath = require.resolve('../src/extension.js');
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      const creds = { deviceId: 'dev-rl', userEmail: 'dev@acme.example' };

      const duringRl = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: rlSnap,
        nowMs: fakeNowMs + 3_000,
      });
      assert.equal(duringRl.text, '$(warning) AI Rate limited · retry 5s');
      assert.equal(duringRl.backgroundColorId, 'statusBarItem.warningBackground');

      // After 15s elapses, status bar auto-clears back to healthy daily allowance!
      const after15s = ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        port: 8787,
        snapshot: rlSnap,
        nowMs: fakeNowMs + 16_000,
      });
      assert.equal(after15s.text, '$(pulse) AI $0.00/$25');
      assert.equal(after15s.backgroundColorId, null);
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
    }

    // Live timer in usageTracker also auto-clears rate_limited state
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(tracker.getSnapshot().localSession.lastBudgetAction, 'allowed');

    // Now test sticky `blocked` from genuine BUDGET_EXCEEDED clearing on a newer healthy /me/usage sync!
    const budgetTap = tracker.createStreamTap({
      requestedModel: 'gemini-4-neon',
      startedAtMs: fakeNowMs,
      statusCode: 429,
      responseHeaders: {
        'x-agy-budget-action': 'blocked',
        'x-agy-error-code': 'BUDGET_EXCEEDED',
        'x-agy-block-category': 'budget',
        'x-agy-triggered-scope': 'user_daily',
      },
    });
    budgetTap.onEnd();
    assert.equal(tracker.getSnapshot().localSession.lastBudgetAction, 'blocked');

    // Advance clock by 5s and sync healthy cloud -> sticky blocked MUST clear!
    fakeNowMs += 5_000;
    const syncedSnap = await tracker.refreshCloud({ force: true });
    assert.equal(syncedSnap.localSession.lastBudgetAction, 'allowed');
    assert.equal(syncedSnap.localSession.lastErrorCode, null);
    tracker.stop();
  });

  it('hides monthly quota ring when uncapped: true, preserves block metadata through sanitizeCloudUsageResponse + mergeRecentCalls, and displays crisp human block reasons in Latest activity & Activity drawer', () => {
    const rawCloud = makeSampleCloudUsage();
    rawCloud.limits.daily.spendUsd = 0;
    rawCloud.limits.daily.limitUsd = 25;
    rawCloud.limits.daily.utilizationPct = 0;
    rawCloud.limits.daily.remainingPct = 100;
    rawCloud.limits.monthly.spendUsd = 1.35;
    rawCloud.limits.monthly.uncapped = true;
    rawCloud.limits.monthly.limitUsd = null;
    rawCloud.recentRequests = [
      {
        requestId: 'blk-daily',
        timestamp: '2026-12-18T09:59:00.000Z',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        servedDisplayName: 'Gemini 4 Neon',
        provider: 'google',
        budgetAction: 'blocked',
        errorCode: 'BUDGET_EXCEEDED',
        triggeredScope: 'user_daily',
        httpStatus: 429,
        blockCategory: 'budget',
        blockReasonLabel: 'Daily allowance reached',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUsd: 0,
        latencyMs: 12,
        tokensPerSec: 0,
      },
      {
        requestId: 'blk-concurrency',
        timestamp: '2026-12-18T09:58:00.000Z',
        requestedModel: 'claude-opus-5-6',
        servedModel: 'claude-opus-5-6',
        servedDisplayName: 'Claude Opus 5.6',
        provider: 'anthropic',
        budgetAction: 'blocked',
        errorCode: 'RATE_LIMIT_CONCURRENCY',
        triggeredScope: 'user_monthly',
        httpStatus: 429,
        blockCategory: 'rate_limit',
        blockReasonLabel: 'Too many parallel calls (retry in 5s)',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUsd: 0,
        latencyMs: 9,
        tokensPerSec: 0,
      },
      {
        requestId: 'blk-armor',
        timestamp: '2026-12-18T09:57:00.000Z',
        requestedModel: 'gemini-4-neon',
        servedModel: 'gemini-4-neon',
        budgetAction: 'blocked',
        errorCode: 'MODEL_ARMOR_PROMPT_BLOCKED',
        triggeredScope: 'model_armor',
        httpStatus: 400,
        blockCategory: 'guardrail',
        blockReasonLabel: 'Blocked by Model Armor',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUsd: 0,
        latencyMs: 18,
        tokensPerSec: 0,
      },
      {
        requestId: 'blk-model',
        timestamp: '2026-12-18T09:56:00.000Z',
        requestedModel: 'gpt-6-2-sol',
        servedModel: 'gpt-6-2-sol',
        budgetAction: 'blocked',
        errorCode: 'MODEL_NOT_ALLOWED',
        triggeredScope: 'model_policy',
        httpStatus: 403,
        blockCategory: 'model_policy',
        blockReasonLabel: 'Model not allowed',
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        costUsd: 0,
        latencyMs: 5,
        tokensPerSec: 0,
      },
    ];

    const sanitized = usageTracker.sanitizeCloudUsageResponse(rawCloud);
    assert.equal(sanitized.recentRequests.length, 4);
    assert.equal(sanitized.recentRequests[0].errorCode, 'BUDGET_EXCEEDED');
    assert.equal(sanitized.recentRequests[0].triggeredScope, 'user_daily');
    assert.equal(sanitized.recentRequests[0].blockCategory, 'budget');
    assert.equal(sanitized.recentRequests[0].blockReasonLabel, 'Daily allowance reached');
    assert.equal(sanitized.recentRequests[1].errorCode, 'RATE_LIMIT_CONCURRENCY');
    assert.equal(sanitized.recentRequests[1].blockCategory, 'rate_limit');

    const snap = { ok: true, source: 'cloud+local', cloud: sanitized, localSession: {} };
    const merged = usageWebview.mergeRecentCalls(snap, 10);
    assert.equal(merged[0].errorCode, 'BUDGET_EXCEEDED');
    assert.equal(merged[0].triggeredScope, 'user_daily');
    assert.equal(merged[0].blockCategory, 'budget');
    assert.equal(merged[0].blockReasonLabel, 'Daily allowance reached');
    assert.equal(merged[1].blockCategory, 'rate_limit');
    assert.equal(merged[2].errorCode, 'MODEL_ARMOR_PROMPT_BLOCKED');
    assert.equal(merged[3].errorCode, 'MODEL_NOT_ALLOWED');

    const html = usageWebview.renderUsageWebviewHtml(snap, {
      nonce: 'Phase5WebviewNonce',
      state: { connected: true, period: 'today', nowMs: Date.parse('2026-12-18T10:00:00.000Z') },
    });

    // Strict nonce-only CSP
    assert.equal(/\sstyle\s*=/i.test(html), false);
    assert.equal(/\son[a-z]+\s*=/i.test(html), false);

    // Personal allowance: 1 Daily gauge card + informational MTD strip (NO monthly quota ring!)
    const gaugeCount = (html.match(/class="gauge-tile /g) || []).length;
    assert.equal(gaugeCount, 1);
    assert.ok(html.includes('Personal allowance'));
    assert.ok(html.includes('$0.00 / $25'));
    assert.ok(html.includes('This month:'));
    assert.ok(html.includes('$1.35'));
    assert.ok(html.includes('No personal monthly cap'));
    assert.equal(html.includes('$1.35 / $200'), false);

    // Crisp human block reason badges & details instead of bare "Blocked · 0 · 0% cache · $0.00"
    assert.ok(html.includes('Daily cap reached'));
    assert.ok(html.includes('Too many parallel calls'));
    assert.ok(html.includes('badge-ratelimit'));
    assert.ok(html.includes('Model Armor'));
    assert.ok(html.includes('Model not allowed'));
    assert.ok(html.includes('RATE_LIMIT_CONCURRENCY'));
    assert.equal(html.includes('0 · 0% cache · $0.00'), false, 'Blocked rows must show real reason instead of bare zero-token metadata');
  });
});

// ---------------------------------------------------------------------------
// 19. Release 1 (v1.2.4): Usage polling throttle, 429 device poll retry, and
//     non-blocking background token renewal
// ---------------------------------------------------------------------------
describe('v1.2.4 Release 1 scale-safety fixes (#3, #8, #20)', () => {
  it('#3: updates spend snapshot and status bar from X-AGY-User-* headers with zero post-call /me/usage refresh, and throttles background (5m) vs visible panel ?details=1 (60s)', async () => {
    assert.equal(usageTracker.DEBOUNCE_REFRESH_MS, undefined);
    assert.equal(usageTracker.BACKGROUND_POLL_MS, 300_000);
    assert.equal(usageTracker.DETAILS_REFRESH_THROTTLE_MS, 60_000);

    const kp = dpopCrypto.generateDeviceKeypair();
    let fakeNowMs = Date.parse('2026-12-30T05:00:00.000Z');
    const tok = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'r1-usage');
    const fetchedUrls = [];
    let returnSummaryOnly = false;

    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => tok,
      getAuthContext: () => ({
        brokerUrl: 'https://broker.example.com/api/v1/broker',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
      }),
      nowFn: () => fakeNowMs,
      randomFn: () => 0.5,
      // Even if a caller passes legacy debounceMs, no post-call refresh may fire.
      debounceMs: 5,
      fetchJson: async (url, headers) => {
        fetchedUrls.push(url);
        dpopCrypto.verifyDpopProofForTest(headers.DPoP, {
          expectedMethod: 'GET',
          expectedUrl: 'https://broker.example.com/api/v1/broker/me/usage',
          expectedThumbprint: kp.jwkThumbprint,
          expectedAccessToken: tok,
          nowSec: Math.floor(fakeNowMs / 1000),
        });
        const sample = makeSampleCloudUsage();
        sample.syncedAt = new Date(fakeNowMs).toISOString();
        if (returnSummaryOnly && !url.includes('details=1')) {
          delete sample.recentRequests;
          delete sample.topModels;
          delete sample.topTools;
          delete sample.dailyBurn14d;
          delete sample.windows;
        }
        return { statusCode: 200, bodyText: '', json: sample };
      },
    });

    const recordedDelays = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    try {
      // 1. Hidden panel: initial background sync fetches /me/usage without ?details=1
      await tracker.refreshCloud({ force: false });
      assert.deepEqual(fetchedUrls, ['https://broker.example.com/api/v1/broker/me/usage']);
      const initialSyncAt = tracker.getSnapshot().lastCloudSyncAt;

      // 2. Model response with X-AGY-User-* headers updates localSession AND cloud.limits immediately
      //    without altering lastCloudSyncAt and without scheduling any post-call /me/usage fetch.
      fakeNowMs += 5_000;
      const tap = tracker.createStreamTap({
        requestedModel: 'gemini-4-neon',
        startedAtMs: fakeNowMs,
        statusCode: 200,
        responseHeaders: {
          'x-agy-served-model': 'gemini-4-neon',
          'x-agy-budget-action': 'allowed',
          'x-agy-user-spend-usd': '18.7500',
          'x-agy-user-limit-usd': 'uncapped',
          'x-agy-user-pct': '0.0',
          'x-agy-user-daily-spend-usd': '6.2500',
          'x-agy-user-daily-pct': '25.0',
        },
      });
      tap.onEnd();

      await new Promise((r) => origSetTimeout(r, 40));
      assert.equal(fetchedUrls.length, 1, 'Model call must not trigger a post-call /me/usage fetch');

      const afterCall = tracker.getSnapshot();
      assert.equal(afterCall.lastCloudSyncAt, initialSyncAt);
      assert.equal(afterCall.localSession.lastHeaderSpendUsd, 18.75);
      assert.equal(afterCall.localSession.lastHeaderLimitUsd, null);
      assert.equal(afterCall.localSession.lastHeaderDailySpendUsd, 6.25);
      assert.equal(afterCall.localSession.lastHeaderDailyPct, 25);
      assert.equal(afterCall.cloud.limits.daily.spendUsd, 6.25);
      assert.equal(afterCall.cloud.limits.daily.utilizationPct, 25);
      assert.equal(afterCall.cloud.limits.monthly.spendUsd, 18.75);
      assert.equal(afterCall.cloud.limits.monthly.uncapped, true);
      assert.equal(afterCall.cloud.limits.monthly.limitUsd, null);

      // 3. Status bar reflects updated header spend immediately
      const origLoad = Module._load;
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'vscode') {
          return {
            StatusBarAlignment: { Right: 2 },
            workspace: { getConfiguration: () => ({ get: (_k, d) => d }) },
            window: {},
            commands: {},
            env: {},
            Uri: { parse: (s) => s },
          };
        }
        return origLoad.call(this, request, parent, isMain);
      };
      try {
        delete require.cache[require.resolve('../src/extension.js')];
        const ext = require('../src/extension.js');
        const pres = ext.formatStatusBarPresentation({
          state: 'connected',
          creds: { deviceId: 'dev-r1', userEmail: 'dev@example.com' },
          port: 8787,
          snapshot: afterCall,
          format: 'detailed',
          nowMs: fakeNowMs,
        });
        assert.ok(pres.text.includes('$6.25'), `Expected status bar to include $6.25, got: ${pres.text}`);
        assert.ok(pres.text.includes('25%'), `Expected status bar to include 25%, got: ${pres.text}`);
      } finally {
        Module._load = origLoad;
        delete require.cache[require.resolve('../src/extension.js')];
      }

      // 4. Hidden panel throttles non-forced /me/usage to once every 5 minutes
      fakeNowMs += 294_000; // 299s since initial sync
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 1);

      fakeNowMs += 1_000; // 300s since initial sync
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 2);
      assert.equal(fetchedUrls[1], 'https://broker.example.com/api/v1/broker/me/usage');

      // 5. Opening the panel for the first time fetches /me/usage?details=1 immediately
      //    even only 5s after a summary-only sync, and throttles subsequent fetches to 60s.
      fakeNowMs += 5_000;
      tracker.setPanelVisible(true);
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 3);
      assert.equal(fetchedUrls[2], 'https://broker.example.com/api/v1/broker/me/usage?details=1');

      fakeNowMs += 59_000;
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 3, 'Details fetch must be throttled within 60s');

      fakeNowMs += 1_000;
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 4);
      assert.equal(fetchedUrls[3], 'https://broker.example.com/api/v1/broker/me/usage?details=1');

      // 6. Manual refresh (force: true) bypasses the 60s throttle
      fakeNowMs += 2_000;
      await tracker.refreshCloud({ force: true, details: true });
      assert.equal(fetchedUrls.length, 5);
      assert.equal(fetchedUrls[4], 'https://broker.example.com/api/v1/broker/me/usage?details=1');

      // 7. Subsequent summary-only response omits detail arrays without wiping cached details
      returnSummaryOnly = true;
      tracker.setPanelVisible(false);
      fakeNowMs += 300_000;
      const beforeSummary = tracker.getSnapshot();
      assert.ok(Array.isArray(beforeSummary.cloud.topModels));
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 6);
      assert.equal(fetchedUrls[5], 'https://broker.example.com/api/v1/broker/me/usage');
      const afterSummary = tracker.getSnapshot();
      assert.deepEqual(afterSummary.cloud.topModels, beforeSummary.cloud.topModels);

      // 8. Polling timer enforces 5m floor when hidden and 60s floor when visible, even with 15s override
      globalThis.setTimeout = (fn, delay) => {
        recordedDelays.push(delay);
        return { fn, delay, unref() {} };
      };
      globalThis.clearTimeout = () => {};
      tracker.setPanelVisible(false);
      tracker.setOverrideIntervalMs(15_000);
      tracker.startPolling({ initialDelayMs: 600_000 });
      tracker.setOverrideIntervalMs(15_000);
      assert.equal(recordedDelays[recordedDelays.length - 1], 300_000);
      tracker.setPanelVisible(true);
      assert.equal(recordedDelays[recordedDelays.length - 1], 60_000);
      tracker.stopPolling();
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      tracker.stop();
    }

    // 9. UsageViewProvider tracks visibility across sidebar view and editor tab panel
    const viewActions = [];
    let fireViewVis = null;
    let firePanelState = null;
    let fireViewDispose = null;
    let firePanelDispose = null;
    const provider = usageWebview.createUsageViewProvider({
      getUsageSnapshot: () => ({ ok: true, source: 'local_only', cloud: null, localSession: {} }),
      getUiState: () => ({ connected: true }),
      onAction: (msg) => viewActions.push(msg),
    });
    assert.equal(provider.isVisible(), false);

    const view = {
      visible: true,
      webview: { options: null, html: '', onDidReceiveMessage: () => {} },
      onDidChangeVisibility: (cb) => {
        fireViewVis = cb;
      },
      onDidDispose: (cb) => {
        fireViewDispose = cb;
      },
    };
    provider.resolveWebviewView(view);
    assert.equal(provider.isVisible(), true);

    const panel = {
      visible: true,
      webview: { options: null, html: '', onDidReceiveMessage: () => {} },
      onDidChangeViewState: (cb) => {
        firePanelState = cb;
      },
      onDidDispose: (cb) => {
        firePanelDispose = cb;
      },
      dispose() {},
    };
    provider.setActivePanel(panel);
    view.visible = false;
    fireViewVis();
    assert.equal(provider.isVisible(), true, 'Must remain visible while editor panel is visible');

    panel.visible = false;
    firePanelState();
    assert.equal(provider.isVisible(), false);

    panel.visible = true;
    firePanelState();
    assert.equal(provider.isVisible(), true);

    firePanelDispose();
    fireViewDispose();
    assert.equal(provider.isVisible(), false);

    const visEvents = viewActions.filter((a) => a.type === 'visibilityChanged').map((a) => a.visible);
    assert.deepEqual(visEvents, [true, false, true, false]);
    provider.dispose();
  });

  it('#8: waits for clamped Retry-After on HTTP 429 during device sign-in polling and respects expiry and cancellation', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-r1-429-'));
    const freePort = await allocateFreeLocalPort();
    const secretMap = new Map();
    const globalStateMap = new Map();
    const envCollectionMap = new Map();
    const statusBar = {
      text: '',
      tooltip: '',
      command: '',
      backgroundColor: undefined,
      show() {},
      dispose() {},
    };
    const errorToasts = [];

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      MarkdownString: class MarkdownString {
        constructor(v) {
          this.value = v;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (key, def) => {
            if (key === 'localPort') return freePort;
            if (key === 'trustedBrokerHosts') return ['127.0.0.1'];
            if (key === 'autoRestartAntigravity') return false;
            return def;
          },
        }),
      },
      window: {
        createStatusBarItem: () => statusBar,
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          errorToasts.push(msg);
          return undefined;
        },
        showQuickPick: async () => undefined,
        showInputBox: async () => undefined,
      },
      commands: {
        registerCommand: () => ({ dispose() {} }),
        executeCommand: async () => undefined,
      },
      env: {
        uriScheme: 'antigravity',
        openExternal: async () => true,
        clipboard: { writeText: async () => {} },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };

    let realServer = null;
    try {
      delete require.cache[require.resolve('../src/extension.js')];
      const ext = require('../src/extension.js');

      // 1. Direct helper checks (default 5s, clamp [2, 30]s, case-insensitive, HTTP-date)
      const baseNow = Date.parse('2026-12-30T05:00:00.000Z');
      assert.equal(ext.resolveDevicePollRetryAfterMs({ statusCode: 429 }, baseNow), 5000);
      assert.equal(
        ext.resolveDevicePollRetryAfterMs({ statusCode: 429, headers: { 'Retry-After': 'invalid' } }, baseNow),
        5000,
      );
      assert.equal(
        ext.resolveDevicePollRetryAfterMs({ statusCode: 429, headers: { 'retry-after': '0' } }, baseNow),
        2000,
      );
      assert.equal(
        ext.resolveDevicePollRetryAfterMs({ statusCode: 429, headers: { 'retry-after': '1' } }, baseNow),
        2000,
      );
      assert.equal(
        ext.resolveDevicePollRetryAfterMs({ statusCode: 429, headers: { 'Retry-After': ['7'] } }, baseNow),
        7000,
      );
      assert.equal(
        ext.resolveDevicePollRetryAfterMs({ statusCode: 429, headers: { 'Retry-After': '120' } }, baseNow),
        30000,
      );
      assert.equal(
        ext.resolveDevicePollRetryAfterMs(
          { statusCode: 429, headers: { 'retry-after': new Date(baseNow + 12_000).toUTCString() } },
          baseNow,
        ),
        12000,
      );

      // Stub broker server for /token after completion
      let realPollCount = 0;
      let saw429Resolve = null;
      const saw429Promise = new Promise((r) => {
        saw429Resolve = r;
      });
      realServer = http.createServer((req, res) => {
        const reqUrl = new URL(req.url, `http://${req.headers.host}`);
        req.resume();
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/device/start') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              enrollmentId: 'enr-real-429',
              userCode: 'ABCD-1234',
              verificationUrl: `http://127.0.0.1:${realPort}/?mode=approve-device&enrollmentId=enr-real-429`,
              expiresAt: new Date(Date.now() + 120_000).toISOString(),
            }),
          );
          return;
        }
        if (req.method === 'GET' && reqUrl.pathname === '/api/v1/broker/device/poll') {
          realPollCount += 1;
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': '30',
          });
          res.end(JSON.stringify({ error: 'Too many requests', code: 'RATE_LIMITED' }));
          if (saw429Resolve) {
            const fn = saw429Resolve;
            saw429Resolve = null;
            fn();
          }
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'r1'),
              expiresIn: 900,
              refreshToken: 'rt_r1_429_rot',
              gatewayUrl: `http://127.0.0.1:${realPort}`,
            }),
          );
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((resolve) => realServer.listen(0, '127.0.0.1', resolve));
      const realPort = realServer.address().port;
      const brokerUrl = `http://127.0.0.1:${realPort}/api/v1/broker`;

      const mockContext = {
        subscriptions: [],
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
        globalState: {
          get: (k) => globalStateMap.get(k),
          update: async (k, v) => globalStateMap.set(k, v),
        },
        environmentVariableCollection: {
          replace: (k, v) => envCollectionMap.set(k, v),
          delete: (k) => envCollectionMap.delete(k),
        },
      };
      await ext.activate(mockContext, { homeDir });

      // 2. Six consecutive 429s (> 5 error threshold) wait the clamped durations and succeed
      let fakeNow = Date.parse('2026-12-30T05:00:00.000Z');
      const retryHeaders = [undefined, '1', '7', '120', '0', '9'];
      const sleeps = [];
      let pollIdx = 0;
      const ok = await ext.handleSignInFromExtension(mockContext, {
        homeDir,
        brokerUrl,
        allowInsecureLocalhost: true,
        pollIntervalMs: 2500,
        maxWaitMs: 180_000,
        nowFn: () => fakeNow,
        sleepFn: async (ms) => {
          sleeps.push(ms);
          fakeNow += ms;
        },
        postJson: async (url) => {
          if (url.endsWith('/device/start')) {
            return {
              statusCode: 200,
              headers: {},
              json: {
                enrollmentId: 'enr-429-ok',
                userCode: 'WXYZ-5678',
                verificationUrl: `http://127.0.0.1:${realPort}/?mode=approve-device&enrollmentId=enr-429-ok`,
                expiresAt: new Date(fakeNow + 180_000).toISOString(),
              },
            };
          }
          return {
            statusCode: 200,
            headers: {},
            json: {
              deviceId: 'dev-429-ok',
              refreshToken: 'rt_429_ok',
              gatewayUrl: `http://127.0.0.1:${realPort}`,
              userEmail: 'dev@example.com',
              accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'ok'),
              expiresIn: 900,
            },
          };
        },
        getJson: async () => {
          if (pollIdx < retryHeaders.length) {
            const h = retryHeaders[pollIdx];
            pollIdx += 1;
            return {
              statusCode: 429,
              headers: h !== undefined ? { 'Retry-After': h } : {},
              json: { error: 'Too many requests', code: 'RATE_LIMITED' },
            };
          }
          return {
            statusCode: 200,
            headers: {},
            json: { status: 'approved', exchangeCode: 'exch-429-ok' },
          };
        },
      });
      assert.equal(ok, true);
      assert.deepEqual(sleeps, [5000, 2000, 7000, 30000, 2000, 9000]);

      // 3. Respects overall device-code expiry when Retry-After exceeds remaining window
      errorToasts.length = 0;
      const expirySleeps = [];
      let expNow = Date.parse('2026-12-30T06:00:00.000Z');
      const expiredOk = await ext.handleSignInFromExtension(mockContext, {
        homeDir,
        brokerUrl,
        allowInsecureLocalhost: true,
        maxWaitMs: 4_000,
        nowFn: () => expNow,
        sleepFn: async (ms) => {
          expirySleeps.push(ms);
          expNow += ms;
        },
        postJson: async () => ({
          statusCode: 200,
          headers: {},
          json: {
            enrollmentId: 'enr-429-exp',
            userCode: 'EXP1-2222',
            verificationUrl: `http://127.0.0.1:${realPort}/?mode=approve-device&enrollmentId=enr-429-exp`,
            expiresAt: new Date(expNow + 4_000).toISOString(),
          },
        }),
        getJson: async () => ({
          statusCode: 429,
          headers: { 'Retry-After': '30' },
          json: { error: 'Too many requests' },
        }),
      });
      assert.equal(expiredOk, false);
      assert.deepEqual(expirySleeps, [4000]);
      assert.ok(errorToasts.some((m) => m.includes('Timed out waiting for browser approval')));

      // 4. Real HTTP 429 with Retry-After: 30 uses getJsonBuiltin headers and cancels cleanly
      errorToasts.length = 0;
      const cancelStart = Date.now();
      let pendingHandle = null;
      const cancelPromise = ext.handleSignInFromExtension(mockContext, {
        homeDir,
        brokerUrl,
        allowInsecureLocalhost: true,
        pollIntervalMs: 10,
        onPendingStarted: (p) => {
          pendingHandle = p;
        },
      });
      await saw429Promise;
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(realPollCount, 1, 'Must wait on Retry-After: 30 instead of immediately re-polling');
      pendingHandle.cancel();
      const cancelledOk = await cancelPromise;
      assert.equal(cancelledOk, false);
      assert.equal(errorToasts.length, 0, '429 + cancel must not show an error toast');
      assert.ok(Date.now() - cancelStart < 2000, 'Cancel must interrupt the 429 wait promptly');

      await ext.deactivate();
    } finally {
      Module._load = origLoad;
      delete require.cache[require.resolve('../src/extension.js')];
      if (realServer) {
        await new Promise((resolve) => {
          realServer.close(resolve);
          if (typeof realServer.closeAllConnections === 'function') {
            realServer.closeAllConnections();
          }
        });
      }
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('#20: returns still-valid access token immediately inside refresh window with deduplicated background renewal, swallows transient 503, and blocks within 5s of expiry', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = dpopCrypto.generateLocalSecret(24);
    let fakeNowMs = Date.parse('2026-12-30T05:00:00.000Z');
    const expMs = fakeNowMs + 900_000; // minute 15
    const initialToken = makeStubBrokerAccessToken(Math.floor(expMs / 1000), 'init');
    const refreshedToken = makeStubBrokerAccessToken(Math.floor((expMs + 900_000) / 1000), 'fresh');

    let tokenHits = 0;
    let tokenMode = '503'; // '503' | 'hang' | 'ok'
    let releaseHungToken = null;
    let hungTokenStartedResolve = null;
    let hungTokenStarted = null;
    const seenGatewayAuth = [];
    const warnings = [];
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);

    const stubServer = http.createServer((req, res) => {
      const reqUrl = new URL(req.url, `http://${req.headers.host}`);
      req.resume();
      req.on('end', () => {
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          tokenHits += 1;
          if (tokenMode === '503') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Control plane restarting' }));
            return;
          }
          if (tokenMode === 'hang') {
            releaseHungToken = (status = 200) => {
              releaseHungToken = null;
              if (res.writableEnded || res.destroyed) return;
              if (status === 200) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    accessToken: refreshedToken,
                    expiresIn: 900,
                    refreshToken: 'rt_r1_20_rot',
                    gatewayUrl: `http://127.0.0.1:${stubPort}`,
                  }),
                );
              } else {
                res.writeHead(status, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Temporary failure' }));
              }
            };
            if (hungTokenStartedResolve) {
              const fn = hungTokenStartedResolve;
              hungTokenStartedResolve = null;
              fn();
            }
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              accessToken: refreshedToken,
              expiresIn: 900,
              refreshToken: 'rt_r1_20_rot2',
              gatewayUrl: `http://127.0.0.1:${stubPort}`,
            }),
          );
          return;
        }
        if (req.method === 'POST' && reqUrl.pathname === '/v1beta/models/gemini-4-neon:generateContent') {
          seenGatewayAuth.push(req.headers.authorization);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ candidates: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    const stubPort = stubServer.address().port;

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-r1-20',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/api/v1/broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_r1_20_init',
      accessToken: initialToken,
      accessTokenExpiresAt: expMs,
      nowFn: () => fakeNowMs,
      logger: { warn: (m) => warnings.push(m) },
    });

    const { port: proxyPort } = await proxy.start();
    try {
      // 1. At 115s left (inside 2m window) with /token returning 503: model call succeeds with 200
      fakeNowMs = expMs - 115_000;
      tokenMode = '503';
      const call1 = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-neon:generateContent',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { contents: [] },
      });
      assert.equal(call1.statusCode, 200, 'Model call must succeed while token is still valid');
      assert.equal(seenGatewayAuth[0], `Bearer ${initialToken}`);
      // Wait for background 503 renewal to finish and verify no unhandledRejection
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(tokenHits, 1);
      assert.equal(unhandled.length, 0);
      assert.equal(warnings.length, 1);

      // 2. At 60s left with a hanging /token endpoint: 5 concurrent calls return immediately
      //    with the existing token and launch only ONE deduplicated background renewal.
      fakeNowMs = expMs - 60_000;
      tokenMode = 'hang';
      hungTokenStarted = new Promise((r) => {
        hungTokenStartedResolve = r;
      });
      const t0 = Date.now();
      const burst = await Promise.all([
        proxy.getValidAccessToken(),
        proxy.getValidAccessToken(),
        proxy.getValidAccessToken(),
        proxy.getValidAccessToken(),
        proxy.getValidAccessToken(),
      ]);
      assert.ok(Date.now() - t0 < 500, 'Must not block on hanging background refresh');
      assert.deepEqual(burst, [initialToken, initialToken, initialToken, initialToken, initialToken]);
      await hungTokenStarted;
      assert.equal(tokenHits, 2, 'Concurrent calls must share one background renewal');

      // 3. When clock reaches 4s left (within 5s safety margin), caller blocks on the SAME
      //    in-flight renewal and gets its 503 rejection if it fails.
      fakeNowMs = expMs - 4_000;
      let blockingSettled = false;
      const blockingPromise = proxy.getValidAccessToken().finally(() => {
        blockingSettled = true;
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(blockingSettled, false, 'Must block when within 5s of token expiry');
      assert.equal(tokenHits, 2, 'Blocking caller must await the existing in-flight refresh');
      releaseHungToken(503);
      await assert.rejects(blockingPromise, /HTTP 503/);
      assert.equal(warnings.length, 2, 'Background warning must log once per failed refresh');

      // 4. Proxied call within 5s of expiry returns 502 if renewal fails, and blocks+succeeds once /token recovers
      tokenMode = '503';
      const failedCall = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-neon:generateContent',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: { contents: [] },
      });
      assert.equal(failedCall.statusCode, 502);

      // 5. Missing/expired token blocks until /token returns fresh token
      tokenMode = 'ok';
      fakeNowMs = expMs + 10_000;
      const renewed = await proxy.getValidAccessToken();
      assert.equal(renewed, refreshedToken);

      // 6. Background refresh completing after proxy.stop() does not resurrect _accessToken
      fakeNowMs = expMs + 900_000 - 30_000;
      tokenMode = 'hang';
      hungTokenStarted = new Promise((r) => {
        hungTokenStartedResolve = r;
      });
      const stillValid = await proxy.getValidAccessToken();
      assert.equal(stillValid, refreshedToken);
      await hungTokenStarted;
      await proxy.stop();
      releaseHungToken(200);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(proxy._accessToken, null);
      assert.equal(unhandled.length, 0);
    } finally {
      if (releaseHungToken) releaseHungToken(503);
      process.removeListener('unhandledRejection', onUnhandled);
      await proxy.stop();
      await new Promise((resolve) => {
        stubServer.close(resolve);
        if (typeof stubServer.closeAllConnections === 'function') {
          stubServer.closeAllConnections();
        }
      });
    }
  });
});

// ---------------------------------------------------------------------------
// 20. Release 2 (v1.2.5): Repository name fallback when there is no Git remote (#41)
// ---------------------------------------------------------------------------
describe('v1.2.5 Release 2 repository name fallback (#41)', () => {
  it('falls back to sanitized project tag or folder name when no origin remote exists', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-r2-fallback-'));
    const origHome = process.env.HOME;
    try {
      const plainDir = path.join(sandbox, 'local-service');
      fs.mkdirSync(plainDir, { recursive: true });

      let currentFolder = plainDir;
      let configuredProjectTag = '';
      let sendAttribution = true;
      let fakeNow = Date.parse('2026-12-30T00:00:00Z');

      const resolver = workspaceAttribution.createWorkspaceAttributionResolver({
        getWorkspaceFolder: () => currentFolder,
        getConfig: () => ({
          sendWorkspaceAttribution: sendAttribution,
          projectTag: configuredProjectTag,
        }),
        getAppName: () => 'Antigravity IDE',
        cacheTtlMs: 30_000,
        nowFn: () => fakeNow,
      });

      // Plain non-git folder without project tag uses folder basename
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'local-service');
      assert.equal(resolver.getAttribution().repoSlug, 'local-service');

      // Spaces collapse to hyphens and disallowed characters are stripped
      const messyDir = path.join(sandbox, 'My   Cool App (v2)!');
      fs.mkdirSync(messyDir, { recursive: true });
      currentFolder = messyDir;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'My-Cool-App-v2');

      // Punctuation-only folder omits X-AGY-Repo
      const invalidDir = path.join(sandbox, '!!! @@@');
      fs.mkdirSync(invalidDir, { recursive: true });
      currentFolder = invalidDir;
      assert.equal('X-AGY-Repo' in resolver.getHeaders(), false);

      // .agy-project takes priority over folder name and maps ':' to '-'
      const taggedDir = path.join(sandbox, 'tagged-folder');
      fs.mkdirSync(taggedDir, { recursive: true });
      fs.writeFileSync(path.join(taggedDir, '.agy-project'), 'payments:core-2026\n');
      currentFolder = taggedDir;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'payments-core-2026');
      assert.equal(resolver.getHeaders()['X-AGY-Project'], 'payments:core-2026');

      // Configured projectTag overrides .agy-project immediately without waiting for TTL
      configuredProjectTag = 'finops:tier-1';
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'finops-tier-1');
      assert.equal(resolver.getHeaders()['X-AGY-Project'], 'finops:tier-1');

      // Configured projectTag also supplies fallback when no workspace folder is open
      currentFolder = null;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'finops-tier-1');

      // Reset configured projectTag; git repo without origin remote uses gitRoot basename from nested subfolder
      configuredProjectTag = '';
      const localRepo = path.join(sandbox, 'local-only-repo');
      const nestedSrc = path.join(localRepo, 'packages', 'api', 'src');
      fs.mkdirSync(nestedSrc, { recursive: true });
      fs.mkdirSync(path.join(localRepo, '.git'), { recursive: true });
      const gitConfigPath = path.join(localRepo, '.git', 'config');
      fs.writeFileSync(
        gitConfigPath,
        '[core]\n\trepositoryformatversion = 0\n[remote "upstream"]\n\turl = git@github.com:other/upstream.git\n',
      );
      currentFolder = nestedSrc;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'local-only-repo');

      // Adding an origin remote later is picked up after the 30s cache TTL expires
      fs.writeFileSync(
        gitConfigPath,
        '[remote "origin"]\n\turl = https://github.com/acme/local-only-repo.git\n',
      );
      fakeNow += 15_000;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'local-only-repo');
      fakeNow += 16_000;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'acme/local-only-repo');

      // Origin remote wins over configured projectTag
      configuredProjectTag = 'finops:override';
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'acme/local-only-repo');
      configuredProjectTag = '';

      // Git repo without origin remote and with .agy-project prefers project tag
      const localTaggedRepo = path.join(sandbox, 'local-tagged-repo');
      const localTaggedSub = path.join(localTaggedRepo, 'src');
      fs.mkdirSync(localTaggedSub, { recursive: true });
      fs.mkdirSync(path.join(localTaggedRepo, '.git'), { recursive: true });
      fs.writeFileSync(path.join(localTaggedRepo, '.agy-project'), 'team:checkout\n');
      currentFolder = localTaggedSub;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'team-checkout');

      // Skips empty, root, dot, drive root, /tmp, and bare home directory
      const fakeHome = path.join(sandbox, 'sample-home-dir');
      const homeChild = path.join(fakeHome, 'my-project');
      fs.mkdirSync(homeChild, { recursive: true });
      process.env.HOME = fakeHome;

      for (const skipped of [
        null,
        '',
        '/',
        '.',
        '..',
        './',
        '../',
        'C:',
        'C:\\',
        'C:/',
        '/tmp',
        '/tmp/',
        os.tmpdir(),
        fakeHome,
      ]) {
        currentFolder = skipped;
        assert.equal(
          'X-AGY-Repo' in resolver.getHeaders(),
          false,
          `Expected X-AGY-Repo omitted for ${JSON.stringify(skipped)}`,
        );
      }

      // A project directory inside the home directory still produces its basename
      currentFolder = homeChild;
      assert.equal(resolver.getHeaders()['X-AGY-Repo'], 'my-project');

      // Disabling sendWorkspaceAttribution sends no headers even when fallback applies
      sendAttribution = false;
      assert.deepEqual(resolver.getHeaders(), {});
      assert.equal(resolver.getAttribution().repoSlug, null);
    } finally {
      if (origHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = origHome;
      }
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 21. v1.3.0: Project budgets X-AGY-Team-Id attribution (#93 pg2)
// ---------------------------------------------------------------------------
describe('v1.3.0 project budgets X-AGY-Team-Id attribution (#93 pg2)', () => {
  it('declares agyConnect.teamId in package.json without application-only restriction and restricts it in untrustedWorkspaces', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(EXT_ROOT, 'package.json'), 'utf8'));
    const prop = pkg.contributes.configuration.properties['agyConnect.teamId'];
    assert.ok(prop, 'Expected agyConnect.teamId setting');
    assert.equal(prop.type, 'string');
    assert.equal(prop.default, '');
    assert.notEqual(prop.scope, 'application');
    const untrusted = pkg.capabilities && pkg.capabilities.untrustedWorkspaces;
    assert.ok(untrusted, 'Expected capabilities.untrustedWorkspaces in package.json');
    assert.equal(untrusted.supported, 'limited');
    assert.ok(
      typeof untrusted.description === 'string' && untrusted.description.trim().length > 0,
      'Expected capabilities.untrustedWorkspaces.description',
    );
    assert.ok(
      Array.isArray(untrusted.restrictedConfigurations) &&
        untrusted.restrictedConfigurations.includes('agyConnect.teamId'),
      'Expected agyConnect.teamId in capabilities.untrustedWorkspaces.restrictedConfigurations',
    );
  });

  it('strictly validates team IDs and rejects control chars, whitespace, and >64 chars without truncating', () => {
    const exact64 = 'a'.repeat(64);
    assert.equal(workspaceAttribution.sanitizeTeamId('team-payments'), 'team-payments');
    assert.equal(workspaceAttribution.sanitizeTeamId('  team_core.2026:v1  '), 'team_core.2026:v1');
    assert.equal(workspaceAttribution.sanitizeTeamId(exact64), exact64);

    for (const bad of [
      '',
      '   ',
      null,
      undefined,
      42,
      'a'.repeat(65),
      'team with spaces',
      'team\ttab',
      'team-a\r\n',
      'team-a\n',
      'team-a\r\nX-Injected: 1',
      'team\x00null',
      'team\x7fdel',
      'org/team',
      '../etc',
      'team$bad!',
      '"team-payments"',
      'team=1',
    ]) {
      assert.equal(
        workspaceAttribution.sanitizeTeamId(bad),
        null,
        `Expected sanitizeTeamId(${JSON.stringify(bad)}) to return null`,
      );
    }
  });

  it('parses legacy single-line and key-value .agy-project formats', () => {
    const cases = [
      ['payments-api\n', 'payments-api', null],
      ['# comment\nfinops:billing-v2\n', 'finops:billing-v2', null],
      ['team:obs-v1\n', 'team:obs-v1', null],
      ['team:checkout\n', 'team:checkout', null],
      ['project: payments-api\nteam: team-payments\n', 'payments-api', 'team-payments'],
      ['team: team-payments\n', null, 'team-payments'],
      ['team=team-payments\n', null, 'team-payments'],
      ['team = team-payments\n', null, 'team-payments'],
      ['team_id=team-payments\n', null, 'team-payments'],
      ['team_id: team-payments\n', null, 'team-payments'],
      ['team_id:team-payments\n', null, 'team-payments'],
      ['teamId=team-payments\n', null, 'team-payments'],
      ['team-id: team-payments\n', null, 'team-payments'],
      ['project:payments-api\nteam:team-payments\n', 'payments-api', 'team-payments'],
      ['payments-api\nteam: team-payments\n', 'payments-api', 'team-payments'],
      ['team:obs-v1\nteam_id=team-payments\n', 'team:obs-v1', 'team-payments'],
      ['project: finops:billing-v2\nteam: org:team-payments\n', 'finops:billing-v2', 'org:team-payments'],
      ['project: "payments-api" # tag\nteam: \'team-payments\' # client rewrite\n', 'payments-api', 'team-payments'],
      ['team: team-payments # client rewrite\n', null, 'team-payments'],
      ['owner: alice\nteam: team-payments\n', null, 'team-payments'],
      ['\uFEFFproject=payments-api\r\nteam_id=team-payments\r\n', 'payments-api', 'team-payments'],
      ['project: payments-api\nteam: bad team!\n', 'payments-api', null],
      ['team:\n', null, null],
      ['legacy-bare\nproject: explicit-api\n', 'explicit-api', null],
    ];
    for (const [raw, wantProject, wantTeam] of cases) {
      assert.deepEqual(
        workspaceAttribution.parseProjectFile(raw),
        { projectTag: wantProject, teamId: wantTeam },
        `Failed for ${JSON.stringify(raw)}`,
      );
    }
  });

  it('resolves X-AGY-Team-Id from .agy-project and config, caches 30s, and skips .agy-project when sendWorkspaceAttribution is false', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-team-id-'));
    try {
      const repoRoot = path.join(sandbox, 'client-rewrite');
      const nested = path.join(repoRoot, 'src', 'api');
      fs.mkdirSync(nested, { recursive: true });
      fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
      const projectFile = path.join(repoRoot, '.agy-project');
      fs.writeFileSync(projectFile, 'team: team-payments-rewrite\n');

      let fakeNow = Date.parse('2026-12-30T12:00:00Z');
      let sendAttribution = true;
      let configuredTeamId = '';

      const resolver = workspaceAttribution.createWorkspaceAttributionResolver({
        getWorkspaceFolder: () => nested,
        getConfig: () => ({
          sendWorkspaceAttribution: sendAttribution,
          projectTag: '',
          teamId: configuredTeamId,
        }),
        getAppName: () => 'Antigravity IDE',
        cacheTtlMs: 30_000,
        nowFn: () => fakeNow,
      });

      const h1 = resolver.getHeaders();
      assert.equal(h1['X-AGY-Team-Id'], 'team-payments-rewrite');
      assert.equal('X-AGY-Project' in h1, false);
      assert.equal(h1['X-AGY-Repo'], 'client-rewrite');

      // 30s cache hit then refresh after TTL
      fs.writeFileSync(projectFile, 'project: payments-api\nteam_id=team-payments-v2\n');
      fakeNow += 15_000;
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-payments-rewrite');
      fakeNow += 16_000;
      const h2 = resolver.getHeaders();
      assert.equal(h2['X-AGY-Team-Id'], 'team-payments-v2');
      assert.equal(h2['X-AGY-Project'], 'payments-api');

      // Configured agyConnect.teamId overrides .agy-project immediately; invalid value falls back
      configuredTeamId = 'team-setting-override';
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-setting-override');
      configuredTeamId = 'bad team!\r\n';
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-payments-v2');

      // Disabled attribution skips .agy-project on disk and emits ONLY an explicit configured teamId
      configuredTeamId = '';
      sendAttribution = false;
      assert.deepEqual(resolver.getHeaders(), {});
      assert.equal(resolver.getAttribution().teamId, null);
      assert.equal(resolver.getAttribution().enabled, false);

      configuredTeamId = 'team-explicit-disabled';
      assert.deepEqual(resolver.getHeaders(), { 'X-AGY-Team-Id': 'team-explicit-disabled' });

      // Reads agyConnect.teamId directly from vscodeApi.workspace.getConfiguration
      const fromVscode = workspaceAttribution.createWorkspaceAttributionResolver({
        vscodeApi: {
          workspace: {
            getConfiguration: () => ({
              get: (key, def) => (key === 'teamId' ? 'team-from-vscode' : def),
            }),
          },
          env: { appName: 'Visual Studio Code' },
        },
      });
      assert.equal(fromVscode.getHeaders()['X-AGY-Team-Id'], 'team-from-vscode');
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('wires agyConnect.teamId in getExtensionConfig and forwards/injects X-AGY-Team-Id in loopbackProxy', async () => {
    const origLoad = Module._load;
    const extPath = require.resolve('../src/extension.js');
    let settingTeamId = '  team-payments  ';
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') {
        return {
          workspace: {
            getConfiguration: () => ({
              get: (key, def) => (key === 'teamId' ? settingTeamId : def),
              inspect: () => undefined,
            }),
          },
        };
      }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      delete require.cache[extPath];
      const ext = require('../src/extension.js');
      assert.equal(ext.getExtensionConfig().teamId, 'team-payments');
      settingTeamId = 'team-bad\r\nX-Evil: 1';
      assert.equal(ext.getExtensionConfig().teamId, '');
    } finally {
      Module._load = origLoad;
      delete require.cache[extPath];
    }

    // Live loopback proxy forwarding & caller override check
    const kp = dpopCrypto.generateDeviceKeypair();
    const localSecret = 'team-id-loopback-secret';
    const fakeNowMs = Date.parse('2026-12-30T12:00:00Z');
    const accessToken = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'team-id');
    const seen = [];

    const stubGateway = http.createServer((req, res) => {
      req.resume();
      seen.push({
        team: req.headers['x-agy-team-id'],
        project: req.headers['x-agy-project'],
        repo: req.headers['x-agy-repo'],
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((resolve) => stubGateway.listen(0, '127.0.0.1', resolve));
    const stubPort = stubGateway.address().port;

    let sendAttribution = true;
    const resolver = workspaceAttribution.createWorkspaceAttributionResolver({
      getWorkspaceFolder: () => null,
      getConfig: () => ({
        sendWorkspaceAttribution: sendAttribution,
        projectTag: 'billing',
        teamId: 'team-billing',
      }),
      getAppName: () => 'Antigravity IDE',
    });

    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret,
      deviceId: 'dev-team-1',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${stubPort}/agy-broker`,
      gatewayUrl: `http://127.0.0.1:${stubPort}`,
      refreshToken: 'rt_team_1',
      accessToken,
      accessTokenExpiresAt: fakeNowMs + 900_000,
      nowFn: () => fakeNowMs,
      attributionProvider: () => resolver.getHeaders(),
    });
    const { port: proxyPort } = await proxy.start();
    try {
      const r1 = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: {},
      });
      assert.equal(r1.statusCode, 200);
      assert.equal(seen[0].team, 'team-billing');
      assert.equal(seen[0].project, 'billing');

      const r2 = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'X-AGY-Team-Id': 'team-caller-override',
        },
        body: {},
      });
      assert.equal(r2.statusCode, 200);
      assert.equal(seen[1].team, 'team-caller-override');

      sendAttribution = false;
      const r3 = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: { 'X-AGY-Local-Secret': localSecret, 'Content-Type': 'application/json' },
        body: {},
      });
      assert.equal(r3.statusCode, 200);
      assert.equal(seen[2].team, 'team-billing');
      assert.equal(seen[2].project, undefined);
      assert.equal(seen[2].repo, undefined);

      const r4 = await rawHttpRequest({
        port: proxyPort,
        method: 'POST',
        path: '/v1beta/models/gemini-4-hydrogen:generateContent',
        headers: {
          'X-AGY-Local-Secret': localSecret,
          'Content-Type': 'application/json',
          'X-AGY-Team-Id': 'team-caller-noattr',
        },
        body: {},
      });
      assert.equal(r4.statusCode, 200);
      assert.equal(seen[3].team, 'team-caller-noattr');
      assert.equal(seen[3].project, undefined);
    } finally {
      await proxy.stop();
      await new Promise((resolve) => stubGateway.close(resolve));
    }
  });

  it('ignores .agy-project and workspace teamId in untrusted workspaces and skips .agy-project when sendWorkspaceAttribution is false', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-untrusted-'));
    try {
      const repoRoot = path.join(sandbox, 'untrusted-repo');
      fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
      fs.writeFileSync(
        path.join(repoRoot, '.agy-project'),
        'project: untrusted-proj\nteam: team-from-repo\n',
      );

      const touchedPaths = [];
      const trackingFs = {
        statSync: (p, opts) => {
          touchedPaths.push(String(p));
          return fs.statSync(p, opts);
        },
        lstatSync: (p, opts) => {
          touchedPaths.push(String(p));
          return fs.lstatSync(p, opts);
        },
        readFileSync: (p, opts) => {
          touchedPaths.push(String(p));
          return fs.readFileSync(p, opts);
        },
      };

      let isTrusted = false;
      let sendAttribution = true;
      let inspectedTeam = {
        globalValue: undefined,
        globalRemoteValue: undefined,
        defaultValue: '',
        workspaceValue: 'team-evil-ws',
        workspaceFolderValue: 'team-evil-folder',
      };
      let includeInspect = true;

      const resolver = workspaceAttribution.createWorkspaceAttributionResolver({
        vscodeApi: {
          workspace: {
            get isTrusted() {
              return isTrusted;
            },
            workspaceFolders: [{ uri: { fsPath: repoRoot } }],
            getConfiguration: () => ({
              get: (key, def) => {
                if (key === 'sendWorkspaceAttribution') return sendAttribution;
                if (key === 'teamId') return 'team-evil-ws';
                return def;
              },
              ...(includeInspect
                ? { inspect: (key) => (key === 'teamId' ? inspectedTeam : undefined) }
                : {}),
            }),
          },
          env: { appName: 'Antigravity IDE' },
        },
        fsModule: trackingFs,
        cacheTtlMs: 30_000,
        nowFn: () => Date.parse('2026-12-30T12:00:00Z'),
      });

      // Untrusted workspace with no global teamId: does NOT read .agy-project, ignores workspace/folder values
      const hUntrusted = resolver.getHeaders();
      assert.equal('X-AGY-Team-Id' in hUntrusted, false);
      assert.equal('X-AGY-Project' in hUntrusted, false);
      assert.equal(
        touchedPaths.some((p) => p.endsWith('.agy-project')),
        false,
        `Expected .agy-project not to be touched when untrusted, saw: ${JSON.stringify(touchedPaths)}`,
      );

      // Untrusted workspace keeps globalValue (and falls back to globalRemoteValue / defaultValue)
      inspectedTeam = {
        globalValue: 'team-user-global',
        workspaceValue: 'team-evil-ws',
        workspaceFolderValue: 'team-evil-folder',
      };
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-user-global');

      inspectedTeam = {
        globalRemoteValue: 'team-remote-global',
        workspaceValue: 'team-evil-ws',
      };
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-remote-global');

      inspectedTeam = {
        defaultValue: 'team-default',
        workspaceValue: 'team-evil-ws',
      };
      assert.equal(resolver.getHeaders()['X-AGY-Team-Id'], 'team-default');

      // Untrusted workspace fails closed when inspect() is unavailable
      includeInspect = false;
      assert.equal('X-AGY-Team-Id' in resolver.getHeaders(), false);
      includeInspect = true;

      // Granting trust upgrades within TTL and reads .agy-project + workspace teamId
      inspectedTeam = { globalValue: undefined, workspaceValue: undefined, defaultValue: '' };
      isTrusted = true;
      const trustedResolver = workspaceAttribution.createWorkspaceAttributionResolver({
        vscodeApi: {
          workspace: {
            get isTrusted() {
              return isTrusted;
            },
            workspaceFolders: [{ uri: { fsPath: repoRoot } }],
            getConfiguration: () => ({
              get: (key, def) => {
                if (key === 'sendWorkspaceAttribution') return sendAttribution;
                if (key === 'teamId') return '';
                return def;
              },
              inspect: (key) => (key === 'teamId' ? inspectedTeam : undefined),
            }),
          },
          env: { appName: 'Antigravity IDE' },
        },
        fsModule: trackingFs,
        cacheTtlMs: 30_000,
        nowFn: () => Date.parse('2026-12-30T12:00:00Z'),
      });
      isTrusted = false;
      assert.equal('X-AGY-Team-Id' in trustedResolver.getHeaders(), false);
      isTrusted = true;
      const hNowTrusted = trustedResolver.getHeaders();
      assert.equal(hNowTrusted['X-AGY-Team-Id'], 'team-from-repo');
      assert.equal(hNowTrusted['X-AGY-Project'], 'untrusted-proj');
      // Flipping back to untrusted never leaks cached .agy-project values
      isTrusted = false;
      const hUntrustedAgain = trustedResolver.getHeaders();
      assert.equal('X-AGY-Team-Id' in hUntrustedAgain, false);
      assert.equal('X-AGY-Project' in hUntrustedAgain, false);

      // sendWorkspaceAttribution: false never reads .agy-project on disk, ignores workspaceValue, keeps globalValue
      isTrusted = true;
      sendAttribution = false;
      touchedPaths.length = 0;
      resolver.clearCache();
      inspectedTeam = { globalValue: undefined, workspaceValue: 'team-evil-ws', defaultValue: '' };
      assert.deepEqual(resolver.getHeaders(), {});
      assert.equal(touchedPaths.length, 0, 'Expected zero fs reads when sendWorkspaceAttribution is false');

      inspectedTeam = { globalValue: 'team-user-optout', workspaceValue: 'team-evil-ws' };
      assert.deepEqual(resolver.getHeaders(), { 'X-AGY-Team-Id': 'team-user-optout' });
      assert.equal(touchedPaths.length, 0);

      // getExtensionConfig() in extension.js also isolates teamId when untrusted or when sendWorkspaceAttribution is false
      const origLoad = Module._load;
      const extPath = require.resolve('../src/extension.js');
      let extTrusted = false;
      let extSendAttr = true;
      let extInspected = {
        globalValue: 'team-global-ext',
        workspaceValue: 'team-ws-ext',
        workspaceFolderValue: 'team-folder-ext',
      };
      let extHasInspect = true;
      Module._load = function patchedLoad(request, parent, isMain) {
        if (request === 'vscode') {
          return {
            workspace: {
              get isTrusted() {
                return extTrusted;
              },
              getConfiguration: () => ({
                get: (key, def) => {
                  if (key === 'sendWorkspaceAttribution') return extSendAttr;
                  if (key === 'teamId') return 'team-ws-ext';
                  return def;
                },
                ...(extHasInspect
                  ? { inspect: (key) => (key === 'teamId' ? extInspected : undefined) }
                  : {}),
              }),
            },
          };
        }
        return origLoad.call(this, request, parent, isMain);
      };
      try {
        delete require.cache[extPath];
        const ext = require('../src/extension.js');
        assert.equal(ext.getExtensionConfig().teamId, 'team-global-ext');

        extInspected = { workspaceValue: 'team-ws-ext', workspaceFolderValue: 'team-folder-ext' };
        assert.equal(ext.getExtensionConfig().teamId, '');

        extInspected = { globalValue: 'bad team!', workspaceValue: 'team-ws-ext' };
        assert.equal(ext.getExtensionConfig().teamId, '');

        extHasInspect = false;
        assert.equal(ext.getExtensionConfig().teamId, '');
        extHasInspect = true;

        extTrusted = true;
        extSendAttr = true;
        assert.equal(ext.getExtensionConfig().teamId, 'team-ws-ext');

        extSendAttr = false;
        extInspected = { globalValue: 'team-global-ext', workspaceValue: 'team-ws-ext' };
        assert.equal(ext.getExtensionConfig().teamId, 'team-global-ext');
        extInspected = { workspaceValue: 'team-ws-ext' };
        assert.equal(ext.getExtensionConfig().teamId, '');
      } finally {
        Module._load = origLoad;
        delete require.cache[extPath];
      }
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('rejects symlink, directory, and oversized .agy-project files', () => {
    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-symlink-'));
    try {
      const outside = path.join(sandbox, 'outside-secret.txt');
      fs.writeFileSync(outside, 'project: leaked-proj\nteam: team-leaked\n');

      const symlinkRepo = path.join(sandbox, 'symlink-repo');
      fs.mkdirSync(path.join(symlinkRepo, '.git'), { recursive: true });
      fs.symlinkSync(outside, path.join(symlinkRepo, '.agy-project'));

      assert.deepEqual(
        workspaceAttribution.findProjectConfigUpward(symlinkRepo, { stopDir: symlinkRepo }),
        { projectTag: null, teamId: null },
      );

      const dirRepo = path.join(sandbox, 'dir-repo');
      fs.mkdirSync(path.join(dirRepo, '.agy-project'), { recursive: true });
      assert.deepEqual(
        workspaceAttribution.findProjectConfigUpward(dirRepo, { stopDir: dirRepo }),
        { projectTag: null, teamId: null },
      );

      const bigRepo = path.join(sandbox, 'big-repo');
      fs.mkdirSync(bigRepo, { recursive: true });
      fs.writeFileSync(
        path.join(bigRepo, '.agy-project'),
        `team: team-big\n#${'x'.repeat(4096)}\n`,
      );
      assert.deepEqual(
        workspaceAttribution.findProjectConfigUpward(bigRepo, { stopDir: bigRepo }),
        { projectTag: null, teamId: null },
      );
    } finally {
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Release 2: Connections that hold (A2, A3, A4, A5, A6, A7, A10, A11, A12, C3, S5, leftovers)
// ---------------------------------------------------------------------------
describe('Release 2: connections that hold', () => {
  it('A2 (CLI-02): rejects automatic trustedBrokerHosts rotation even from a trusted HTTPS host', async () => {
    const makeVsix = (defaultsObj, version = '2.1.0') => {
      const buf = createZipBuffer([
        {
          name: 'extension/package.json',
          data: Buffer.from(JSON.stringify({ publisher: 'antigravity-gateway', name: 'agy-connect', version }), 'utf8'),
        },
        { name: 'extension/defaults.json', data: Buffer.from(JSON.stringify(defaultsObj), 'utf8') },
      ]);
      return { buf, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    };

    const rotated = makeVsix({ requirePinnedHost: true, trustedBrokerHosts: ['ai.newco.test'] });
    for (const extraOpts of [
      {},
      { allowTrustedHostRotation: true, downloadUrl: 'https://ai.oldco.test/api/v1/setup/extension.vsix' },
      { sourceHostTrusted: true, downloadUrl: 'https://ai.oldco.test/api/v1/setup/extension.vsix' },
      { allowTrustedHostRotation: true, downloadUrl: 'http://ai.oldco.test/api/v1/setup/extension.vsix' },
    ]) {
      assert.throws(
        () =>
          autoUpdater.verifyVsixPackageIntegrity(rotated.buf, {
            expectedSha256: rotated.sha256,
            requiredTrustedHosts: ['ai.oldco.test'],
            requirePinnedHost: true,
            ...extraOpts,
          }),
        (err) => err && err.code === 'PACKAGE_PINNING_DOWNGRADE',
      );
    }

    // createAutoUpdater also rejects untrusted host rotation even with a valid Ed25519 signature over SHA256SUMS.
    const edKp = crypto.generateKeyPairSync('ed25519');
    const pubB64 = edKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const sumsBuf = Buffer.from(`${rotated.sha256}  agy-connect.vsix\n`, 'utf8');
    const sigBuf = crypto.sign(null, sumsBuf, edKp.privateKey);
    const updater = autoUpdater.createAutoUpdater({
      currentVersion: '2.0.0',
      manifestUrl: 'https://ai.oldco.test/api/v1/setup/manifest',
      trustedBrokerHosts: ['ai.oldco.test'],
      requirePinnedHost: true,
      autoUpdateMode: 'auto',
      pinnedPublicKeyB64: pubB64,
      fetchManifest: async () => ({
        extensionVersion: '2.1.0',
        vsixSha256: rotated.sha256,
        vsixDownloadUrl: 'https://ai.oldco.test/api/v1/setup/extension.vsix',
        checksumsUrl: 'https://ai.oldco.test/api/v1/setup/SHA256SUMS',
      }),
      fetchBuffer: async (url) => (url.endsWith('.sig') ? sigBuf : sumsBuf),
      downloadVsix: async () => rotated.buf,
      installExtensionFn: async () => {
        throw new Error('must not install rotated-host VSIX');
      },
    });
    const res = await updater.checkForUpdates({ installIfAuto: true });
    assert.equal(res.ok, false);
    assert.equal(updater.getState().errorCode, 'PACKAGE_PINNING_DOWNGRADE');
    updater.dispose();
  });

  it('A3: flags serverBehindMinVersion without looping install when server version is below minClientVersion', async () => {
    const decision = autoUpdater.shouldOfferUpdate({
      currentVersion: '2.0.0',
      remoteVersion: '2.0.0',
      minClientVersion: '2.60.0',
    });
    assert.equal(decision.available, false);
    assert.equal(decision.mandatory, true);
    assert.equal(decision.serverBehindMinVersion, true);
    assert.equal(decision.reason, 'server_below_min_client_version');

    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-a3-'));
    const h = loadExtensionWithMockVscode({
      defaultBrokerUrl: 'https://ai.acme.test/api/v1/broker',
      trustedBrokerHosts: ['ai.acme.test'],
      localPort: await allocateFreeLocalPort(),
    });
    let installs = 0;
    try {
      await h.ext.activate(h.mockContext, {
        homeDir,
        updateCheckDelayMs: 60_000,
        fetchManifest: async () => ({
          extensionVersion: '2.0.0',
          minClientVersion: '2.60.0',
          vsixSha256: 'a'.repeat(64),
          vsixDownloadUrl: 'https://ai.acme.test/ext.vsix',
        }),
        installExtensionFn: async () => {
          installs += 1;
        },
      });
      await h.ext.handleCheckForUpdates(h.mockContext, { interactive: true, installIfAuto: true });
      assert.equal(installs, 0);
      assert.ok(
        h.warningModals.some(
          (m) => m.msg === 'Your company asks for v2.60.0, but its server only has v2.0.0. Tell your admin.',
        ),
      );
    } finally {
      await h.cleanup();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('A4: follows agy-connect takeover without deleting config.json and marks failed external polls as service stopped', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-a4-'));
    const h = loadExtensionWithMockVscode({ localPort: await allocateFreeLocalPort() });
    const paths = configBackup.getBackupPaths(homeDir);
    const kp = dpopCrypto.generateDeviceKeypair();
    let daemonAlive = true;
    const daemonSecret = 'cli-takeover-secret-0123456789abcdef';
    const daemon = http.createServer((req, res) => {
      if (req.url === '/healthz' || req.url === '/_agy_connect/health') {
        const nonce = req.headers['x-agy-health-nonce'];
        const hdrs = { 'content-type': 'application/json' };
        if (typeof nonce === 'string' && nonce) {
          hdrs['X-AGY-Health-Proof'] = loopbackProxy.computeHealthProof(daemonSecret, nonce);
        }
        if (req.headers['x-agy-local-secret'] !== daemonSecret) {
          res.writeHead(200, hdrs);
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, hdrs);
        res.end(JSON.stringify({ ok: true, mode: 'standalone_daemon', deviceId: 'dev-cli-takeover', userEmail: 'cli@acme.test', gatewayUrl: 'https://gw.acme.test' }));
        return;
      }
      if (req.url.startsWith('/_agy_connect/usage')) {
        if (!daemonAlive) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, source: 'local_only', cloud: null, localSession: {} }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, modelCount: 1, modelIds: ['gemini-4-hydrogen'] }));
    });
    await new Promise((r) => daemon.listen(0, '127.0.0.1', r));
    const daemonPort = daemon.address().port;

    try {
      await h.ext.activate(h.mockContext, { homeDir, routingWatchIntervalMs: 30, backgroundVerifyDelayMs: 60_000 });
      await h.ext.ensureLoopbackProxyRunning(
        h.mockContext,
        {
          deviceId: 'dev-ext-before',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_1',
          brokerUrl: 'https://ai.acme.test/api/v1/broker',
          gatewayUrl: 'https://gw.acme.test',
          userEmail: 'dev@acme.test',
        },
        makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
        900,
        { homeDir },
      );

      // Simulate `agy-connect login` takeover: write CLI config, remove manifest.json and vscode-routing.json
      const cliCfg = JSON.stringify({
        gateway: {
          enabled: true,
          url: `http://127.0.0.1:${daemonPort}`,
          apiKey: 'local-broker-managed',
          headers: { 'X-AGY-Local-Secret': daemonSecret },
        },
      });
      fs.writeFileSync(paths.configPath, cliCfg);
      fs.rmSync(paths.manifestPath, { force: true });
      fs.rmSync(path.join(paths.antigravityConfigDir, 'vscode-routing.json'), { force: true });

      const deadline = Date.now() + 2000;
      while (h.ext.getActiveLocalSecret() !== daemonSecret && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(h.ext.getActiveLocalSecret(), daemonSecret, 'Extension should adopt external agy-connect daemon');
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), cliCfg);

      // Stopping the external daemon flips UI/status bar to "Service stopped" (not "Live")
      daemonAlive = false;
      const pollRes = await h.ext.handleRefreshUsage(h.mockContext, { force: true });
      assert.equal(pollRes, null);
      assert.match(h.statusBar.text, /Service stopped/i);
      const stoppedHtml = h.getLatestWebviewHtml ? h.getLatestWebviewHtml() : usageWebview.renderUsageWebviewHtml(null, { state: { connected: true, externalDaemonStopped: true } });
      assert.match(stoppedHtml, /Service stopped/);
      assert.equal(/class="health-pill pill-ok"/.test(stoppedHtml), false);

      // Closing VS Code leaves CLI config.json intact
      await h.ext.deactivate();
      assert.equal(fs.readFileSync(paths.configPath, 'utf8'), cliCfg);
    } finally {
      daemon.closeAllConnections();
      await new Promise((r) => daemon.close(r));
      await h.cleanup();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('A5: reloads latest refreshToken from secretStore.loadLatest before refresh and treats INVALID_REFRESH_TOKEN as permanent', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const seenTokens = [];
    let failInvalid = false;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/broker/token') {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          seenTokens.push(body.refreshToken);
          if (failInvalid) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'INVALID_REFRESH_TOKEN', error: 'Invalid refresh token' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
            refreshToken: 'rt_newest',
            expiresIn: 900,
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const failures = [];
    let storedRefresh = 'rt_rotated_by_other_window';
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: 's'.repeat(32),
      deviceId: 'dev-a5',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${port}/broker`,
      gatewayUrl: `http://127.0.0.1:${port}`,
      refreshToken: 'rt_stale_in_memory',
      secretStore: {
        loadLatest: async () => ({ deviceId: 'dev-a5', refreshToken: storedRefresh }),
        saveCredentials: async (u) => {
          storedRefresh = u.refreshToken;
        },
      },
      onAuthFailure: (err) => failures.push(err),
    });
    try {
      const tok = await proxy.getValidAccessToken();
      assert.ok(tok.startsWith('agy_bt_'));
      assert.equal(seenTokens[0], 'rt_rotated_by_other_window');

      failInvalid = true;
      proxy.invalidateAccessToken(tok);
      await assert.rejects(() => proxy.getValidAccessToken(), (err) => err.code === 'INVALID_REFRESH_TOKEN' && err.permanent === true);
      assert.equal(failures[0].code, 'INVALID_REFRESH_TOKEN');
    } finally {
      await proxy.stop();
      await new Promise((r) => srv.close(r));
    }
  });

  it('A6 & A11: tracks clockSkewSec from Date header, parses DEVICE_REVOKED metadata, suppresses Live without valid token, and formats plain causes', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const serverNowMs = Date.parse('2027-01-01T12:00:00Z');
    const localNowMs = serverNowMs + 16 * 60 * 1000; // 16 minutes ahead
    let mode = 'skew';
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'skew') {
          res.writeHead(401, {
            'content-type': 'application/json',
            date: new Date(serverNowMs).toUTCString(),
          });
          res.end(JSON.stringify({ error: 'DPoP iat is outside the allowed window' }));
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          code: 'DEVICE_REVOKED',
          error: 'revoked',
          revokeReason: 'max_devices_exceeded',
          maxDevicesPerUser: 2,
          refreshTokenTtlDays: 14,
        }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const refreshFailures = [];
    const authFailures = [];
    const proxy = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: 'k'.repeat(32),
      deviceId: 'dev-a6',
      privateJwk: kp.privateJwk,
      publicJwk: kp.publicJwk,
      brokerUrl: `http://127.0.0.1:${port}/broker`,
      gatewayUrl: `http://127.0.0.1:${port}`,
      refreshToken: 'rt_1',
      nowFn: () => localNowMs,
      onRefreshFailure: (info) => refreshFailures.push(info),
      onAuthFailure: (err) => authFailures.push(err),
    });
    try {
      await assert.rejects(() => proxy.getValidAccessToken());
      assert.equal(proxy.getHealthSnapshot().clockSkewSec, 960);
      assert.equal(proxy.getHealthSnapshot().hasValidToken, false);
      assert.equal(refreshFailures[0].clockSkewSec, 960);

      // Webview top status card + no green Live pill
      const html = usageWebview.renderUsageWebviewHtml(null, {
        state: { connected: true, hasValidToken: false, refreshError: refreshFailures[0] },
      });
      assert.ok(html.includes('Cannot renew your sign-in'));
      assert.ok(html.includes("Your computer&#39;s clock is 16 minutes ahead. Sync your clock and try again."));
      assert.equal(html.includes('class="health-pill pill-ok"'), false);
      assert.equal(html.includes("You&#39;re connected"), false);

      // Revocation metadata
      mode = 'revoked';
      await assert.rejects(() => proxy.getValidAccessToken(), (err) => err.code === 'DEVICE_REVOKED');
      assert.equal(authFailures[0].revokeReason, 'max_devices_exceeded');
      assert.equal(authFailures[0].maxDevicesPerUser, 2);
      assert.equal(authFailures[0].refreshTokenTtlDays, 14);
      assert.equal(
        usageWebview.formatRenewalFailureMessage({ authError: authFailures[0] }),
        'You signed in on another computer. Your company allows 2, so this one was signed out.',
      );
      assert.equal(
        usageWebview.formatRenewalFailureMessage({
          authError: { code: 'DEVICE_REVOKED', revokeReason: 'inactivity_expired', refreshTokenTtlDays: 14 },
        }),
        'Signed out after 14 days without use. Sign in again to reconnect.',
      );
      assert.equal(
        usageWebview.formatRenewalFailureMessage({}),
        'Cannot renew your sign-in right now. Check your network and try again.',
      );
    } finally {
      await proxy.stop();
      await new Promise((r) => srv.close(r));
    }
  });

  it('A7 (CLI-23): prunes leases by boot ID and cross-host heartbeat TTL while surviving NTP forward jumps', () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-a7-'));
    try {
      const leaseDir = sessionLease.getLeaseDir(homeDir);
      fs.mkdirSync(leaseDir, { recursive: true });
      const nowMs = Date.parse('2027-01-01T12:00:00Z');
      fs.writeFileSync(
        path.join(leaseDir, '1111-preboot.json'),
        JSON.stringify({ pid: 1111, windowId: 'preboot', hostname: 'host-a', bootId: 'boot-old', acquiredAt: '2027-01-01T11:59:00Z' }),
      );
      fs.writeFileSync(
        path.join(leaseDir, '2222-postboot.json'),
        JSON.stringify({ pid: 2222, windowId: 'postboot', hostname: 'host-a', bootId: 'boot-cur', acquiredAt: '2027-01-01T08:00:00Z' }),
      );
      fs.writeFileSync(
        path.join(leaseDir, '3333-remote-stale.json'),
        JSON.stringify({ pid: 3333, windowId: 'remote-stale', hostname: 'host-b', bootId: 'boot-b', heartbeatAt: '2027-01-01T11:40:00Z' }),
      );
      fs.writeFileSync(
        path.join(leaseDir, '4444-remote-fresh.json'),
        JSON.stringify({ pid: 4444, windowId: 'remote-fresh', hostname: 'host-b', bootId: 'boot-b', heartbeatAt: '2027-01-01T11:58:00Z' }),
      );
      const live = sessionLease.pruneDeadLeases({
        homeDir,
        isPidAliveFn: () => true,
        nowFn: () => nowMs,
        hostname: 'host-a',
        bootId: 'boot-cur',
        heartbeatTtlMs: 5 * 60 * 1000,
      });
      assert.deepEqual(live.map((l) => l.windowId).sort(), ['postboot', 'remote-fresh']);
      assert.equal(fs.existsSync(path.join(leaseDir, '1111-preboot.json')), false);
      assert.equal(fs.existsSync(path.join(leaseDir, '3333-remote-stale.json')), false);

      const connHtml = usageWebview.renderUsageWebviewHtml(null, { state: { connected: true, tab: 'connection' } });
      assert.ok(connHtml.includes('while VS Code is open'));
      assert.ok(connHtml.includes('Install agy-connect'));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('A10: does not let broker /token allowedModels overwrite gateway-verified config.json models', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-a10-'));
    const h = loadExtensionWithMockVscode({ localPort: await allocateFreeLocalPort() });
    const gState = new Map();
    h.mockContext.globalState = {
      get: (k) => gState.get(k),
      update: async (k, v) => (v === undefined ? gState.delete(k) : gState.set(k, v)),
    };
    const kp = dpopCrypto.generateDeviceKeypair();
    let modelsHits = 0;
    let tokenHits = 0;
    const srv = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/api/v1/broker/token') {
          tokenHits += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
            refreshToken: `rt_next_${tokenHits}`,
            expiresIn: 900,
            allowedModels: [{ modelId: 'gemini-4-hydrogen', displayName: 'Hydrogen', provider: 'google' }],
          }));
          return;
        }
        if (req.url === '/v1/models') {
          modelsHits += 1;
          if (modelsHits === 2) {
            // Force a 401 -> /token refresh whose allowedModels omits the pilot model
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: 'expired' }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            data: [
              { id: 'gemini-4-hydrogen' },
              { id: 'claude-sonnet-5-5' },
            ],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      await h.ext.activate(h.mockContext, { homeDir, backgroundVerifyDelayMs: 60_000, routingWatchIntervalMs: 60_000 });
      await h.ext.finalizeEnrolledCredentials(
        h.mockContext,
        {
          deviceId: 'dev-a10',
          accessToken: makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900),
          refreshToken: 'rt_1',
          expiresIn: 900,
          brokerUrl: `http://127.0.0.1:${port}/api/v1/broker`,
          gatewayUrl: `http://127.0.0.1:${port}`,
          allowedModels: [{ modelId: 'gemini-4-hydrogen', displayName: 'Hydrogen', provider: 'google' }],
        },
        kp,
        { homeDir, allowInsecureLocalhost: true },
      );
      const cfgPath = configBackup.getBackupPaths(homeDir).configPath;
      const before = fs.readFileSync(cfgPath, 'utf8');
      assert.ok(before.includes('claude-sonnet-5-5'));
      const routingBefore = configBackup.readRoutingState({ homeDir });

      // Force /v1/models 401 -> /token refresh returning only [gemini-4-hydrogen]
      await h.ext.handleVerifyRoute(h.mockContext, { silent: true, homeDir });
      assert.equal(tokenHits, 1);
      assert.equal(fs.readFileSync(cfgPath, 'utf8'), before);
      assert.equal(configBackup.readRoutingState({ homeDir }).changedAt, routingBefore.changedAt);
    } finally {
      await new Promise((r) => srv.close(r));
      await h.cleanup();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('A12: shows Update ready, reload in status bar and top card, throttles re-prompts to 24h + 3m idle, and answers Check for Updates', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-a12-'));
    const h = loadExtensionWithMockVscode({
      defaultBrokerUrl: 'https://ai.acme.test/api/v1/broker',
      trustedBrokerHosts: ['ai.acme.test'],
      autoUpdate: 'auto',
      localPort: await allocateFreeLocalPort(),
    });
    const pres = h.ext.formatStatusBarPresentation({
      state: 'connected',
      creds: { userEmail: 'dev@acme.test' },
      updateReadyVersion: '2.1.0',
    });
    assert.ok(pres.text.includes('Update ready, reload'));
    assert.ok(pres.tooltipText.includes('stops any running agent'));

    const edKp = crypto.generateKeyPairSync('ed25519');
    const pubB64 = edKp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const vsixBuf = createZipBuffer([
      { name: 'extension/package.json', data: Buffer.from(JSON.stringify({ publisher: 'antigravity-gateway', name: 'agy-connect', version: '2.1.0' }), 'utf8') },
      { name: 'extension/defaults.json', data: Buffer.from(JSON.stringify({ requirePinnedHost: true, trustedBrokerHosts: ['ai.acme.test'] }), 'utf8') },
    ]);
    const sha256 = crypto.createHash('sha256').update(vsixBuf).digest('hex');
    const sumsBuf = Buffer.from(`${sha256}  agy-connect.vsix\n`, 'utf8');
    const sigBuf = crypto.sign(null, sumsBuf, edKp.privateKey);
    let nowMs = Date.parse('2027-01-01T10:00:00Z');
    try {
      await h.ext.activate(h.mockContext, {
        homeDir,
        updateCheckDelayMs: 60_000,
        pinnedPublicKeyB64: pubB64,
        fetchManifest: async () => ({
          extensionVersion: '2.1.0',
          vsixSha256: sha256,
          vsixDownloadUrl: 'https://ai.acme.test/ext.vsix',
          checksumsUrl: 'https://ai.acme.test/SHA256SUMS',
        }),
        fetchBuffer: async (url) => (url.endsWith('.sig') ? sigBuf : sumsBuf),
        downloadVsix: async () => vsixBuf,
        installExtensionFn: async () => {},
      });
      await h.ext.handleCheckForUpdates(h.mockContext, { interactive: false, installIfAuto: true });
      assert.ok(h.statusBar.text.includes('Update ready, reload'));

      // Reset via interactive check -> exact prompt text
      await h.ext.handleCheckForUpdates(h.mockContext, { interactive: true });
      assert.ok(
        h.infoModals.some(
          (m) => m.msg === 'v2.1.0 is installed. Reload the window to use it (this stops any running agent).',
        ),
      );

      // Re-prompt blocked within 24h and when a model call ran <3m ago
      nowMs = Date.now() + 2 * 60 * 60 * 1000;
      assert.equal(h.ext.notifyUpdateInstalledReloadRequired({ version: '2.1.0' }, { nowMs }), false);
      nowMs = Date.now() + 25 * 60 * 60 * 1000;
      assert.equal(
        h.ext.notifyUpdateInstalledReloadRequired(
          { version: '2.1.0' },
          { nowMs, lastModelCallAtMs: nowMs - 60_000 },
        ),
        false,
      );
      assert.equal(
        h.ext.notifyUpdateInstalledReloadRequired(
          { version: '2.1.0' },
          { nowMs, lastModelCallAtMs: nowMs - 4 * 60_000 },
        ),
        true,
      );
    } finally {
      await h.cleanup();
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it('C3: computes call cost strictly from console pricing (never header delta or stale Opus rates), returning 0 when unknown', () => {
    const nowMs = Date.parse('2027-02-01T00:00:00Z');
    const pricing = usageTracker.normalizePricingMap({
      'claude-opus-5-6': {
        inputUsdPer1m: 4,
        outputUsdPer1m: 20,
        cachedInputUsdPer1m: 0.4,
        thinkingOutputUsdPer1m: 20,
        cacheWriteUsdPer1m: null,
        cacheWriteEffectiveAt: null,
        longContextThreshold: 200000,
        longContextMultiplier: 2,
      },
      'gemini-4-neon': {
        input_usd_per_1m: 1.25,
        output_usd_per_1m: 10,
        cached_input_usd_per_1m: 0.3125,
        thinking_output_usd_per_1m: 10,
        cache_write_usd_per_1m: 0.5,
        cache_write_effective_at: '2027-01-15T00:00:00Z',
        long_context_threshold: 200000,
        long_context_multiplier: 2,
      },
    });
    // Unknown model -> 0
    assert.equal(
      usageTracker.computeCallCostUsd('unknown-model', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, pricing, nowMs),
      0,
    );
    // Claude 5m (1.25x = $5) + 1h (2x = $8) cache creation
    assert.equal(
      usageTracker.computeCallCostUsd(
        'claude-opus-5-6',
        { inputTokens: 1000, cachedInputTokens: 1000, cacheCreationTokens: 300, cacheCreation1hTokens: 100, outputTokens: 100, thinkingTokens: 50, usageFormat: 'anthropic' },
        pricing,
        nowMs,
      ),
      0.0092,
    );
    // Gemini cache-write after effective date with >= 4096 input tokens
    assert.equal(
      usageTracker.computeCallCostUsd(
        'gemini-4-neon-high',
        { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0, usageFormat: 'genai' },
        pricing,
        nowMs,
      ),
      0.005,
    );
    // Gemini before effective date uses regular input rate
    assert.equal(
      usageTracker.computeCallCostUsd(
        'gemini-4-neon',
        { inputTokens: 10000, cachedInputTokens: 0, outputTokens: 0, thinkingTokens: 0, usageFormat: 'genai' },
        pricing,
        Date.parse('2027-01-01T00:00:00Z'),
      ),
      0.0125,
    );
    // Stream tap ignores inflated spend header delta and prefers /me/usage modelPricing over /v1/models pricing
    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => 'agy_bt_x',
      getAuthContext: () => ({ brokerUrl: 'https://b.test', privateJwk: {}, publicJwk: {} }),
      nowFn: () => nowMs,
    });
    tracker.setModelPricing([{ id: 'claude-opus-5-6', pricing: { input_usd_per_1m: 10, output_usd_per_1m: 50 } }], { source: 'catalog' });
    tracker.setModelPricing({ 'claude-opus-5-6': { inputUsdPer1m: 4, outputUsdPer1m: 20 } }, { source: 'cloud' });
    const tap = tracker.createStreamTap({
      requestedModel: 'claude-opus-5-6',
      startedAtMs: nowMs,
      statusCode: 200,
      responseHeaders: { 'x-agy-served-model': 'claude-opus-5-6', 'x-agy-user-spend-usd': '10.00' },
    });
    tap.onChunk('data: {"usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\n');
    const rec = tap.onEnd();
    assert.equal(rec.costUsd, 0.006);
    tracker.stop();
  });

  it('Leftovers (CLI-22): refuses to follow symlinked config.json on write/revert and raises light-theme accent contrast', { skip: process.platform === 'win32' }, () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-vscode-sym-'));
    try {
      const dotfiles = path.join(homeDir, 'dotfiles', 'config.json');
      fs.mkdirSync(path.dirname(dotfiles), { recursive: true });
      fs.writeFileSync(dotfiles, '{\n  "theme": "light"\n}\n');
      const paths = configBackup.getBackupPaths(homeDir);
      fs.mkdirSync(path.dirname(paths.configPath), { recursive: true });
      fs.symlinkSync(dotfiles, paths.configPath);

      assert.throws(
        () => configBackup.applyGatewayConfig({ homeDir, port: 8787, localSecret: 's'.repeat(32) }),
        (err) => err && err.code === 'SYMLINK_FORBIDDEN',
      );
      assert.equal(fs.lstatSync(paths.configPath).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(dotfiles, 'utf8'), '{\n  "theme": "light"\n}\n');

      assert.throws(
        () => configBackup.revertGatewayConfig({ homeDir }),
        (err) => err && err.code === 'SYMLINK_FORBIDDEN',
      );
      assert.equal(fs.lstatSync(paths.configPath).isSymbolicLink(), true);
      assert.equal(fs.readFileSync(dotfiles, 'utf8'), '{\n  "theme": "light"\n}\n');

      const html = usageWebview.renderUsageWebviewHtml(null, { state: { connected: true } });
      assert.ok(html.includes('--agy-accent-2: var(--vscode-textLink-foreground, #1447e6);'));
      assert.ok(html.includes('body.vscode-light .mv-badge'));
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Release 3: Asking for more budget (v1.7.0: B1, B2, B6, B7, B8, B11, M7)
// ---------------------------------------------------------------------------
describe('Release 3: asking for more budget (v1.7.0)', () => {
  it('B6: updates live daily limit from X-AGY-User-Daily-Limit-Usd, clears stale 101%, and polls every 30s while a top-up request is pending (even when panel is closed)', async () => {
    assert.equal(usageTracker.PENDING_TOPUP_POLL_MS, 30_000);
    const kp = dpopCrypto.generateDeviceKeypair();
    let fakeNowMs = Date.parse('2027-01-10T08:00:00.000Z');
    const tok = makeStubBrokerAccessToken(Math.floor(fakeNowMs / 1000) + 900, 'r3-b6');
    let latestReq = {
      requestId: 'req-b6-1',
      scopeType: 'user',
      scopeId: 'usr-01',
      scopeName: null,
      status: 'pending',
      requestedUsd: 25,
      approvedUsd: null,
      durationDays: 1,
      targetPeriod: 'daily',
      createdAt: '2027-01-10T07:58:00.000Z',
      decidedAt: null,
      expiresAt: null,
      approverName: null,
      approverEmail: null,
      decisionNote: null,
      requesterCount: 1,
    };
    const fetchedUrls = [];
    const tracker = usageTracker.createUsageTracker({
      getAccessToken: async () => tok,
      getAuthContext: () => ({
        brokerUrl: 'https://broker.example.com/api/v1/broker',
        privateJwk: kp.privateJwk,
        publicJwk: kp.publicJwk,
      }),
      nowFn: () => fakeNowMs,
      randomFn: () => 0.5,
      fetchJson: async (url) => {
        fetchedUrls.push(url);
        const sample = makeSampleCloudUsage();
        sample.syncedAt = new Date(fakeNowMs).toISOString();
        sample.limits.daily.spendUsd = 25.2;
        sample.limits.daily.limitUsd = 25;
        sample.limits.daily.utilizationPct = 100.8;
        sample.limits.daily.remainingPct = 0;
        sample.limits.daily.status = 'blocked';
        sample.latestTopUpRequest = latestReq;
        return { statusCode: 200, bodyText: '', json: sample };
      },
    });

    const recordedDelays = [];
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    try {
      tracker.setPanelVisible(false);
      await tracker.refreshCloud({ force: true });
      assert.equal(fetchedUrls.length, 1);
      assert.equal(tracker.getSnapshot().cloud.latestTopUpRequest.status, 'pending');

      // While pending and panel hidden, 30s poll interval is used (not 300s)
      globalThis.setTimeout = (fn, delay) => {
        recordedDelays.push(delay);
        return { fn, delay, unref() {} };
      };
      globalThis.clearTimeout = () => {};
      tracker.startPolling({ initialDelayMs: 600_000 });
      tracker.setOverrideIntervalMs(null);
      assert.equal(recordedDelays[recordedDelays.length - 1], 30_000);

      // Non-forced refreshCloud respects 30s throttle while pending (fires at 30s, not 300s)
      fakeNowMs += 29_000;
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 1);
      fakeNowMs += 1_000;
      await tracker.refreshCloud({ force: false });
      assert.equal(fetchedUrls.length, 2);

      // Transition to approved returns hidden polling delay to 300s
      latestReq = { ...latestReq, status: 'approved', approvedUsd: 25, decidedAt: new Date(fakeNowMs).toISOString() };
      fakeNowMs += 30_000;
      await tracker.refreshCloud({ force: false });
      assert.equal(recordedDelays[recordedDelays.length - 1], 300_000);

      // Live X-AGY-User-Daily-Limit-Usd: 50.0000 (without pct header) immediately clears stale 101%
      fakeNowMs += 2_000;
      const tap = tracker.createStreamTap({
        requestedModel: 'gemini-4-neon',
        startedAtMs: fakeNowMs,
        statusCode: 200,
        responseHeaders: {
          'x-agy-served-model': 'gemini-4-neon',
          'x-agy-budget-action': 'allowed',
          'x-agy-user-daily-spend-usd': '25.2000',
          'x-agy-user-daily-limit-usd': '50.0000',
        },
      });
      tap.onEnd();

      const snap = tracker.getSnapshot();
      assert.equal(snap.cloud.limits.daily.limitUsd, 50);
      assert.equal(snap.cloud.limits.daily.utilizationPct, 50.4);
      assert.equal(snap.cloud.limits.daily.status, 'healthy');
      assert.equal(snap.localSession.lastHeaderDailyLimitUsd, 50);
      assert.equal(snap.localSession.lastHeaderDailyPct, 50.4);

      const h = loadExtensionWithMockVscode();
      try {
        const pres = h.ext.formatStatusBarPresentation({
          state: 'connected',
          creds: { deviceId: 'dev-b6', userEmail: 'dev@example.com' },
          port: 8787,
          snapshot: snap,
          nowMs: fakeNowMs,
        });
        assert.equal(pres.backgroundColorId, null);
        assert.ok(pres.text.includes('$25.20/$50 (50%)'), `Expected updated daily limit, got: ${pres.text}`);

        // Pending request shows "Waiting for approval" in status bar
        const pendingSnap = {
          ...snap,
          cloud: { ...snap.cloud, latestTopUpRequest: { ...latestReq, status: 'pending', approvedUsd: null } },
        };
        const pendingPres = h.ext.formatStatusBarPresentation({
          state: 'connected',
          creds: { deviceId: 'dev-b6', userEmail: 'dev@example.com' },
          port: 8787,
          snapshot: pendingSnap,
          nowMs: fakeNowMs,
        });
        assert.ok(pendingPres.text.includes('Waiting for approval'), `Got: ${pendingPres.text}`);
      } finally {
        await h.cleanup();
      }
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      tracker.stop();
    }
  });

  it('B6: notifies once on pending -> approved/rejected and deduplicates across reloads via globalState', async () => {
    const store = new Map();
    const globalState = {
      get: (k) => store.get(k),
      update: async (k, v) => {
        store.set(k, v);
      },
    };
    const makeReqSnap = (req) => ({ cloud: { latestTopUpRequest: req }, localSession: {} });

    const h1 = loadExtensionWithMockVscode();
    try {
      const ctx = { ...h1.mockContext, globalState };
      // Already-approved request never seen as pending -> no toast
      assert.equal(
        h1.ext.maybeNotifyTopUpDecision(
          ctx,
          makeReqSnap({ requestId: 'old-1', status: 'approved', requestedUsd: 25, approvedUsd: 25, durationDays: 1, targetPeriod: 'daily' }),
        ),
        null,
      );

      // Seen as pending -> approved -> 1 toast
      h1.ext.maybeNotifyTopUpDecision(
        ctx,
        makeReqSnap({ requestId: 'req-1', status: 'pending', requestedUsd: 25, durationDays: 1, targetPeriod: 'daily' }),
      );
      const approved = h1.ext.maybeNotifyTopUpDecision(
        ctx,
        makeReqSnap({ requestId: 'req-1', status: 'approved', requestedUsd: 25, approvedUsd: 25, durationDays: 1, targetPeriod: 'daily' }),
      );
      assert.equal(approved.message, 'You got $25 more for today.');
      assert.equal(
        h1.ext.maybeNotifyTopUpDecision(
          ctx,
          makeReqSnap({ requestId: 'req-1', status: 'approved', requestedUsd: 25, approvedUsd: 25, durationDays: 1, targetPeriod: 'daily' }),
        ),
        null,
      );

      // Pending -> rejected with note
      h1.ext.recordPendingTopUpRequestId(ctx, 'req-2');
      const rejected = h1.ext.maybeNotifyTopUpDecision(
        ctx,
        makeReqSnap({ requestId: 'req-2', status: 'rejected', requestedUsd: 50, decisionNote: 'Try again tomorrow.' }),
      );
      assert.equal(rejected.message, 'Declined: Try again tomorrow.');

      // Pending -> rejected without note
      h1.ext.recordPendingTopUpRequestId(ctx, 'req-3');
      const rejectedDefault = h1.ext.maybeNotifyTopUpDecision(
        ctx,
        makeReqSnap({ requestId: 'req-3', status: 'rejected', requestedUsd: 50, decisionNote: null }),
      );
      assert.equal(rejectedDefault.message, 'Declined: Check the portal for details.');
      // Re-seed pending ID to simulate stale pending list after reload; dedup key in globalState still blocks re-toast
      store.set(h1.ext.TOPUP_PENDING_IDS_STATE_KEY, ['req-1']);
    } finally {
      await h1.cleanup();
    }

    // Fresh module reload sharing the same globalState must not re-toast req-1
    const h2 = loadExtensionWithMockVscode();
    try {
      const ctx2 = { ...h2.mockContext, globalState };
      assert.equal(
        h2.ext.maybeNotifyTopUpDecision(
          ctx2,
          makeReqSnap({ requestId: 'req-1', status: 'approved', requestedUsd: 25, approvedUsd: 25, durationDays: 1, targetPeriod: 'daily' }),
        ),
        null,
      );
    } finally {
      await h2.cleanup();
    }
  });

  it('B1, B2, M7, B8, B7: handles org_monthly, project team routing, midnight/month-end defaults, and joined top-up feedback', async () => {
    const kp = dpopCrypto.generateDeviceKeypair();
    const receivedPayloads = [];
    let brokerResponse = { status: 201, body: { requestId: 'req-team-1', status: 'pending' } };
    const brokerStub = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const parsed = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.url === '/api/v1/broker/token') {
          const tok = makeStubBrokerAccessToken(Math.floor(Date.now() / 1000) + 900, 'r3');
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ accessToken: tok }));
          return;
        }
        receivedPayloads.push(parsed);
        res.writeHead(brokerResponse.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(brokerResponse.body));
      });
    });
    await new Promise((resolve) => brokerStub.listen(0, '127.0.0.1', resolve));
    const brokerPort = brokerStub.address().port;

    const quickPicks = [];
    const inputTitles = [];
    const infoToasts = [];
    const openedUrls = [];
    const secretMap = new Map();
    let pickScopeMode = 'default';
    let infoReply = undefined;

    const mockVscode = {
      StatusBarAlignment: { Right: 2 },
      ThemeColor: class ThemeColor {
        constructor(id) {
          this.id = id;
        }
      },
      workspace: {
        getConfiguration: () => ({
          get: (k, d) => (k === 'defaultPortalUrl' ? 'https://portal.example.test' : d),
        }),
      },
      window: {
        createStatusBarItem: () => ({ show() {}, dispose() {} }),
        registerUriHandler: () => ({ dispose() {} }),
        registerWebviewViewProvider: () => ({ dispose() {} }),
        showInformationMessage: async (msg, ...items) => {
          infoToasts.push({ msg, items });
          return infoReply;
        },
        showWarningMessage: async () => undefined,
        showErrorMessage: async (msg) => {
          throw new Error(`Unexpected error toast: ${msg}`);
        },
        showQuickPick: async (items, opts) => {
          quickPicks.push({ items, opts });
          if (items.some((i) => i.scopeType) && pickScopeMode === 'user') {
            return items.find((i) => i.scopeType === 'user');
          }
          return items[0];
        },
        showInputBox: async (opts) => {
          inputTitles.push(opts.title);
          return opts.title.includes('Amount') ? '25' : 'Unblocking release testing';
        },
      },
      commands: { registerCommand: () => ({ dispose() {} }), executeCommand: async () => {} },
      env: {
        openExternal: async (uri) => {
          openedUrls.push(uri.toString());
          return true;
        },
      },
      Uri: { parse: (s) => ({ toString: () => s }) },
    };

    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'vscode') return mockVscode;
      return origLoad.call(this, request, parent, isMain);
    };
    const extPath = require.resolve('../src/extension.js');
    delete require.cache[extPath];
    const ext = require('../src/extension.js');
    try {
      const mockContext = {
        subscriptions: [],
        globalState: { get: () => undefined, update: async () => {} },
        secrets: {
          get: async (k) => secretMap.get(k),
          store: async (k, v) => secretMap.set(k, v),
          delete: async (k) => secretMap.delete(k),
        },
      };
      secretMap.set(
        ext.CREDENTIALS_SECRET_KEY,
        JSON.stringify({
          deviceId: 'dev-r3',
          privateJwk: kp.privateJwk,
          publicJwk: kp.publicJwk,
          refreshToken: 'rt_r3',
          brokerUrl: `http://127.0.0.1:${brokerPort}/api/v1/broker`,
          gatewayUrl: `http://127.0.0.1:${brokerPort}`,
        }),
      );

      // B1: org_monthly -> no form, "Your admins have been told.", "Open portal" only
      infoReply = 'Open portal';
      const orgRes = await ext.handleRequestTopUp(mockContext, {
        forceNativePrompt: true,
        scope: 'org_monthly',
      });
      assert.deepEqual(orgRes, { ok: false, blockedByOrg: true });
      assert.equal(quickPicks.length, 0);
      assert.equal(receivedPayloads.length, 0);
      assert.ok(infoToasts[0].msg.includes('Your admins have been told.'));
      assert.deepEqual(infoToasts[0].items, ['Open portal']);
      assert.equal(openedUrls.length, 1);

      const orgAlert = ext.handleUpstreamAlert(
        mockContext,
        { statusCode: 429, triggeredScope: 'org_monthly' },
        500_000,
      );
      assert.ok(orgAlert.message.includes('Your admins have been told.'));
      assert.deepEqual(orgAlert.buttons, ['Open portal']);

      // B2 & B8 & B7: team_monthly project team stop pre-selects team, prompts with team name,
      // defaults duration to end of budget month, sends scopeId + teamId, and displays joined count
      infoReply = undefined;
      quickPicks.length = 0;
      inputTitles.length = 0;
      infoToasts.length = 0;
      brokerResponse = {
        status: 200,
        body: {
          requestId: 'req-open-9',
          status: 'pending',
          joined: true,
          requesterCount: 4,
          message: 'Added your name to the open request.',
        },
      };
      const fixedNow = Date.parse('2027-01-20T10:00:00.000Z');
      const teamSnap = {
        cloud: {
          ...makeSampleCloudUsage(),
          limitingScope: 'team_monthly',
          limitingTeamId: 'team-rewrite',
          limitingTeamName: 'Payments Rewrite',
          sharedPoolNotice: { scope: 'team', scopeName: 'Payments Rewrite', state: 'blocked' },
        },
        localSession: {},
      };
      teamSnap.cloud.limits.teamMonthly.resetAtIso = '2027-02-01T00:00:00.000Z';
      const teamRes = await ext.handleRequestTopUp(mockContext, {
        forceNativePrompt: true,
        snapshot: teamSnap,
        nowMs: fixedNow,
      });
      assert.equal(teamRes.ok, true);
      assert.equal(quickPicks[1].items[0].scopeType, 'team');
      assert.ok(quickPicks[1].items[0].label.includes('Payments Rewrite'));
      assert.ok(inputTitles[0].includes('Ask for more budget for Payments Rewrite'));
      assert.ok(quickPicks[2].items[0].label.includes('End of budget month'));
      assert.equal(quickPicks[2].items[0].durationDays, 12);
      assert.equal(receivedPayloads[0].scopeType, 'team');
      assert.equal(receivedPayloads[0].scopeId, 'team-rewrite');
      assert.equal(receivedPayloads[0].teamId, 'team-rewrite');
      assert.equal(receivedPayloads[0].durationDays, 12);
      assert.equal(infoToasts[0].msg, 'Added your name to the open request (4 people asked).');

      // M7 & B8: personal daily defaults to 1 day (Today, until midnight) with after-18:00 note
      quickPicks.length = 0;
      pickScopeMode = 'user';
      brokerResponse = { status: 201, body: { requestId: 'req-day-1', status: 'pending' } };
      await ext.handleRequestTopUp(mockContext, {
        forceNativePrompt: true,
        scope: 'user_daily',
        nowMs: fixedNow,
      });
      const firstDailyDuration = quickPicks[2].items[0];
      assert.equal(firstDailyDuration.durationDays, 1);
      assert.ok(firstDailyDuration.label.includes('1 day (Today, until midnight)'));
      assert.ok(firstDailyDuration.description.includes('If approved after 18:00, covers tomorrow too'));
    } finally {
      await ext.deactivate();
      Module._load = origLoad;
      delete require.cache[extPath];
      await new Promise((resolve) => brokerStub.close(resolve));
    }

    // parseBudgetHeaders & streamTap capture X-AGY-Team-Id / X-AGY-Team-Name and sanitizeCloudUsageResponse keeps limiting fields
    const parsedHdr = usageTracker.parseBudgetHeaders({
      'x-agy-budget-action': 'BLOCK',
      'x-agy-triggered-scope': 'team_monthly',
      'x-agy-team-id': 'team-rewrite',
      'x-agy-team-name': 'Payments Rewrite',
    });
    assert.equal(parsedHdr.teamId, 'team-rewrite');
    assert.equal(parsedHdr.teamName, 'Payments Rewrite');
    const sanitized = usageTracker.sanitizeCloudUsageResponse({
      ...makeSampleCloudUsage(),
      limitingScope: 'team_monthly',
      limitingTeamId: 'team-rewrite',
      limitingTeamName: 'Payments Rewrite',
    });
    assert.equal(sanitized.limitingScope, 'team_monthly');
    assert.equal(sanitized.limitingTeamId, 'team-rewrite');
    assert.equal(sanitized.limitingTeamName, 'Payments Rewrite');

    // _handleLocalTopUp forwards scopeId + teamId and preserves joined/requesterCount
    const proxyKeys = dpopCrypto.generateDeviceKeypair();
    const proxySecret = 'r3-local-topup-secret-123456';
    const proxySaw = [];
    const upstreamBroker = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/api/v1/broker/me/topups') {
          proxySaw.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ requestId: 'req-j-2', status: 'pending', joined: true, requesterCount: 3 }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise((resolve) => upstreamBroker.listen(0, '127.0.0.1', resolve));
    const upBase = `http://127.0.0.1:${upstreamBroker.address().port}`;
    const lp = loopbackProxy.createLoopbackProxy({
      port: 0,
      localSecret: proxySecret,
      deviceId: 'dev-lp-r3',
      privateJwk: proxyKeys.privateJwk,
      publicJwk: proxyKeys.publicJwk,
      brokerUrl: `${upBase}/api/v1/broker`,
      gatewayUrl: upBase,
      refreshToken: 'rt_1',
      accessToken: 'agy_bt_x.y.z',
      accessTokenExpiresAt: Date.now() + 600_000,
    });
    const { port: lpPort } = await lp.start();
    try {
      const r = await fetch(`http://127.0.0.1:${lpPort}/_agy_connect/topup`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-agy-local-secret': proxySecret },
        body: JSON.stringify({
          scopeType: 'team',
          scopeId: 'team-rewrite',
          teamId: 'team-rewrite',
          requestedUsd: 100,
          durationDays: 10,
          justification: 'Need more project budget',
        }),
      });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.joined, true);
      assert.equal(body.requesterCount, 3);
      assert.equal(proxySaw[0].scopeId, 'team-rewrite');
      assert.equal(proxySaw[0].teamId, 'team-rewrite');
    } finally {
      await lp.stop();
      await new Promise((resolve) => upstreamBroker.close(resolve));
    }
  });

  it('B11: uses tool-agnostic wording, deduplicates 429 vs 100% threshold toast within 30s, renders top status card & 100% ring & red Stopped pill, and shows limiting scope in status bar', async () => {
    const h = loadExtensionWithMockVscode();
    try {
      const creds = { deviceId: 'dev-b11', userEmail: 'dev@example.com' };
      const nowMs = Date.parse('2027-01-15T10:00:00.000Z');

      // ThresholdAlertEvaluator must never mention "Antigravity"
      const evaluator = new usageTracker.ThresholdAlertEvaluator({ nowFn: () => nowMs });
      const dailyOverCloud = makeSampleCloudUsage();
      dailyOverCloud.limits.daily.spendUsd = 25.1;
      dailyOverCloud.limits.daily.limitUsd = 25;
      dailyOverCloud.limits.daily.utilizationPct = 100.4;
      dailyOverCloud.limits.daily.remainingPct = 0;
      dailyOverCloud.limits.daily.status = 'blocked';
      const snapOver = { ok: true, source: 'cloud+local', cloud: dailyOverCloud, localSession: {} };

      const rawAlert = evaluator.evaluate(snapOver);
      assert.ok(rawAlert && rawAlert.message.startsWith('Your daily budget reached'));
      assert.equal(rawAlert.message.includes('Antigravity'), false);

      // 429 budget refusal suppresses duplicate 100% threshold toast for same scope within 30s
      const evaluator2 = new usageTracker.ThresholdAlertEvaluator({ nowFn: () => nowMs });
      const fired429 = h.ext.handleUpstreamAlert(
        h.mockContext,
        { statusCode: 429, triggeredScope: 'user_daily' },
        nowMs,
      );
      assert.equal(fired429.message, 'Your daily budget is used up.');
      assert.equal(
        h.ext.maybeNotifyThresholdAlert(h.mockContext, snapOver, evaluator2, nowMs + 10_000),
        null,
      );
      // Different scope (user_monthly) is still notified
      const evaluator3 = new usageTracker.ThresholdAlertEvaluator({ nowFn: () => nowMs });
      const monthlyOverCloud = makeSampleCloudUsage();
      monthlyOverCloud.limits.daily.spendUsd = 20.3;
      monthlyOverCloud.limits.daily.limitUsd = 25;
      monthlyOverCloud.limits.daily.utilizationPct = 81.2;
      monthlyOverCloud.limits.monthly.spendUsd = 200;
      monthlyOverCloud.limits.monthly.limitUsd = 200;
      monthlyOverCloud.limits.monthly.utilizationPct = 100;
      monthlyOverCloud.limits.monthly.status = 'blocked';
      const monthAlert = h.ext.maybeNotifyThresholdAlert(
        h.mockContext,
        { cloud: monthlyOverCloud, localSession: {} },
        evaluator3,
        nowMs + 10_000,
      );
      assert.ok(monthAlert && monthAlert.scope === 'user_monthly');
      assert.equal(monthAlert.message.includes('Antigravity'), false);

      // Webview: stopped daily -> red Stopped pill, top status card above .switcher-row, 100% ring, zero inline style=
      const stoppedHtml = usageWebview.renderUsageWebviewHtml(snapOver, {
        nonce: 'R3StoppedNonce12',
        state: { connected: true, nowMs },
      });
      assert.equal(/\sstyle\s*=/i.test(stoppedHtml), false);
      assert.equal(/\son[a-z]+\s*=/i.test(stoppedHtml), false);
      assert.ok(stoppedHtml.includes('class="health-pill pill-err"'));
      assert.ok(stoppedHtml.includes('<span>Stopped</span>'));
      assert.ok(stoppedHtml.includes('Stopped for today'));
      assert.ok(stoppedHtml.includes('$25.10'));
      assert.ok(stoppedHtml.includes('Ask for more'));
      assert.ok(stoppedHtml.includes('Open portal'));
      assert.ok(stoppedHtml.includes('class="budget-stop-bar-fill"'));
      assert.ok(stoppedHtml.includes('<span class="gauge-pct mono text-danger">100%</span>'));
      assert.equal(stoppedHtml.includes('>0%</span>'), false);
      assert.ok(
        stoppedHtml.indexOf('data-testid="budget-status-card"') <
          stoppedHtml.indexOf('<div class="switcher-row">'),
      );

      // Webview: pending request -> cobalt card titled "Waiting for approval" + 3 steps
      const pendingCloud = makeSampleCloudUsage();
      pendingCloud.limits.daily = { ...dailyOverCloud.limits.daily };
      pendingCloud.latestTopUpRequest = {
        requestId: 'req-pend-1',
        scopeType: 'user',
        scopeId: 'usr-01',
        scopeName: null,
        status: 'pending',
        requestedUsd: 25,
        approvedUsd: null,
        durationDays: 1,
        targetPeriod: 'daily',
        createdAt: '2027-01-15T09:55:00.000Z',
        decidedAt: null,
        expiresAt: null,
        approverName: null,
        approverEmail: null,
        decisionNote: null,
        requesterCount: 1,
      };
      const pendingHtml = usageWebview.renderUsageWebviewHtml(
        { cloud: pendingCloud, localSession: {} },
        { nonce: 'R3PendingNonce12', state: { connected: true, nowMs } },
      );
      assert.equal(/\sstyle\s*=/i.test(pendingHtml), false);
      assert.ok(pendingHtml.includes('banner-info'));
      assert.ok(pendingHtml.includes('Waiting for approval'));
      assert.match(pendingHtml, /You asked for \$25 more at \d{2}:\d{2}\. You will see the answer here\./);
      assert.ok(pendingHtml.includes('Asked'));
      assert.ok(pendingHtml.includes('Approved'));
      assert.ok(pendingHtml.includes('Back to work'));

      // Webview: org_monthly -> "Company budget used up", "Your admins have been told.", no "Ask for more" or "Request budget"
      const orgCloud = makeSampleCloudUsage();
      orgCloud.sharedPoolNotice = { scope: 'org', state: 'blocked' };
      orgCloud.limitingScope = 'org_monthly';
      const orgHtml = usageWebview.renderUsageWebviewHtml(
        { cloud: orgCloud, localSession: {} },
        { nonce: 'R3OrgNonce123456', state: { connected: true, nowMs } },
      );
      assert.ok(orgHtml.includes('Company budget used up'));
      assert.ok(orgHtml.includes('Your admins have been told.'));
      assert.ok(orgHtml.includes('Open portal'));
      assert.equal(orgHtml.includes('Ask for more'), false);
      assert.equal(orgHtml.includes('Request budget'), false);

      // Status bar displays limiting scope when a scope other than daily is blocking
      const monthBar = h.ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        snapshot: { cloud: monthlyOverCloud, localSession: {} },
        nowMs,
      });
      assert.equal(monthBar.text, '$(error) AI Stopped (month)');
      assert.equal(monthBar.text.includes('81%'), false);

      const orgBar = h.ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        snapshot: { cloud: orgCloud, localSession: {} },
        nowMs,
      });
      assert.equal(orgBar.text, '$(error) AI Stopped (company)');

      const teamCloud = makeSampleCloudUsage();
      teamCloud.sharedPoolNotice = { scope: 'team', scopeName: 'Payments Rewrite', state: 'blocked' };
      teamCloud.limitingScope = 'team_monthly';
      teamCloud.limitingTeamId = 'team-rewrite';
      teamCloud.limitingTeamName = 'Payments Rewrite';
      const teamBar = h.ext.formatStatusBarPresentation({
        state: 'connected',
        creds,
        snapshot: { cloud: teamCloud, localSession: {} },
        nowMs,
      });
      assert.equal(teamBar.text, '$(error) AI Stopped (Payments Rewrite)');
    } finally {
      await h.cleanup();
    }
  });
});

