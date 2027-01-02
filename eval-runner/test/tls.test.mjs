import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createProtocolClient } from '../lib/protocol.mjs';
import { createModelProxy } from '../lib/proxy.mjs';
import { readTlsConfig, shouldBypassProxy } from '../lib/tls.mjs';
import { RATES, reply } from './helpers.mjs';

const hasOpenssl = spawnSync('openssl', ['version']).status === 0;

function makePki(dir) {
  const run = (args) => {
    const res = spawnSync('openssl', args, { cwd: dir, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`openssl failed: ${res.stderr}`);
  };
  const ext = path.join(dir, 'server.ext');
  fs.writeFileSync(ext, 'subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n');
  const clientExt = path.join(dir, 'client.ext');
  fs.writeFileSync(clientExt, 'extendedKeyUsage=clientAuth\n');

  run(['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '1', '-subj', '/CN=Test Eval CA']);
  run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', '/CN=localhost']);
  run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'server.crt', '-days', '1', '-extfile', ext]);
  run(['req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', 'client.key', '-out', 'client.csr', '-subj', '/CN=eval-runner-client']);
  run(['x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'client.crt', '-days', '1', '-extfile', clientExt]);
  return {
    ca: path.join(dir, 'ca.crt'),
    serverCert: path.join(dir, 'server.crt'),
    serverKey: path.join(dir, 'server.key'),
    clientCert: path.join(dir, 'client.crt'),
    clientKey: path.join(dir, 'client.key'),
  };
}

test('OPS-21: readTlsConfig validates paired mTLS paths, PEM files, and NO_PROXY rules', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-cfg-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const empty = readTlsConfig({});
  assert.equal(empty.enabled, false);
  empty.destroy();

  assert.throws(() => readTlsConfig({ EVAL_CA_CERT_PATH: path.join(dir, 'missing.pem') }), /Could not read EVAL_CA_CERT_PATH/);
  const badCa = path.join(dir, 'bad.pem');
  fs.writeFileSync(badCa, 'not a cert');
  assert.throws(() => readTlsConfig({ EVAL_CA_CERT_PATH: badCa }), /does not contain a PEM certificate/);
  assert.throws(() => readTlsConfig({ EVAL_CLIENT_CERT_PATH: badCa }), /Both EVAL_CLIENT_CERT_PATH and EVAL_CLIENT_KEY_PATH/);
  assert.throws(() => readTlsConfig({ EVAL_HTTPS_PROXY: 'ftp://proxy.internal:21' }), /must use http:\/\/ or https:\/\//);

  const env = { EVAL_NO_PROXY: '.internal.example, localhost:8443' };
  const cfg = readTlsConfig(env);
  assert.equal(shouldBypassProxy(new URL('https://gw.internal.example/v1'), cfg.noProxy), true);
  assert.equal(shouldBypassProxy(new URL('https://gw.external.example/v1'), cfg.noProxy), false);
  assert.equal(shouldBypassProxy(new URL('https://localhost:8443/v1'), cfg.noProxy), true);
  assert.equal(shouldBypassProxy(new URL('https://localhost:9443/v1'), cfg.noProxy), false);
  cfg.destroy();
});

test('OPS-21: custom CA, client mTLS, and HTTP CONNECT proxy work for protocol client and model proxy', { skip: !hasOpenssl && 'openssl unavailable' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tls-mtls-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pki = makePki(dir);

  const server = https.createServer(
    {
      cert: fs.readFileSync(pki.serverCert),
      key: fs.readFileSync(pki.serverKey),
      ca: fs.readFileSync(pki.ca),
      requestCert: true,
      rejectUnauthorized: true,
    },
    (req, res) => {
      assert.equal(req.socket.authorized, true);
      if (req.url === '/agy-broker/evals/claim') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ done: true }));
        return;
      }
      reply(res, [{ candidates: [] }]);
    },
  );
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const upstreamUrl = `https://127.0.0.1:${server.address().port}`;

  // Simple HTTP CONNECT forward proxy to verify private egress proxy routing.
  let connectCount = 0;
  const openSockets = new Set();
  const connectProxy = http.createServer((_req, res) => res.writeHead(405).end());
  connectProxy.on('connect', (req, clientSocket, head) => {
    connectCount += 1;
    openSockets.add(clientSocket);
    const [host, port] = req.url.split(':');
    const remote = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) remote.write(head);
      remote.pipe(clientSocket).pipe(remote);
    });
    openSockets.add(remote);
    const drop = () => {
      openSockets.delete(clientSocket);
      openSockets.delete(remote);
    };
    remote.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => remote.destroy());
    remote.on('close', () => {
      clientSocket.destroy();
      drop();
    });
    clientSocket.on('close', () => {
      remote.destroy();
      drop();
    });
  });
  await new Promise((resolve) => connectProxy.listen(0, '127.0.0.1', resolve));
  const proxyUrl = `http://127.0.0.1:${connectProxy.address().port}`;

  const tlsConfig = readTlsConfig({
    EVAL_CA_CERT_PATH: pki.ca,
    EVAL_CLIENT_CERT_PATH: pki.clientCert,
    EVAL_CLIENT_KEY_PATH: pki.clientKey,
    EVAL_TLS_SERVERNAME: 'localhost',
    EVAL_HTTPS_PROXY: proxyUrl,
  });

  const sockPath = path.join(dir, 'model.sock');
  const modelProxy = createModelProxy({
    upstreamUrl,
    apiKey: 'sk-test',
    modelId: 'gemini-4-neon',
    agyModelId: 'gemini-4-neon',
    rates: RATES,
    maxCostUsd: 1,
    tlsConfig,
  });

  try {
    const client = createProtocolClient({
      gatewayUrl: upstreamUrl,
      runId: 'r1',
      token: 't1',
      workerId: 'w1',
      tlsConfig,
      retryDelaysMs: [],
    });
    assert.deepEqual(await client.claim(), { done: true });

    await modelProxy.listen(sockPath);
    const status = await new Promise((resolve, reject) => {
      const req = http.request(
        { socketPath: sockPath, path: '/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse', method: 'POST', agent: false },
        (res) => {
          res.resume().on('end', () => resolve(res.statusCode));
        },
      );
      req.on('error', reject);
      req.end('{}');
    });
    assert.equal(status, 200);
    assert.equal(connectCount, 2);

    // Without custom CA, the same HTTPS upstream is rejected.
    const noCaClient = createProtocolClient({
      gatewayUrl: upstreamUrl,
      runId: 'r1',
      token: 't1',
      workerId: 'w1',
      retryDelaysMs: [],
    });
    await assert.rejects(noCaClient.claim());
  } finally {
    await modelProxy.close().catch(() => {});
    tlsConfig.destroy();
    for (const sock of openSockets) sock.destroy();
    connectProxy.closeAllConnections();
    server.closeAllConnections();
    await new Promise((resolve) => connectProxy.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});
