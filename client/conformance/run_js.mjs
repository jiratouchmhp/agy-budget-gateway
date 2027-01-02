#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Isolate HOME before importing extension modules so real $HOME is never touched.
const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-conformance-home-'));
process.env.HOME = isolatedHome;
process.env.USERPROFILE = isolatedHome;
process.on('exit', () => fs.rmSync(isolatedHome, { recursive: true, force: true }));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures.json'), 'utf8'));
const srcDir = path.resolve(__dirname, '..', 'agy-connect-vscode', 'src');

const { deriveClaudeCodeKey } = require(path.join(srcDir, 'claudeCode.js'));
const { deriveCodexKey } = require(path.join(srcDir, 'codexCli.js'));
const { applyGatewayConfig, buildOtlpEnvVars, deriveOtlpKey } = require(
  path.join(srcDir, 'configBackup.js'),
);
const { deriveCopilotCliKey } = require(path.join(srcDir, 'copilotCli.js'));
const { generateDeviceKeypair } = require(path.join(srcDir, 'dpopCrypto.js'));
const { describeProblem } = require(path.join(srcDir, 'gatewayProblems.js'));
const {
  computeHealthProof,
  createLoopbackProxy,
  isUncOrDevicePath,
} = require(path.join(srcDir, 'loopbackProxy.js'));

function makeStubToken(expSec) {
  const hdr = Buffer.from(JSON.stringify({ alg: 'EdDSA', typ: 'at+jwt' })).toString('base64url');
  const pay = Buffer.from(JSON.stringify({ sub: 'conformance', exp: expSec })).toString('base64url');
  return `agy_bt_${hdr}.${pay}.sig`;
}

