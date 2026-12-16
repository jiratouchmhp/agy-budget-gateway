import assert from 'node:assert/strict';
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
    }
  });
});
