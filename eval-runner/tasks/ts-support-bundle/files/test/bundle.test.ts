import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildSupportBundle, loadRuntimeConfig, writeSupportBundle } from '../src/index.ts';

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
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