function rawRequest({ port, method = 'GET', reqPath, headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (method === 'POST') req.write('{}');
    req.end();
  });
}

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    failed += 1;
    console.error(`FAIL: ${name}\n  ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function main() {
  const { localSecret, keys, healthChallenge } = fixtures.derivedKeyDerivation;

  // 1. Derived key derivation & health challenge golden vectors
  await check('derivedKeyDerivation: copilot-cli', () => {
    assert.equal(deriveCopilotCliKey(localSecret), keys['copilot-cli']);
  });
  await check('derivedKeyDerivation: claude-code', () => {
    assert.equal(deriveClaudeCodeKey(localSecret), keys['claude-code']);
  });
  await check('derivedKeyDerivation: codex', () => {
    assert.equal(deriveCodexKey(localSecret), keys.codex);
  });
  await check('derivedKeyDerivation: otlp', () => {
    assert.equal(deriveOtlpKey(localSecret), keys.otlp);
    assert.notEqual(deriveOtlpKey(localSecret), localSecret);
    const envVars = buildOtlpEnvVars({ port: 8787, localSecret, exportStandardOtelEnv: true });
    assert.equal(envVars.ANTIGRAVITY_OTEL_EXPORTER_OTLP_HEADERS, `X-AGY-Local-Secret=${keys.otlp}`);
    assert.equal(envVars.OTEL_EXPORTER_OTLP_HEADERS, `X-AGY-Local-Secret=${keys.otlp}`);
  });
  await check('derivedKeyDerivation: healthChallenge', () => {
    assert.equal(computeHealthProof(localSecret, healthChallenge.nonce), healthChallenge.expectedProof);
  });

  // 2. UNC / device path rejection
  for (const unc of fixtures.uncRejectedPaths) {
    await check(`uncRejectedPath: ${unc}`, () => {
      assert.equal(isUncOrDevicePath(unc), true);
    });
  }

  // 3. Refusal precedence
  for (const tc of fixtures.refusalPrecedence) {
    await check(`refusalPrecedence: ${tc.name}`, () => {
      const res = describeProblem(tc.input);
      assert.equal(res.isFinal, tc.expectedIsFinal);
      if (tc.expectedListChanged !== undefined) {
        assert.equal(Boolean(res.listChanged), tc.expectedListChanged);
      }
      assert.ok(
        res.text.toLowerCase().includes(tc.expectedTextContains.toLowerCase()),
        `Expected "${res.text}" to include "${tc.expectedTextContains}"`,
      );
    });
  }

  // 4. Broker routeWebFetch default
  await check('routeWebFetchDefaults: broker', () => {
    const cfgHome = fs.mkdtempSync(path.join(isolatedHome, 'cfg-'));
    applyGatewayConfig({ homeDir: cfgHome, port: 8787, localSecret });
    const written = JSON.parse(
      fs.readFileSync(path.join(cfgHome, '.gemini', 'config', 'config.json'), 'utf8'),
    );
    assert.equal(written.gateway.routeWebFetch, fixtures.routeWebFetchDefaults.broker);
  });

  // 5. Live LoopbackProxy checks
  let lastUpstream = null;
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      lastUpstream = { method: req.method, url: req.url, headers: { ...req.headers } };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upstreamPort = upstream.address().port;

  let sendAttrFlag = true;
  const kp = generateDeviceKeypair();
  const proxy = createLoopbackProxy({
    port: 0,
    localSecret,
    deviceId: 'dev-conformance-1',
    privateJwk: kp.privateJwk,
    publicJwk: kp.publicJwk,
    brokerUrl: `http://127.0.0.1:${upstreamPort}/agy-broker`,
    gatewayUrl: `http://127.0.0.1:${upstreamPort}`,
    refreshToken: 'rt_conformance',
    accessToken: makeStubToken(Math.floor(Date.now() / 1000) + 3600),
    userEmail: 'user@example.com',
    homeDir: isolatedHome,
    shouldSendWorkspaceAttribution: () => sendAttrFlag,
  });
  const started = await proxy.start();

  const authHeadersFor = (kind, cwdSuffix = '') => {
    const suffix = cwdSuffix ? `.${cwdSuffix}` : '';
    if (kind === 'master') return { 'X-AGY-Local-Secret': localSecret };
    if (kind === 'wrong') return { 'X-AGY-Local-Secret': 'wrong-secret' };
    if (kind === 'otlp') return { 'X-AGY-Local-Secret': keys.otlp };
    if (kind === 'copilot-cli') return { Authorization: `Bearer ${keys['copilot-cli']}${suffix}` };
    if (kind === 'claude-code') return { 'x-api-key': `${keys['claude-code']}${suffix}` };
    if (kind === 'codex') return { Authorization: `Bearer ${keys.codex}${suffix}` };
    return {};
  };

  try {
    // Health challenge-response header check
    await check('health challenge returns X-AGY-Health-Proof without leaking metadata', async () => {
      const resp = await rawRequest({
        port: started.port,
        reqPath: '/healthz',
        headers: { 'X-AGY-Health-Nonce': healthChallenge.nonce },
      });
      assert.equal(resp.statusCode, 200);
      assert.equal(resp.headers['x-agy-health-proof'], healthChallenge.expectedProof);
      const parsed = JSON.parse(resp.body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.deviceId, undefined);
    });

    // Path filtering
    for (const tc of fixtures.pathFiltering) {
      await check(`pathFiltering: ${tc.method || 'GET'} ${tc.path}`, async () => {
        lastUpstream = null;
        const resp = await rawRequest({
          port: started.port,
          method: tc.method || 'GET',
          reqPath: tc.path,
          headers: authHeadersFor('master'),
        });
        assert.equal(resp.statusCode, tc.expectedStatus, `body=${resp.body}`);
        if (tc.expectedUpstreamPath) {
          assert.equal(lastUpstream && lastUpstream.url, tc.expectedUpstreamPath);
        }
      });
    }

    // Status codes
    for (const tc of fixtures.statusCodes) {
      await check(`statusCodes: ${tc.name}`, async () => {
        const hdrs = { ...authHeadersFor(tc.auth) };
        for (const [k, v] of Object.entries(tc.headers || {})) {
          hdrs[k] = String(v).replaceAll('__PORT__', String(started.port));
        }
        const resp = await rawRequest({
          port: started.port,
          method: tc.method || 'GET',
          reqPath: tc.path,
          headers: hdrs,
        });
        assert.equal(resp.statusCode, tc.expectedStatus, `body=${resp.body}`);
        if (Array.isArray(tc.forbidBodyKeys)) {
          const parsed = JSON.parse(resp.body);
          for (const key of tc.forbidBodyKeys) {
            assert.equal(Object.prototype.hasOwnProperty.call(parsed, key), false);
          }
        }
      });
    }

    // Derived key route matrix
    for (const tc of fixtures.derivedKeyRoutes) {
      await check(`derivedKeyRoutes: ${tc.surface} ${tc.method} ${tc.path}`, async () => {
        const resp = await rawRequest({
          port: started.port,
          method: tc.method,
          reqPath: tc.path,
          headers: authHeadersFor(tc.surface),
        });
        assert.equal(resp.statusCode, tc.expectedStatus, `body=${resp.body}`);
      });
    }

    // Stripped inbound headers & spoofed x-agy-* headers on derived keys
    await check('strippedInboundHeaders + derived x-agy-* stripping', async () => {
      lastUpstream = null;
      const hdrs = { ...authHeadersFor('copilot-cli') };
      for (const h of fixtures.strippedInboundHeaders) hdrs[h] = 'spoofed';
      for (const h of fixtures.derivedStrippedXAgyHeaders) hdrs[h] = 'spoofed-agy';
      const resp = await rawRequest({
        port: started.port,
        method: 'GET',
        reqPath: '/v1/models',
        headers: hdrs,
      });
      assert.equal(resp.statusCode, 200);
      assert.ok(lastUpstream);
      for (const h of [...fixtures.strippedInboundHeaders, ...fixtures.derivedStrippedXAgyHeaders]) {
        assert.equal(lastUpstream.headers[h], undefined, `header ${h} must be stripped`);
      }
      assert.equal(lastUpstream.headers['x-agy-client-surface'], 'copilot-cli');
    });

    // sendWorkspaceAttribution toggle for derived keys
    const projDir = fs.mkdtempSync(path.join(isolatedHome, 'repo-'));
    fs.writeFileSync(
      path.join(projDir, '.agy-project'),
      `project=${fixtures.workspaceAttribution.projectTag}\nteam=${fixtures.workspaceAttribution.teamId}\n`,
    );
    const cwdB64 = Buffer.from(projDir, 'utf8').toString('base64url');
    for (const tc of fixtures.workspaceAttribution.cases) {
      await check(`workspaceAttribution: send=${tc.sendWorkspaceAttribution}`, async () => {
        sendAttrFlag = tc.sendWorkspaceAttribution;
        lastUpstream = null;
        const resp = await rawRequest({
          port: started.port,
          method: 'GET',
          reqPath: '/v1/models',
          headers: authHeadersFor('copilot-cli', cwdB64),
        });
        assert.equal(resp.statusCode, 200);
        assert.equal(lastUpstream.headers['x-agy-project'] || null, tc.expectProject);
        assert.equal(lastUpstream.headers['x-agy-team-id'] || null, tc.expectTeamId);
      });
    }
  } finally {
    await proxy.stop();
    await new Promise((r) => upstream.close(r));
  }

  console.log(`[conformance:js] passed=${passed} failed=${failed} total=${passed + failed}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
