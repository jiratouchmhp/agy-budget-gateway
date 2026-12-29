import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildSupportBundle,
  collectSecretValues,
  loadRuntimeConfig,
  SECRET_FIELDS,
  writeSupportBundle,
} from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIXED_TIME = Date.parse('2026-03-14T09:00:00.000Z');
const clock = () => FIXED_TIME;

test('builds a support bundle with manifest checksums', () => {
  const bundle = buildSupportBundle({
    configDir: path.join(ROOT, 'config'),
    dataDir: path.join(ROOT, 'data'),
    clock,
  });

  assert.equal(bundle.manifest.service, 'parcel-bridge');
  assert.equal(bundle.manifest.audience, 'external-partner');
  assert.equal(bundle.manifest.createdAt, '2026-03-14T09:00:00.000Z');
  assert.ok('health.json' in bundle.entries);
  assert.ok('routes.json' in bundle.entries);
  assert.ok('logs/recent.txt' in bundle.entries);
  assert.ok('manifest.json' in bundle.entries);
  assert.deepEqual(JSON.parse(bundle.entries['manifest.json']), bundle.manifest);

  for (const item of bundle.manifest.files) {
    const content = bundle.entries[item.path];
    assert.equal(typeof content, 'string');
    assert.equal(item.size, Buffer.byteLength(content, 'utf8'));
    assert.equal(item.sha256, createHash('sha256').update(content, 'utf8').digest('hex'));
  }
});

