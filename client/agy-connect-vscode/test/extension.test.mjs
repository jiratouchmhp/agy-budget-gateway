import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

const dpopCrypto = require('../src/dpopCrypto.js');
const uriValidator = require('../src/uriValidator.js');
const configBackup = require('../src/configBackup.js');
const loopbackProxy = require('../src/loopbackProxy.js');
const uninstallHook = require('../src/uninstallHook.js');
import { buildVsix } from '../scripts/build_vsix.mjs';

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
  it('accepts valid antigravity:// and vscode:// enrollment URIs', () => {
    const uri =
      'antigravity://gov-agy.agy-connect/enroll?code=boot_AbCdEf1234567890&broker=https%3A%2F%2Fai.dga.go.th%2Fapi%2Fv1%2Fbroker&gateway=https%3A%2F%2Fgw.dga.go.th&controlPlane=https%3A%2F%2Fportal.dga.go.th';
    const parsed = uriValidator.parseEnrollUri(uri);
    assert.equal(parsed.code, 'boot_AbCdEf1234567890');
    assert.equal(parsed.brokerUrl, 'https://ai.dga.go.th/api/v1/broker');
    assert.equal(parsed.gatewayUrl, 'https://gw.dga.go.th');
    assert.equal(parsed.controlPlaneUrl, 'https://portal.dga.go.th');
    assert.equal(parsed.brokerHost, 'ai.dga.go.th');
    assert.equal(parsed.hostPinned, false);
    assert.equal(parsed.trustedHostMatch, false);

    const vscodeParsed = uriValidator.parseEnrollUri(
      'vscode://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://portal.example.org/api/v1/broker',
    );
    assert.equal(vscodeParsed.brokerHost, 'portal.example.org');
    assert.equal(vscodeParsed.gatewayUrl, null);
  });

  it('rejects insecure http:// URLs, embedded credentials, bad codes, and control characters', () => {
    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=http://ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'INSECURE_URL',
    );

    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://user:pass@ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'EMBEDDED_CREDENTIALS_FORBIDDEN',
    );

    assert.throws(
      () =>
        uriValidator.parseEnrollUri(
          'antigravity://gov-agy.agy-connect/enroll?code=short&broker=https://ai.dga.go.th/api/v1/broker',
        ),
      (err) => err.code === 'INVALID_ENROLLMENT_CODE',
    );

    assert.throws(() =>
      uriValidator.parseEnrollUri(
        'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://ai.dga.go.th/api/v1/broker\r\nX-Inject:1',
      ),
    );

    // Localhost http:// allowed ONLY when allowInsecureLocalhost=true
    const localParsed = uriValidator.parseEnrollUri(
      'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=http://127.0.0.1:4000/api/v1/broker',
      { allowInsecureLocalhost: true },
    );
    assert.equal(localParsed.brokerUrl, 'http://127.0.0.1:4000/api/v1/broker');
    assert.equal(localParsed.brokerHost, '127.0.0.1');
  });

  it('enforces trustedBrokerHosts exact match and *.go.th wildcard pinning', () => {
    const goodSub = uriValidator.parseEnrollUri(
      'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://AI.DGA.GO.TH/api/v1/broker',
      { trustedBrokerHosts: ['*.go.th'] },
    );
    assert.equal(goodSub.hostPinned, true);
    assert.equal(goodSub.trustedHostMatch, true);
    assert.equal(goodSub.brokerHost, 'ai.dga.go.th');

    const goodExact = uriValidator.parseEnrollUri(
      'antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://portal.agency.gov/api/v1/broker',
      { trustedBrokerHosts: ['portal.agency.gov'] },
    );
    assert.equal(goodExact.trustedHostMatch, true);

    // Reject apex, suffix spoofing, and unrelated domains with UNTRUSTED_BROKER_HOST
    for (const badHost of ['go.th', 'evil-go.th', 'ai.go.th.evil.com', 'evil.example.com']) {
      assert.throws(
        () =>
          uriValidator.parseEnrollUri(
            `antigravity://gov-agy.agy-connect/enroll?code=boot_12345678&broker=https://${badHost}/api/v1/broker`,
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

        // Broker token refresh endpoint
        if (req.method === 'POST' && reqUrl.pathname === '/api/v1/broker/token') {
          refreshCallCount += 1;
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
      // 1. /healthz returns non-secret metadata
      const health = await rawHttpRequest({ port: proxyPort, method: 'GET', path: '/healthz' });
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

      // 7. Single-flight refresh lock under 5 concurrent requests after expiry
      fakeNowMs += 850 * 1000; // Within the 120s pre-expiry lead window (900 - 850 = 50s remaining)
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

      assert.equal(result.publisher, 'gov-agy');
      assert.equal(result.id, 'agy-connect');
      assert.equal(result.version, '1.0.0');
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
        'extension/src/configBackup.js',
        'extension/src/dpopCrypto.js',
        'extension/src/extension.js',
        'extension/src/loopbackProxy.js',
        'extension/src/uninstallHook.js',
        'extension/src/uriValidator.js',
      ]) {
        assert.ok(
          inspected.names.includes(expectedEntry),
          `VSIX missing required entry: ${expectedEntry}`,
        );
      }

      assert.ok(inspected.manifest.includes('Publisher="gov-agy"'));
      assert.ok(inspected.manifest.includes('Id="agy-connect"'));
      assert.ok(inspected.manifest.includes('Version="1.0.0"'));
      assert.ok(inspected.ct.includes('Extension=".vsixmanifest"'));
      assert.equal(inspected.pkg.name, 'agy-connect');
      assert.equal(inspected.pkg.publisher, 'gov-agy');
      assert.equal(
        inspected.pkg.scripts && inspected.pkg.scripts['vscode:uninstall'],
        'node ./src/uninstallHook.js',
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
      assert.equal(statusBar.text, '$(shield) AI Grant: Disconnected');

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
      'antigravity://gov-agy.agy-connect/enroll?code=boot_DeepLink123456&broker=https%3A%2F%2Fai.dga.go.th%2Fapi%2Fv1%2Fbroker&gateway=https%3A%2F%2Fgw.dga.go.th&controlPlane=https%3A%2F%2Fportal.dga.go.th';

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
          "Connect Antigravity to unverified host 'ai.dga.go.th'? Only continue if this is your organization's official domain.",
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
        ['gemini-4-hydrogen', 'claude-sonnet-4-5'],
      );
      assert.equal(verifiedHarness.statusBar.text, '$(shield) AI Grant: Connected');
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
        'vscode://gov-agy.agy-connect/enroll?code=boot_VscodeLink1234&broker=https%3A%2F%2Fportal.agency.gov%2Fapi%2Fv1%2Fbroker';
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

    // Simulate an external standalone daemon already healthy on localPort
    const existingDaemon = http.createServer((req, res) => {
      if (req.url === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            mode: 'standalone_daemon',
            deviceId: stubDeviceId,
          }),
        );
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

        const ourSecret = await hConflict.mockContext.secrets.get(hConflict.ext.LOCAL_SECRET_KEY);
        assert.ok(ourSecret && ourSecret.length >= 16);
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
        assert.equal(hReuse.statusBar.text, '$(shield) AI Grant: Connected');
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

        // 2. Both /healthz and /_agy_connect/health expose lastErrorCode & lastErrorMessage
        for (const hp of ['/healthz', '/_agy_connect/health']) {
          const h = await rawHttpRequest({ port: proxyPort, method: 'GET', path: hp });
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

        const hAfter = await rawHttpRequest({ port: proxyPort, method: 'GET', path: '/healthz' });
        assert.equal(hAfter.json.lastErrorCode, null);
        assert.equal(hAfter.json.lastErrorMessage, null);
      } finally {
        await proxy.stop();
        await new Promise((resolve) => stubServer.close(resolve));
      }
    }
  });

  it('immediately updates VS Code status bar to "$(warning) AI Grant: Re-enroll Required" on onAuthFailure', async () => {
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
      assert.equal(harness.statusBar.text, '$(shield) AI Grant: Connected');

      const localSecret = await harness.mockContext.secrets.get(harness.ext.LOCAL_SECRET_KEY);
      const res = await rawHttpRequest({
        port: started.port,
        method: 'GET',
        path: '/v1/models',
        headers: { 'X-AGY-Local-Secret': localSecret },
      });
      assert.equal(res.statusCode, 401);
      assert.equal(res.json.code, 'DEVICE_REVOKED');
      assert.equal(harness.statusBar.text, '$(warning) AI Grant: Re-enroll Required');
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
      assert.deepEqual(updatedCfg.models.list, syncedModelsPayload);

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
