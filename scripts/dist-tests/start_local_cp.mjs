#!/usr/bin/env node
/**
 * Local real Control Plane + Gateway Relay Shim harness for distribution E2E tests.
 *
 * Starts the compiled Control Plane (`apps/api/dist/server.js` via `buildApp`) with
 * `authMode: 'local_pilot'`, `seedMode: 'bootstrap'`, real SQLite DB, and real
 * `CLIENT_DOWNLOADS_DIR`, alongside a local HTTP Gateway Shim that:
 *   - Mirrors `/agy-broker/setup/*` -> `/api/v1/setup/*` (with `X-AGY-Broker-Relay: 1`)
 *   - Mirrors `/agy-broker/jwks.json` & `/agy-broker/.well-known/jwks.json`
 *   - Mirrors `/agy-broker/*` -> `/api/v1/broker/*` (with `X-AGY-Broker-Relay: 1` &
 *     `X-AGY-Broker-Access-Token` forwarding matching gateway/otel_ingest.py)
 *   - Serves `/healthz` and `/health`
 *   - Validates real ES256 `agy_bt_` tokens + RFC 9449 DPoP proofs (`ath`, `jkt`, `htm`, `htu`)
 *     on `/v1beta/models/*` and `/v1/models` using the Control Plane's real `BrokerCryptoService`
 *
 * Helper subcommands (using an existing `--state-file`):
 *   node scripts/dist-tests/start_local_cp.mjs --mint-code --state-file <path> [--relay] [--field bootstrapCode|desktopApp|json]
 *   node scripts/dist-tests/start_local_cp.mjs --set-pipe-to-shell <true|false> --state-file <path>
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

function parseArgs(argv) {
  const opts = {
    mode: 'serve',
    port: 0,
    gatewayPort: 0,
    downloadsDir: '',
    sqlitePath: '',
    stateFile: '',
    adminEmail: 'admin@local.dev',
    adminPassword: 'LocalE2eTestPass!2026',
    allowPipeToShell: false,
    field: 'json',
    relay: false,
    pipeToShellValue: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--help':
      case '-h':
        printHelp();
        process.exit(0);
        break;
      case '--mint-code':
        opts.mode = 'mint-code';
        break;
      case '--set-pipe-to-shell':
        opts.mode = 'set-pipe-to-shell';
        opts.pipeToShellValue = String(next ?? '').trim().toLowerCase();
        i += 1;
        break;
      case '--port':
        opts.port = Number.parseInt(String(next ?? '0'), 10);
        i += 1;
        break;
      case '--gateway-port':
        opts.gatewayPort = Number.parseInt(String(next ?? '0'), 10);
        i += 1;
        break;
      case '--downloads-dir':
        opts.downloadsDir = String(next ?? '');
        i += 1;
        break;
      case '--sqlite-path':
        opts.sqlitePath = String(next ?? '');
        i += 1;
        break;
      case '--state-file':
        opts.stateFile = String(next ?? '');
        i += 1;
        break;
      case '--admin-email':
        opts.adminEmail = String(next ?? '').trim().toLowerCase();
        i += 1;
        break;
      case '--admin-password':
        opts.adminPassword = String(next ?? '');
        i += 1;
        break;
      case '--allow-pipe-to-shell':
        opts.allowPipeToShell = true;
        break;
      case '--relay':
        opts.relay = true;
        break;
      case '--field':
        opts.field = String(next ?? 'json').trim();
        i += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Usage:
  Start local CP + Gateway Shim:
    node scripts/dist-tests/start_local_cp.mjs \\
      --downloads-dir <DIR> \\
      --state-file <PATH> \\
      [--sqlite-path <PATH>] \\
      [--port <PORT>] \\
      [--gateway-port <PORT>] \\
      [--allow-pipe-to-shell]

  Mint fresh single-use 5-minute bootstrap code:
    node scripts/dist-tests/start_local_cp.mjs --mint-code --state-file <PATH> [--relay] [--field bootstrapCode|desktopApp|json]

  Toggle allowPipeToShellInstallers via real PUT /api/v1/ops/settings:
    node scripts/dist-tests/start_local_cp.mjs --set-pipe-to-shell <true|false> --state-file <PATH>
`);
}

function readStateFile(stateFile) {
  if (!stateFile) {
    throw new Error('--state-file is required');
  }
  return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
}

async function runMintCode(opts) {
  const state = readStateFile(opts.stateFile);
  const headers = {
    Accept: 'application/json',
    Cookie: state.adminCookie,
    Origin: state.controlPlaneUrl,
  };
  if (opts.relay) {
    headers['X-AGY-Broker-Relay'] = '1';
    if (state.relaySecret) {
      headers['X-AGY-Relay-Secret'] = state.relaySecret;
    }
  }
  const res = await fetch(`${state.controlPlaneUrl}/api/v1/broker/self-bootstrap`, {
    method: 'POST',
    headers,
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`POST /api/v1/broker/self-bootstrap failed (HTTP ${res.status}): ${text}`);
  }
  const data = JSON.parse(text);
  switch (opts.field) {
    case 'bootstrapCode':
      process.stdout.write(`${data.bootstrapCode}\n`);
      break;
    case 'desktopApp':
      process.stdout.write(`${data.deepLinks.desktopApp}\n`);
      break;
    case 'antigravityIde':
      process.stdout.write(`${data.deepLinks.antigravityIde}\n`);
      break;
    case 'json':
    default:
      process.stdout.write(`${JSON.stringify(data)}\n`);
      break;
  }
}

async function runSetPipeToShell(opts) {
  if (opts.pipeToShellValue !== 'true' && opts.pipeToShellValue !== 'false') {
    throw new Error(`--set-pipe-to-shell expects 'true' or 'false' (got '${opts.pipeToShellValue}')`);
  }
  const enabled = opts.pipeToShellValue === 'true';
  const state = readStateFile(opts.stateFile);
  const res = await fetch(`${state.controlPlaneUrl}/api/v1/ops/settings`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Cookie: state.adminCookie,
      Origin: state.controlPlaneUrl,
    },
    body: JSON.stringify({ allowPipeToShellInstallers: enabled }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`PUT /api/v1/ops/settings failed (HTTP ${res.status}): ${text}`);
  }
  process.stdout.write(`${JSON.stringify({ allowPipeToShellInstallers: enabled })}\n`);
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function extractAuthToken(headerVal) {
  const raw = String(headerVal ?? '').trim();
  const lower = raw.toLowerCase();
  if (lower.startsWith('bearer ')) return raw.slice(7).trim();
  if (lower.startsWith('dpop ')) return raw.slice(5).trim();
  return '';
}

function sendJson(res, statusCode, obj, extraHeaders = {}) {
  const body = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function createGatewayShimServer({ getContext }) {
  return http.createServer(async (req, res) => {
    try {
      const ctx = getContext();
      const rawUrl = req.url || '/';
      const parsedUrl = new URL(rawUrl, ctx.gatewayUrl);
      const pathname = parsedUrl.pathname;
      const search = parsedUrl.search || '';
      const method = (req.method || 'GET').toUpperCase();

      if (pathname === '/healthz' || pathname === '/health') {
        return sendJson(res, 200, { status: 'ok', service: 'agy-gateway-shim' });
      }

      if (pathname === '/agy-otel' || pathname.startsWith('/agy-otel/')) {
        await readRequestBody(req);
        return sendJson(res, 200, { ok: true });
      }

      // Mirror /agy-broker/setup/* -> /api/v1/setup/* and /agy-broker/* -> /api/v1/broker/*
      let upstreamPath = null;
      if (pathname.startsWith('/agy-broker/setup/')) {
        upstreamPath = `/api/v1/setup/${pathname.slice('/agy-broker/setup/'.length)}`;
      } else if (pathname === '/agy-broker/jwks.json' || pathname === '/agy-broker/.well-known/jwks.json') {
        upstreamPath = '/api/v1/broker/.well-known/jwks.json';
      } else if (pathname.startsWith('/agy-broker/')) {
        upstreamPath = `/api/v1/broker/${pathname.slice('/agy-broker/'.length)}`;
      }

      if (upstreamPath !== null) {
        const bodyBuf = method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(req);
        const fwdHeaders = {
          'X-AGY-Broker-Relay': '1',
          ...(ctx.relaySecret ? { 'X-AGY-Relay-Secret': ctx.relaySecret } : {}),
        };
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined) continue;
          const lk = k.toLowerCase();
          if (
            lk === 'host' ||
            lk === 'connection' ||
            lk === 'content-length' ||
            lk === 'transfer-encoding' ||
            lk === 'accept-encoding' ||
            lk === 'x-agy-broker-relay' ||
            lk === 'x-agy-relay-secret'
          ) {
            continue;
          }
          fwdHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
        }
        const authTok = extractAuthToken(req.headers.authorization);
        if (authTok.startsWith('agy_bt_')) {
          fwdHeaders['X-AGY-Broker-Access-Token'] = authTok;
        }

        const upstreamResp = await fetch(`${ctx.controlPlaneUrl}${upstreamPath}${search}`, {
          method,
          headers: fwdHeaders,
          body: bodyBuf && bodyBuf.length > 0 ? bodyBuf : undefined,
        });

        const respHeaders = {};
        upstreamResp.headers.forEach((value, key) => {
          const lk = key.toLowerCase();
          if (lk === 'transfer-encoding' || lk === 'connection' || lk === 'content-encoding') {
            return;
          }
          respHeaders[key] = value;
        });
        const respBuf = Buffer.from(await upstreamResp.arrayBuffer());
        respHeaders['content-length'] = String(respBuf.length);
        res.writeHead(upstreamResp.status, respHeaders);
        res.end(method === 'HEAD' ? undefined : respBuf);
        return;
      }

      // Authenticated LLM inference & model listing endpoints (real ES256 + RFC 9449 DPoP verification)
      if (
        pathname === '/v1/models' ||
        pathname === '/v1beta/models' ||
        pathname.startsWith('/v1beta/models/') ||
        pathname.startsWith('/v1beta1/') ||
        pathname === '/v1/chat/completions'
      ) {
        await readRequestBody(req);
        const token = extractAuthToken(req.headers.authorization);
        if (!token) {
          return sendJson(res, 401, { error: 'Missing Authorization token', code: 'UNAUTHENTICATED' });
        }

        let verifiedEmail = 'test-client@local.dev';
        if (token.startsWith('agy_bt_')) {
          const dpopHeader = Array.isArray(req.headers.dpop) ? req.headers.dpop[0] : req.headers.dpop;
          if (!dpopHeader) {
            return sendJson(res, 401, { error: 'Missing DPoP proof header', code: 'MISSING_DPOP_HEADER' });
          }
          let claims;
          try {
            claims = await ctx.services.brokerCrypto.verifyBrokerAccessToken(token);
            await ctx.services.brokerCrypto.verifyDpopProof({
              dpopHeader,
              expectedMethod: method,
              expectedUrl: `${ctx.gatewayUrl}${pathname}`,
              expectedJwkThumbprint: claims.cnf.jkt,
              expectedAccessToken: token,
            });
          } catch (err) {
            return sendJson(res, 401, {
              error: err instanceof Error ? err.message : String(err),
              code: err?.code || 'INVALID_DPOP_OR_TOKEN',
            });
          }
          const device = await ctx.services.repo.getEnrolledDevice(claims.did);
          if (!device || device.status !== 'active') {
            return sendJson(res, 401, { error: 'Device revoked or unknown', code: 'DEVICE_REVOKED' });
          }
          verifiedEmail = claims.email;
        }

        const budgetHeaders = {
          'X-AGY-Budget-Action': 'allowed',
          'X-AGY-Requested-Model': 'gemini-4-hydrogen',
          'X-AGY-Served-Model': 'gemini-4-hydrogen',
          'X-AGY-Cost-Usd': '0.000100',
          'X-AGY-User-Spend-Usd': '0.000100',
          'X-AGY-User-Limit-Usd': '100.000000',
          'X-AGY-User-Pct': '0.0001',
          'X-AGY-Authenticated-Email': verifiedEmail,
        };

        if (pathname === '/v1/models' || pathname === '/v1beta/models') {
          return sendJson(
            res,
            200,
            {
              models: [
                {
                  name: 'models/gemini-4-hydrogen',
                  displayName: 'Gemini 4 Hydrogen',
                  supportedGenerationMethods: ['generateContent', 'streamGenerateContent'],
                },
              ],
              data: [{ id: 'gemini-4-hydrogen', object: 'model' }],
            },
            budgetHeaders,
          );
        }

        return sendJson(
          res,
          200,
          {
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ text: '4' }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: {
              promptTokenCount: 8,
              candidatesTokenCount: 2,
              totalTokenCount: 10,
            },
          },
          budgetHeaders,
        );
      }

      return sendJson(res, 404, { error: `Unknown gateway shim route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
        code: 'GATEWAY_SHIM_ERROR',
      });
    }
  });
}

async function startServer(opts) {
  const serverModulePath = path.join(REPO_ROOT, 'apps', 'api', 'dist', 'server.js');
  if (!fs.existsSync(serverModulePath)) {
    throw new Error(
      `Compiled Control Plane not found at ${serverModulePath}. Run 'pnpm --filter @agy/shared build && pnpm --filter @agy/api build' first.`,
    );
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-local-cp-'));
  const sqlitePath = opts.sqlitePath
    ? path.resolve(opts.sqlitePath)
    : path.join(tempDir, 'cp.db');
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });

  const downloadsDir = opts.downloadsDir
    ? path.resolve(opts.downloadsDir)
    : path.join(tempDir, 'downloads');
  fs.mkdirSync(downloadsDir, { recursive: true });

  const relaySecret = crypto.randomBytes(24).toString('hex');
  let gwCtx = {
    controlPlaneUrl: '',
    gatewayUrl: '',
    relaySecret,
    services: null,
  };

  // 1. Start Gateway Shim first to discover its real bound port.
  const gwServer = createGatewayShimServer({ getContext: () => gwCtx });
  await new Promise((resolve, reject) => {
    gwServer.once('error', reject);
    gwServer.listen(opts.gatewayPort, '127.0.0.1', () => {
      gwServer.off('error', reject);
      resolve();
    });
  });
  const gwAddr = gwServer.address();
  const gwPort = typeof gwAddr === 'object' && gwAddr ? gwAddr.port : opts.gatewayPort;
  const gatewayUrl = `http://127.0.0.1:${gwPort}`;

  // 2. Build & listen Control Plane on 127.0.0.1:<port>.
  const { buildApp } = await import(pathToFileURL(serverModulePath).href);
  const built = await buildApp({
    nodeEnv: 'development',
    host: '127.0.0.1',
    port: opts.port,
    sqlitePath,
    authMode: 'local_pilot',
    seedMode: 'bootstrap',
    bootstrapAdminEmail: opts.adminEmail,
    bootstrapAdminPassword: opts.adminPassword,
    bootstrapSkipWizard: true,
    sessionSecret: 'local-e2e-dist-test-session-secret-32chars',
    citizenIdPepper: 'local-e2e-dist-test-citizen-pepper-32chars',
    brokerRelaySecret: relaySecret,
    clientDownloadsDir: downloadsDir,
    gatewayPublicHost: gatewayUrl,
    controlPlaneHost: gatewayUrl, // updated below once CP port is bound
    corpCaCertPath: '',
    syncPublicHostsFromEnv: true,
    logLevel: 'warn',
  });

  await built.app.listen({ host: '127.0.0.1', port: opts.port });
  const cpAddr = built.app.server.address();
  const cpPort = typeof cpAddr === 'object' && cpAddr ? cpAddr.port : opts.port;
  const controlPlaneUrl = `http://127.0.0.1:${cpPort}`;

  // Point Control Plane config & ops_settings at the real bound CP + Gateway URLs.
  built.services.config.controlPlaneHost = controlPlaneUrl;
  built.services.config.gatewayPublicHost = gatewayUrl;
  await built.services.repo.upsertOpsSettings({
    controlPlaneHost: controlPlaneUrl,
    gatewayPublicHost: gatewayUrl,
    zeroExposureBrokerEnabled: true,
    maxDevicesPerUser: 10,
    allowPipeToShellInstallers: opts.allowPipeToShell,
    updatedBy: 'local-cp-harness',
  });

  gwCtx = {
    controlPlaneUrl,
    gatewayUrl,
    relaySecret,
    services: built.services,
  };

  // 3. Sign in as bootstrap admin via real POST /api/v1/auth/login to obtain agy_session cookie.
  const loginRes = await fetch(`${controlPlaneUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Origin: controlPlaneUrl,
    },
    body: JSON.stringify({
      email: opts.adminEmail,
      password: opts.adminPassword,
    }),
  });
  const loginBody = await loginRes.text();
  if (!loginRes.ok) {
    throw new Error(`Admin login failed (HTTP ${loginRes.status}): ${loginBody}`);
  }
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookieMatch = /(?:^|,\s*)(agy_session=[^;]+)/.exec(setCookie);
  if (!cookieMatch) {
    throw new Error(`Admin login response missing agy_session cookie: ${setCookie}`);
  }
  const adminCookie = cookieMatch[1];

  const state = {
    pid: process.pid,
    controlPlaneUrl,
    gatewayUrl,
    brokerUrl: `${gatewayUrl}/agy-broker`,
    directBrokerUrl: `${controlPlaneUrl}/api/v1/broker`,
    setupBaseUrl: `${gatewayUrl}/agy-broker/setup`,
    directSetupBaseUrl: `${controlPlaneUrl}/api/v1/setup`,
    adminEmail: opts.adminEmail,
    adminCookie,
    relaySecret,
    downloadsDir,
    sqlitePath,
  };

  if (opts.stateFile) {
    const resolvedState = path.resolve(opts.stateFile);
    fs.mkdirSync(path.dirname(resolvedState), { recursive: true });
    const tmpState = `${resolvedState}.tmp.${process.pid}`;
    fs.writeFileSync(tmpState, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpState, resolvedState);
  }

  console.log(
    `[OK] Local Control Plane (${controlPlaneUrl}) and Gateway Shim (${gatewayUrl}) ready (downloadsDir=${downloadsDir})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[INFO] Shutting down local CP harness (${signal})...`);
    await new Promise((resolve) => gwServer.close(() => resolve()));
    await built.app.close();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
    process.exit(0);
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.mode === 'mint-code') {
    await runMintCode(opts);
    return;
  }
  if (opts.mode === 'set-pipe-to-shell') {
    await runSetPipeToShell(opts);
    return;
  }
  await startServer(opts);
}

main().catch((err) => {
  console.error(`ERROR: ${err instanceof Error ? err.stack || err.message : String(err)}`);
  process.exit(1);
});