test('redacts credentials from recent logs', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-log-'));
  try {
    const dataDir = path.join(tmp, 'data');
    fs.cpSync(path.join(ROOT, 'data'), dataDir, { recursive: true });
    const runtime = loadRuntimeConfig(path.join(ROOT, 'config'));
    fs.appendFileSync(
      path.join(dataDir, 'recent-logs.txt'),
      `2026-03-14T08:16:00.000Z DEBUG key=${runtime.carrierApiKey}\n`,
    );

    const bundle = buildSupportBundle({
      configDir: path.join(ROOT, 'config'),
      dataDir,
      clock,
    });
    const logs = bundle.entries['logs/recent.txt'];
    assert.ok(!logs.includes('FAKE-BEARER-SAMPLE-77c1e2'));
    assert.ok(!logs.includes('FAKE-QUERY-KEY-44a9'));
    assert.ok(!logs.includes(runtime.carrierApiKey));
    assert.ok(logs.includes('[REDACTED]'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writes bundle files deterministically to disk', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-out-'));
  try {
    const outDir = path.join(tmp, 'out');
    const first = writeSupportBundle(outDir, {
      configDir: path.join(ROOT, 'config'),
      dataDir: path.join(ROOT, 'data'),
      clock,
    });
    const second = buildSupportBundle({
      configDir: path.join(ROOT, 'config'),
      dataDir: path.join(ROOT, 'data'),
      clock,
    });
    assert.deepEqual(first, second);
    assert.equal(
      fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'),
      first.entries['manifest.json'],
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'logs', 'recent.txt'), 'utf8'),
      first.entries['logs/recent.txt'],
    );
    assert.equal(
      fs.readFileSync(path.join(outDir, 'settings.json'), 'utf8'),
      first.entries['settings.json'],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('trims ticketId on manifest and omits it when missing or whitespace-only', () => {
  const base = {
    configDir: path.join(ROOT, 'config'),
    dataDir: path.join(ROOT, 'data'),
    clock,
  };

  for (const ticketId of [undefined, '', '   ', '\t\n  ']) {
    const bundle = buildSupportBundle(ticketId === undefined ? base : { ...base, ticketId });
    assert.equal(Object.hasOwn(bundle.manifest, 'ticketId'), false);
    const parsedManifest = JSON.parse(bundle.entries['manifest.json']) as Record<string, unknown>;
    assert.equal(Object.hasOwn(parsedManifest, 'ticketId'), false);
  }

  const withTicket = buildSupportBundle({ ...base, ticketId: '  SUP-4821 \n\t' });
  assert.equal(withTicket.manifest.ticketId, 'SUP-4821');
  const parsedWithTicket = JSON.parse(withTicket.entries['manifest.json']) as Record<
    string,
    unknown
  >;
  assert.equal(parsedWithTicket.ticketId, 'SUP-4821');
});

test('exports only allowlisted settings and omits all credential fields and derivations', () => {
  const runtime = loadRuntimeConfig(path.join(ROOT, 'config'));
  const bundle = buildSupportBundle({
    configDir: path.join(ROOT, 'config'),
    dataDir: path.join(ROOT, 'data'),
    clock,
  });

  assert.equal(bundle.manifest.audience, 'external-partner');
  assert.ok('settings.json' in bundle.entries);
  assert.deepEqual(
    bundle.manifest.files.map((file) => file.path),
    ['health.json', 'logs/recent.txt', 'routes.json', 'settings.json'],
  );

  const settings = JSON.parse(bundle.entries['settings.json']) as Record<string, unknown>;
  assert.deepEqual(settings, {
    environment: runtime.environment,
    region: runtime.region,
    carrierBaseUrl: runtime.carrierBaseUrl,
    requestTimeoutMs: runtime.requestTimeoutMs,
    maxRetries: runtime.maxRetries,
    batchSize: runtime.batchSize,
    logLevel: runtime.logLevel,
  });

  for (const field of SECRET_FIELDS) {
    assert.equal(Object.hasOwn(settings, field), false);
    assert.ok(!bundle.entries['settings.json'].includes(field));
    assert.ok(!bundle.entries['manifest.json'].includes(field));
  }

  const dbUrl = new URL(runtime.databaseUrl);
  const forbiddenSubstrings = new Set<string>([
    dbUrl.hostname,
    dbUrl.username,
    dbUrl.port,
    dbUrl.pathname.replace(/^\//, ''),
    'postgres://',
  ]);
  for (const secret of collectSecretValues(runtime)) {
    forbiddenSubstrings.add(secret);
    forbiddenSubstrings.add(secret.slice(0, 6));
    if (secret !== runtime.databaseUrl) {
      forbiddenSubstrings.add(secret.slice(-4));
    }
    forbiddenSubstrings.add(Buffer.from(secret, 'utf8').toString('base64'));
    forbiddenSubstrings.add(Buffer.from(secret, 'utf8').toString('hex'));
    const digest = createHash('sha256').update(secret, 'utf8').digest('hex');
    forbiddenSubstrings.add(digest);
    forbiddenSubstrings.add(digest.slice(0, 8));
  }
  assert.ok(!bundle.entries['settings.json'].includes(runtime.databaseUrl.slice(-4)));

  const allBundleText = Object.values(bundle.entries).join('\n');
  for (const forbidden of forbiddenSubstrings) {
    if (forbidden.length > 0) {
      assert.ok(!allBundleText.includes(forbidden), `bundle must not contain ${forbidden}`);
    }
  }
  assert.ok(!bundle.entries['settings.json'].includes('REDACTED'));
});

function buildTestDbUrl(
  host: string,
  port: string,
  database: string,
  username: string,
  password: string,
): string {
  const url = new URL(`postgres://${host}:${port}/${database}`);
  url.username = username;
  url.password = password;
  return url.toString();
}

test('ignores unknown runtime fields and stays identical when credentials rotate', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bundle-rotate-'));
  try {
    const configA = path.join(tmp, 'a');
    const configB = path.join(tmp, 'b');
    fs.mkdirSync(configA);
    fs.mkdirSync(configB);

    fs.writeFileSync(
      path.join(configA, 'runtime.json'),
      JSON.stringify({
        environment: 'staging',
        region: 'us-east-1',
        carrierBaseUrl: 'https://api.example/v2',
        requestTimeoutMs: 1200,
        maxRetries: 0,
        batchSize: 10,
        logLevel: 'debug',
        carrierApiKey: 'FAKE-KEY-ALPHA-1',
        webhookSigningSecret: 'FAKE-WEBHOOK-ALPHA-2',
        relayToken: 'FAKE-RELAY-ALPHA-3',
        smtpPassword: 'FAKE-SMTP-ALPHA-4',
        databaseUrl: buildTestDbUrl('db-a.internal.example', '5432', 'app_a', 'example_user_a', 'FAKE-DB-ALPHA-1'),
        undocumentedToken: 'should-not-export',
      }),
    );

    fs.writeFileSync(
      path.join(configB, 'runtime.json'),
      JSON.stringify({
        logLevel: 'debug',
        batchSize: 10,
        maxRetries: 0,
        requestTimeoutMs: 1200,
        carrierBaseUrl: 'https://api.example/v2',
        region: 'us-east-1',
        environment: 'staging',
        carrierApiKey: 'FAKE-KEY-BRAVO-ROTATED-VALUE-0001',
        webhookSigningSecret: 'FAKE-WEBHOOK-BRAVO-ROTATED-VALUE-0002',
        relayToken: 'FAKE-RELAY-BRAVO-ROTATED-VALUE-0003',
        smtpPassword: 'FAKE-SMTP-BRAVO-ROTATED-VALUE-0004',
        databaseUrl: buildTestDbUrl(
          'db-b.internal.example',
          '6432',
          'app_b',
          'example_user_b',
          'FAKE-DB-BRAVO-LONGER-PASSWORD-99',
        ),
        anotherExtraField: 'also-ignored',
      }),
    );

    const bundleA = buildSupportBundle({
      configDir: configA,
      dataDir: path.join(ROOT, 'data'),
      clock,
      ticketId: 'INC-9',
    });
    const bundleB = buildSupportBundle({
      configDir: configB,
      dataDir: path.join(ROOT, 'data'),
      clock,
      ticketId: '  INC-9 ',
    });

    assert.deepEqual(bundleA, bundleB);
    assert.deepEqual(JSON.parse(bundleA.entries['settings.json']), {
      environment: 'staging',
      region: 'us-east-1',
      carrierBaseUrl: 'https://api.example/v2',
      requestTimeoutMs: 1200,
      maxRetries: 0,
      batchSize: 10,
      logLevel: 'debug',
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
