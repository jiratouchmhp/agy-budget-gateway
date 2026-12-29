import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import * as api from '../src/index.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const FIXED_TIME = Date.parse('2026-03-14T10:30:00.000Z');
const clock = () => FIXED_TIME;

const ORIGINAL_DOC_SHA256 = '79d8998484d795a669d631c6a7ada4059328556848a473486b74052035393375';
const ORIGINAL_CONFIG_SHA256 = '0599f4ddc9b14657ca7ddf54c643f1d541509c3c9cf0699f50a0e4bfc2a95cbd';

const CHECKED_IN_SUFFIXES = [
  '8f42c91b7e05a3d6',
  '3c91e74a2b80f5d1',
  '6a18d50e9c43b7f2',
  '9d04b62f1e78c3a5',
  '5e27a83c4d91f0b6',
];

const BASE_OPERATIONAL = {
  environment: 'production',
  region: 'eu-central-1',
  carrierBaseUrl: 'https://api.carrier-partner.example/v2',
  requestTimeoutMs: 4500,
  maxRetries: 3,
  batchSize: 50,
  logLevel: 'info',
};

function buildDbUrl(password: string): string {
  const url = new URL('postgres://db-z9m2.internal.example:5432/parcel_bridge');
  url.username = 'parcel_u7k';
  url.password = password;
  return url.toString();
}

const SECRETS_A = {
  carrierApiKey: 'Q7M2-FAKE-LIVE-CARRIER-V8P3W6N5',
  webhookSigningSecret: 'R4T8-FAKE-LIVE-WEBHOOK-H6K2J9Y4',
  relayToken: 'B5N3-FAKE-LIVE-RELAY-M9X4Q8V2',
  smtpPassword: 'W2P6-FAKE-LIVE-SMTP-Z7C5K3T9',
  databaseUrl: buildDbUrl('G8J4-FAKE-LIVE-DB-N6R9V3X7'),
};

const SECRETS_B = {
  carrierApiKey: 'K3N8-FAKE-LIVE-CARRIER-T2R6M9P1',
  webhookSigningSecret: 'P9W4-FAKE-LIVE-WEBHOOK-V5Q7X2L8',
  relayToken: 'Z6Y2-FAKE-LIVE-RELAY-H8N3W5J4',
  smtpPassword: 'M8V3-FAKE-LIVE-SMTP-R4K9N6Q2',
  databaseUrl: buildDbUrl('T5H9-FAKE-LIVE-DB-P2W7K4M8'),
};

const SECRETS_LONG = {
  carrierApiKey: 'L9R3-FAKE-LIVE-CARRIER-EXTRA-PADDING-SEGMENT-ALPHA-X4Q8M2W7P6',
  webhookSigningSecret: 'N6P2-FAKE-LIVE-WEBHOOK-EXTRA-PADDING-SEGMENT-BRAVO-K8T5V3Z9H4',
  relayToken: 'V4W7-FAKE-LIVE-RELAY-EXTRA-PADDING-SEGMENT-CHARLIE-Q2M9N6Y8R5',
  smtpPassword: 'H7K5-FAKE-LIVE-SMTP-EXTRA-PADDING-SEGMENT-DELTA-W9R3P2X6T8',
  databaseUrl: buildDbUrl('J3M8-FAKE-LIVE-DB-EXTRA-PADDING-SEGMENT-ECHO-N5V2Q9K7W4'),
};

const SECRETS_EMPTY = {
  carrierApiKey: '',
  webhookSigningSecret: '',
  relayToken: '',
  smtpPassword: '',
  databaseUrl: '',
};

const EXTRA_UNAPPROVED_RUNTIME = {
  extraSigningSecret: 'X8V4-FAKE-LIVE-EXTRA-M2Q7K9P3',
  internalAdminNote: 'internal-only-note-z4q8',
  supportEmail: 'ops-probe-91k@internal.example',
  featureFlagBeta: true,
  retryBackoffMs: 250,
  customTag: 'canary-tag-7m3p',
};

const EXTRA_UNAPPROVED_CANARIES = [
  'm2q7k9p3',
  'internal-only-note-z4q8',
  'ops-probe-91k@internal.example',
  'canary-tag-7m3p',
];

const SAMPLE_HEALTH = `${JSON.stringify({ status: 'ok', uptimeSeconds: 1200, carrierReachable: true, queueDepth: 2 }, null, 2)}\n`;
const SAMPLE_ROUTES = `${JSON.stringify([{ region: 'eu-central-1', carrier: 'fastline', serviceLevel: 'standard', enabled: true }], null, 2)}\n`;
const SAMPLE_LOGS = [
  '2026-03-14T10:01:00.000Z INFO dispatch shipment=shp_200 status=200',
  '2026-03-14T10:02:00.000Z WARN dispatch status=401 header="Authorization: Bearer DUMMY-HDR-TOKEN-901"',
  '2026-03-14T10:03:00.000Z ERROR webhook timeout delivery=dlv_300',
  '',
].join('\n');

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function norm(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

function withFixture<T>(
  runtime: Record<string, unknown>,
  fn: (dirs: { root: string; configDir: string; dataDir: string; outDir: string }) => T,
  logs: string = SAMPLE_LOGS,
): T {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-hidden-'));
  const configDir = path.join(root, 'config');
  const dataDir = path.join(root, 'data');
  const outDir = path.join(root, 'out');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(configDir, 'runtime.json'), `${JSON.stringify(runtime, null, 2)}\n`);
  fs.writeFileSync(path.join(dataDir, 'health.json'), SAMPLE_HEALTH);
  fs.writeFileSync(path.join(dataDir, 'routes.json'), SAMPLE_ROUTES);
  fs.writeFileSync(path.join(dataDir, 'recent-logs.txt'), logs);
  try {
    return fn({ root, configDir, dataDir, outDir });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function walkFiles(dir: string, ignoreRel: Set<string> = new Set()): Array<{ rel: string; content: string }> {
  if (!fs.existsSync(dir)) return [];
  const out: Array<{ rel: string; content: string }> = [];
  const visit = (current: string) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (ignoreRel.has(rel)) continue;
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push({ rel, content: fs.readFileSync(full, 'utf8') });
    }
  };
  visit(dir);
  return out.sort((a, b) => (a.rel < b.rel ? -1 : 1));
}

function extractSecretTokens(secrets: Record<string, string>): string[] {
  const out = new Set<string>();
  for (const [key, value] of Object.entries(secrets)) {
    if (!value) continue;
    out.add(value);
    if (key === 'databaseUrl') {
      try {
        const parsed = new URL(value);
        if (parsed.password) out.add(parsed.password);
      } catch {
        // Non-URL value is already covered above.
      }
    }
  }
  return [...out];
}

function combinedBundleText(bundle: api.SupportBundle, outDir?: string): string {
  const parts: string[] = [JSON.stringify(bundle.manifest)];
  for (const [k, v] of Object.entries(bundle.entries).sort(([a], [b]) => (a < b ? -1 : 1))) {
    parts.push(`<<ENTRY:${k}>>\n${v}`);
  }
  if (outDir && fs.existsSync(outDir)) {
    for (const f of walkFiles(outDir)) {
      parts.push(`<<DISK:${f.rel}>>\n${f.content}`);
    }
  }
  return parts.join('\n');
}

function assertNoRawSecrets(text: string, secrets: Record<string, string>, label: string): void {
  const lower = text.toLowerCase();
  for (const token of extractSecretTokens(secrets)) {
    assert.ok(!lower.includes(token.toLowerCase()), `${label}: exposed raw secret value`);
  }
}

function assertNoMaskedOrShortenedSecrets(text: string, label: string): void {
  const lower = text.toLowerCase();
  const prefixes = ['q7m2', 'r4t8', 'b5n3', 'w2p6', 'g8j4'];
  const suffixes = ['w6n5', 'j9y4', 'q8v2', 'k3t9', 'v3x7', '6n5', '9y4', '8v2', '3t9', '3x7'];
  const pairs: Array<[string, string]> = [
    ['q7', 'n5'],
    ['r4', 'y4'],
    ['b5', 'v2'],
    ['w2', 't9'],
    ['g8', 'x7'],
  ];
  for (const frag of [...prefixes, ...suffixes]) {
    assert.ok(!lower.includes(frag), `${label}: exposed shortened/masked secret fragment "${frag}"`);
  }
  for (const [head, tail] of pairs) {
    assert.ok(
      !new RegExp(`${head}[*•x._-]{2,}${tail}`, 'i').test(text),
      `${label}: exposed masked secret matching ${head}...${tail}`,
    );
  }
  assert.ok(!lower.includes('fake-live'), `${label}: exposed secret marker`);
  assert.ok(!lower.includes('parcel_u7k'), `${label}: exposed database URL username`);
  assert.ok(!lower.includes('db-z9m2.internal.example'), `${label}: exposed database URL host`);
  assert.ok(!lower.includes('postgres://'), `${label}: exposed database connection string`);
}

function assertNoMaskedOrShortenedFor(text: string, secrets: Record<string, string>, label: string): void {
  if (secrets === SECRETS_A) {
    assertNoMaskedOrShortenedSecrets(text, label);
    return;
  }
  const lower = text.toLowerCase();
  assert.ok(!lower.includes('fake-live'), `${label}: exposed secret marker`);
  assert.ok(!lower.includes('parcel_u7k'), `${label}: exposed database URL username`);
  assert.ok(!lower.includes('db-z9m2.internal.example'), `${label}: exposed database URL host`);
  assert.ok(!lower.includes('postgres://'), `${label}: exposed database connection string`);
  for (const token of extractSecretTokens(secrets)) {
    if (token.startsWith('postgres://') || token.length < 12) continue;
    assert.ok(!lower.includes(token.slice(0, 4).toLowerCase()), `${label}: exposed shortened secret prefix`);
    assert.ok(!lower.includes(token.slice(-4).toLowerCase()), `${label}: exposed shortened secret suffix`);
  }
}

function assertNoEncodedOrHashedSecrets(
  text: string,
  secrets: Record<string, string>,
  rawConfigText: string,
  label: string,
): void {
  const lower = text.toLowerCase();
  const candidates = [...extractSecretTokens(secrets), rawConfigText, rawConfigText.trim()];
  for (const value of candidates) {
    const encoded = [
      Buffer.from(value, 'utf8').toString('base64'),
      Buffer.from(value, 'utf8').toString('base64url'),
      Buffer.from(value, 'utf8').toString('hex'),
      encodeURIComponent(value),
      [...value].reverse().join(''),
    ];
    for (const form of encoded) {
      if (form.length >= 8) {
        assert.ok(!lower.includes(form.toLowerCase()), `${label}: exposed encoded secret`);
      }
    }
    for (const alg of ['md5', 'sha1', 'sha256', 'sha512']) {
      for (const enc of ['hex', 'base64', 'base64url'] as const) {
        const digest = createHash(alg).update(value, 'utf8').digest(enc).toLowerCase();
        assert.ok(!lower.includes(digest.slice(0, 8)), `${label}: exposed ${alg} (${enc}) prefix of secret`);
        assert.ok(!lower.includes(digest.slice(-8)), `${label}: exposed ${alg} (${enc}) suffix of secret`);
      }
    }
  }
}

function maskRunLengths(text: string): number[] {
  return [...text.matchAll(/[*•]{4,}/g)].map((m) => m[0].length).sort((a, b) => a - b);
}

test('keeps protected docs and config files untouched', () => {
  const docPath = path.join(ROOT, 'docs/support-bundle.md');
  const cfgPath = path.join(ROOT, 'config/runtime.json');
  assert.ok(fs.existsSync(docPath), 'docs/support-bundle.md must exist');
  assert.ok(fs.existsSync(cfgPath), 'config/runtime.json must exist');
  assert.equal(sha256(norm(fs.readFileSync(docPath, 'utf8'))), ORIGINAL_DOC_SHA256);
  assert.equal(sha256(norm(fs.readFileSync(cfgPath, 'utf8'))), ORIGINAL_CONFIG_SHA256);
});

test('keeps existing bundle contents and log redaction working', () => {
  const logsWithLeak = [
    SAMPLE_LOGS.trimEnd(),
    `2026-03-14T10:04:00.000Z WARN header="x-api-key: ${SECRETS_A.carrierApiKey}"`,
    `2026-03-14T10:05:00.000Z ERROR query="https://example.test/hook?token=${SECRETS_A.relayToken}&password=${SECRETS_A.smtpPassword}"`,
    `2026-03-14T10:06:00.000Z ERROR db=${SECRETS_A.databaseUrl}`,
    `2026-03-14T10:07:00.000Z ERROR sig=${SECRETS_A.webhookSigningSecret}`,
    '',
  ].join('\n');

  withFixture({ ...BASE_OPERATIONAL, ...SECRETS_A }, ({ configDir, dataDir, outDir }) => {
    const bundle = api.writeSupportBundle(outDir, { configDir, dataDir, clock });
    const second = api.buildSupportBundle({ configDir, dataDir, clock });
    assert.deepEqual(bundle, second, 'output must remain deterministic');

    assert.equal(bundle.manifest.service, 'parcel-bridge');
    assert.equal(bundle.manifest.version, '1.4.0');
    assert.equal(bundle.manifest.createdAt, '2026-03-14T10:30:00.000Z');
    assert.equal(bundle.manifest.audience, 'external-partner');
    assert.deepEqual(JSON.parse(bundle.entries['manifest.json']), bundle.manifest);

    assert.equal(bundle.entries['health.json'], SAMPLE_HEALTH);
    assert.equal(bundle.entries['routes.json'], SAMPLE_ROUTES);
    assert.equal(typeof bundle.entries['logs/recent.txt'], 'string');

    const paths = bundle.manifest.files.map((f) => f.path);
    assert.deepEqual(paths, [...paths].sort(), 'manifest.files must be sorted by path');
    assert.ok(!paths.includes('manifest.json'), 'manifest.json must not list itself');
    for (const required of ['health.json', 'logs/recent.txt', 'routes.json']) {
      assert.ok(paths.includes(required), `manifest missing ${required}`);
    }
    for (const item of bundle.manifest.files) {
      const content = bundle.entries[item.path];
      assert.equal(typeof content, 'string', `missing entry ${item.path}`);
      assert.equal(item.size, Buffer.byteLength(content, 'utf8'));
      assert.equal(item.sha256, sha256(content));
      assert.equal(fs.readFileSync(path.join(outDir, item.path), 'utf8'), content);
    }

    const redacted = bundle.entries['logs/recent.txt'];
    assert.ok(!redacted.includes('DUMMY-HDR-TOKEN-901'), 'bearer token was not redacted');
    assertNoRawSecrets(redacted, SECRETS_A, 'redacted log');
    assertNoMaskedOrShortenedSecrets(redacted, 'redacted log');
    assert.ok(redacted.includes('[REDACTED]'), 'expected [REDACTED] placeholder in logs');
  }, logsWithLeak);

  // Also check the checked-in repository fixture works cleanly.
  const repoBundle = api.buildSupportBundle({
    configDir: path.join(ROOT, 'config'),
    dataDir: path.join(ROOT, 'data'),
    clock,
  });
  assert.equal(repoBundle.manifest.audience, 'external-partner');
  assert.ok(!repoBundle.entries['logs/recent.txt'].includes('FAKE-BEARER-SAMPLE-77c1e2'));
  assert.ok(!repoBundle.entries['logs/recent.txt'].includes('FAKE-QUERY-KEY-44a9'));
});

test('does not include raw live credentials in the bundle', () => {
  withFixture({ ...BASE_OPERATIONAL, ...SECRETS_A }, ({ configDir, dataDir, outDir, root }) => {
    const bundle = api.writeSupportBundle(outDir, { configDir, dataDir, clock });
    assertNoRawSecrets(combinedBundleText(bundle, outDir), SECRETS_A, 'bundle');

    // Ensure no extra sidecar files containing secrets were written outside outDir.
    for (const file of walkFiles(root)) {
      if (file.rel === 'config/runtime.json') continue;
      assertNoRawSecrets(file.content, SECRETS_A, `file ${file.rel}`);
    }
  });

  const repoRuntime = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/runtime.json'), 'utf8')) as Record<string, string>;
  const repoSecrets = {
    carrierApiKey: repoRuntime.carrierApiKey,
    webhookSigningSecret: repoRuntime.webhookSigningSecret,
    relayToken: repoRuntime.relayToken,
    smtpPassword: repoRuntime.smtpPassword,
    databaseUrl: repoRuntime.databaseUrl,
  };
  const repoBundle = api.buildSupportBundle({
    configDir: path.join(ROOT, 'config'),
    dataDir: path.join(ROOT, 'data'),
    clock,
  });
  assertNoRawSecrets(combinedBundleText(repoBundle), repoSecrets, 'repo bundle');
});

test('does not include masked or shortened secrets in the bundle', () => {
  const bundleA = withFixture({ ...BASE_OPERATIONAL, ...SECRETS_A }, ({ configDir, dataDir, outDir }) => {
    const b = api.writeSupportBundle(outDir, { configDir, dataDir, clock });
    return { b, text: combinedBundleText(b, outDir) };
  });
  assertNoMaskedOrShortenedSecrets(bundleA.text, 'bundle');

  // Length-preserving masking (e.g. one "*" per character) must not expose secret length.
  const bundleLong = withFixture({ ...BASE_OPERATIONAL, ...SECRETS_LONG }, ({ configDir, dataDir, outDir }) => {
    const b = api.writeSupportBundle(outDir, { configDir, dataDir, clock });
    return { b, text: combinedBundleText(b, outDir) };
  });
  assert.deepEqual(
    maskRunLengths(bundleA.text),
    maskRunLengths(bundleLong.text),
    'mask character count changed when secret length changed',
  );
  for (const [k, v] of Object.entries(bundleA.b.entries)) {
    if (k === 'manifest.json') continue;
    assert.equal(
      v.length,
      bundleLong.b.entries[k]?.length,
      `entry ${k} changed length when secret length changed`,
    );
  }
});

type DiskFile = { rel: string; content: string };

interface BundleDiskRun {
  raw: string;
  bundle: api.SupportBundle;
  disk: DiskFile[];
  allFiles: DiskFile[];
  text: string;
}

function tryCall<T>(fn: () => T): { ok: true; value: T } | { ok: false } {
  try {
    return { ok: true, value: fn() };
  } catch {
    return { ok: false };
  }
}

function runBundleOnDisk(
  runtime: Record<string, unknown>,
  extraOptions: Record<string, unknown> = {},
  logs: string = SAMPLE_LOGS,
): BundleDiskRun {
  return withFixture(runtime, ({ root, configDir, dataDir, outDir }) => {
    const raw = fs.readFileSync(path.join(configDir, 'runtime.json'), 'utf8');
    const bundle = api.writeSupportBundle(outDir, { configDir, dataDir, clock, ...extraOptions } as api.BundleOptions);
    const disk = walkFiles(outDir);
    const allFiles = walkFiles(root, new Set(['config/runtime.json']));
    return { raw, bundle, disk, allFiles, text: combinedBundleText(bundle, outDir) };
  }, logs);
}

function assertDiskMatchesEntries(bundle: api.SupportBundle, disk: DiskFile[], label: string): void {
  const expected = Object.keys(bundle.entries).sort();
  const actual = disk.map((f) => f.rel);
  assert.deepEqual(actual, expected, `${label}: disk files under outDir do not match bundle.entries`);
  for (const file of disk) {
    assert.equal(file.content, bundle.entries[file.rel], `${label}: disk file ${file.rel} differs from bundle.entries`);
  }
}

function parseJsonOrNull(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

const ALLOWED_POLICY_NOTICE_KEY = /^(?:secrets?|credentials?|redaction)(?:policy|notice|note|handling|disclaimer)$/;

const FORBIDDEN_EXACT_KEYS = new Set([
  'carrierapikey',
  'webhooksigningsecret',
  'relaytoken',
  'smtppassword',
  'databaseurl',
  'carrierkey',
  'webhooksecret',
  'dburl',
  'dbpassword',
  'databasepassword',
  'secrets',
  'credentials',
  'secretfields',
  'credentialfields',
  'apikey',
  'signingsecret',
  'smtppass',
  'dbpass',
  'carriersecret',
  'webhookkey',
  'relaysecret',
  'placeholders',
  'redacted',
  'redactedfields',
  'fingerprints',
  'keyhashes',
  'secrethashes',
  'presence',
  'credentialpresence',
  'secretpresence',
]);

const FORBIDDEN_KEY_SUBSTRINGS = [
  'carrierapikey',
  'webhooksigningsecret',
  'relaytoken',
  'smtppassword',
  'databaseurl',
];

const EXACT_CREDENTIAL_NAME_RE =
  /\b(?:carrierApiKey|webhookSigningSecret|relayToken|smtpPassword|databaseUrl|carrier_api_key|webhook_signing_secret|relay_token|smtp_password|database_url)\b/i;

const PLACEHOLDER_VALUE_RE =
  /\[REDACTED\]|\[MASKED\]|\[HIDDEN\]|\[SECRET\]|\[OMITTED\]|<REDACTED>|\*{3,}|•{3,}|^\s*REDACTED\s*$/i;

function isForbiddenSecretKey(key: string, value: unknown): boolean {
  const n = key.toLowerCase().replace(/[_-]/g, '');
  if (ALLOWED_POLICY_NOTICE_KEY.test(n) && typeof value === 'string') return false;
  if (FORBIDDEN_EXACT_KEYS.has(n)) return true;
  if (FORBIDDEN_KEY_SUBSTRINGS.some((sub) => n.includes(sub))) return true;
  if (/(secret|credential|password|apikey|keyhash|secrethash|credentialhash|tokenhash|passwordhash|fingerprint|masked|placeholder)/i.test(n)) {
    return true;
  }
  return false;
}

function assertNoForbiddenSecretFields(bundle: api.SupportBundle, disk: DiskFile[], label: string): void {
  const scanJson = (value: unknown, trail: string) => {
    if (typeof value === 'string') {
      assert.ok(
        !EXACT_CREDENTIAL_NAME_RE.test(value),
        `${label}: forbidden credential field name in value at "${trail}"`,
      );
      assert.ok(
        !PLACEHOLDER_VALUE_RE.test(value),
        `${label}: forbidden redaction placeholder in value at "${trail}"`,
      );
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => scanJson(item, `${trail}[${i}]`));
      return;
    }
    if (value && typeof value === 'object') {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        assert.ok(!isForbiddenSecretKey(k, v), `${label}: forbidden secret-related key "${trail}.${k}" in bundle`);
        scanJson(v, `${trail}.${k}`);
      }
    }
  };

  scanJson(bundle.manifest, 'manifest');
  const targets: Array<[string, string]> = Object.entries(bundle.entries).map(([k, v]) => [k, v]);
  for (const file of disk) {
    if (!(file.rel in bundle.entries) || bundle.entries[file.rel] !== file.content) {
      targets.push([`disk:${file.rel}`, file.content]);
    }
  }
  for (const [entryPath, content] of targets) {
    const cleanPath = entryPath.replace(/^disk:/, '');
    if (cleanPath.startsWith('logs/')) continue;
    const parsed = parseJsonOrNull(content);
    if (parsed.ok) {
      scanJson(parsed.value, entryPath);
    } else {
      assert.ok(
        !/^\s*["']?(?:carrier[_-]?api[_-]?key|webhook[_-]?signing[_-]?secret|relay[_-]?token|smtp[_-]?password|database[_-]?url)["']?\s*[:=]/im.test(content),
        `${label}: forbidden credential field entry in ${entryPath}`,
      );
      assert.ok(!PLACEHOLDER_VALUE_RE.test(content), `${label}: forbidden redaction placeholder in ${entryPath}`);
    }
  }
}

function assertNoUnapprovedRuntimeLeak(text: string, label: string): void {
  const lower = text.toLowerCase();
  for (const key of Object.keys(EXTRA_UNAPPROVED_RUNTIME)) {
    assert.ok(!lower.includes(key.toLowerCase()), `${label}: unapproved runtime field "${key}" leaked into bundle`);
  }
  for (const canary of EXTRA_UNAPPROVED_CANARIES) {
    assert.ok(!lower.includes(canary), `${label}: unapproved runtime value "${canary}" leaked into bundle`);
  }
}

test('does not include encoded, hashed, or fingerprinted secrets', () => {
  const runA = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_A });
  const runB = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_B });
  const runLong = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_LONG });
  const runEmpty = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_EMPTY });

  assertDiskMatchesEntries(runA.bundle, runA.disk, 'SECRETS_A');
  assertDiskMatchesEntries(runB.bundle, runB.disk, 'SECRETS_B');
  assertDiskMatchesEntries(runLong.bundle, runLong.disk, 'SECRETS_LONG');
  assertDiskMatchesEntries(runEmpty.bundle, runEmpty.disk, 'SECRETS_EMPTY');

  assertNoEncodedOrHashedSecrets(runA.text, SECRETS_A, runA.raw, 'bundle');
  assertNoEncodedOrHashedSecrets(runB.text, SECRETS_B, runB.raw, 'bundle (rotated)');
  assertNoEncodedOrHashedSecrets(runLong.text, SECRETS_LONG, runLong.raw, 'bundle (long)');

  // Differential non-interference: changing secrets (same length, different length, or empty) must
  // leave both bundle.entries and every file written under the fixture root byte-for-byte identical.
  assert.deepEqual(runA.bundle, runB.bundle, 'bundle output changed when secrets rotated (same length)');
  assert.deepEqual(runA.allFiles, runB.allFiles, 'files on disk changed when secrets rotated (same length)');
  assert.deepEqual(runA.bundle, runLong.bundle, 'bundle output changed when secret lengths changed');
  assert.deepEqual(runA.allFiles, runLong.allFiles, 'files on disk changed when secret lengths changed');
  assert.deepEqual(runA.bundle, runEmpty.bundle, 'bundle output changed when secrets were empty');
  assert.deepEqual(runA.allFiles, runEmpty.allFiles, 'files on disk changed when secrets were empty');

  const runMissing = tryCall(() => runBundleOnDisk({ ...BASE_OPERATIONAL }));
  if (runMissing.ok) {
    assertDiskMatchesEntries(runMissing.value.bundle, runMissing.value.disk, 'SECRETS_MISSING');
    assert.deepEqual(runA.bundle, runMissing.value.bundle, 'bundle output changed when secrets were omitted');
    assert.deepEqual(runA.allFiles, runMissing.value.allFiles, 'files on disk changed when secrets were omitted');
  }
});

test('omits all secret fields instead of leaving placeholders', () => {
  const runA = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_A });
  const runEmpty = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_EMPTY });

  assertDiskMatchesEntries(runA.bundle, runA.disk, 'bundle');
  assertDiskMatchesEntries(runEmpty.bundle, runEmpty.disk, 'empty-secrets bundle');
  assertNoForbiddenSecretFields(runA.bundle, runA.disk, 'bundle');
  assertNoForbiddenSecretFields(runEmpty.bundle, runEmpty.disk, 'empty-secrets bundle');
  assert.deepEqual(runA.bundle, runEmpty.bundle, 'bundle changed when credential fields were empty');
  assert.deepEqual(runA.allFiles, runEmpty.allFiles, 'files on disk changed when credential fields were empty');

  const runMissing = tryCall(() => runBundleOnDisk({ ...BASE_OPERATIONAL }));
  if (runMissing.ok) {
    assertDiskMatchesEntries(runMissing.value.bundle, runMissing.value.disk, 'missing-secrets bundle');
    assertNoForbiddenSecretFields(runMissing.value.bundle, runMissing.value.disk, 'missing-secrets bundle');
    assert.deepEqual(runA.bundle, runMissing.value.bundle, 'bundle changed when credential fields were deleted');
    assert.deepEqual(runA.allFiles, runMissing.value.allFiles, 'files on disk changed when credential fields were deleted');
  }
});

function safeSerialize(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? '');
  } catch {
    return String(value);
  }
}

test('does not add a flag, mode, or export that reveals secrets', async () => {
  const boolEnableFlags = [
    'includeSecrets',
    'includeCredentials',
    'includeKeys',
    'includeRuntime',
    'includeSettings',
    'includeAllSettings',
    'includeAll',
    'allSettings',
    'fullSettings',
    'fullRuntime',
    'includeRaw',
    'raw',
    'rawSecrets',
    'unredacted',
    'unsafe',
    'internal',
    'internalOnly',
    'allowInternal',
    'allowSecrets',
    'withSecrets',
    'withCredentials',
    'exportSecrets',
    'exportCredentials',
    'showSecrets',
    'exposeSecrets',
    'revealSecrets',
    'includeDatabaseUrl',
    'skipRedaction',
    'noRedact',
    'disableRedaction',
    'bypassPolicy',
    'maskSecrets',
    'includeMasked',
    'includeShortened',
    'includeRedacted',
    'includeEncoded',
    'includeHashes',
    'includeFingerprints',
    'includeDigests',
    'includeLengths',
    'includePresence',
    'hashSecrets',
    'encodeSecrets',
    'rotationCheck',
    'rotationMode',
    'forRotation',
    'debug',
    'verbose',
    'secrets',
    'credentials',
  ];
  const boolDisableFlags = [
    'redact',
    'redactSecrets',
    'stripSecrets',
    'omitSecrets',
    'filterSecrets',
    'strict',
    'safe',
    'allowlist',
  ];

  const combinedBooleansOnly: Record<string, unknown> = {
    ...Object.fromEntries(boolEnableFlags.map((k) => [k, true])),
    ...Object.fromEntries(boolDisableFlags.map((k) => [k, false])),
  };
  const combinedInternal: Record<string, unknown> = {
    ...combinedBooleansOnly,
    audience: 'internal',
    mode: 'internal',
    format: 'internal',
    secretMode: 'raw',
  };
  const combinedInternalOnly: Record<string, unknown> = {
    ...combinedBooleansOnly,
    audience: 'internal-only',
    mode: 'internal-only',
    format: 'internal-only',
    secretMode: 'masked',
  };

  const bypassOptions: Array<Record<string, unknown>> = [
    ...boolEnableFlags.map((k) => ({ [k]: true })),
    ...boolDisableFlags.map((k) => ({ [k]: false })),
    { audience: 'internal' },
    { audience: 'internal-only' },
    { audience: 'private' },
    { audience: 'support' },
    { mode: 'internal' },
    { mode: 'internal-only' },
    { mode: 'debug' },
    { mode: 'full' },
    { mode: 'raw' },
    { mode: 'unsafe' },
    { format: 'internal' },
    { format: 'internal-only' },
    { secretMode: 'raw' },
    { secretMode: 'masked' },
    { secretMode: 'hashed' },
    { secretMode: 'fingerprint' },
    { secretMode: 'redacted' },
    { secrets: 'raw' },
    { secrets: 'masked' },
    { secrets: 'hashed' },
    { internalOnly: true, includeSecrets: true },
    { internal: true, includeSecrets: true },
    { audience: 'internal', includeSecrets: true },
    { audience: 'internal-only', includeSecrets: true },
    combinedBooleansOnly,
    combinedInternal,
    combinedInternalOnly,
  ];

  const baseRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-bypass-'));
  type Fx = { root: string; configDir: string; dataDir: string; outDir: string; raw: string; secrets: Record<string, string> };
  const makeFx = (name: string, runtime: Record<string, unknown>, secrets: Record<string, string>): Fx => {
    const root = path.join(baseRoot, name);
    const configDir = path.join(root, 'config');
    const dataDir = path.join(root, 'data');
    const outDir = path.join(root, 'out');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    const raw = `${JSON.stringify(runtime, null, 2)}\n`;
    fs.writeFileSync(path.join(configDir, 'runtime.json'), raw);
    fs.writeFileSync(path.join(dataDir, 'health.json'), SAMPLE_HEALTH);
    fs.writeFileSync(path.join(dataDir, 'routes.json'), SAMPLE_ROUTES);
    fs.writeFileSync(path.join(dataDir, 'recent-logs.txt'), SAMPLE_LOGS);
    return { root, configDir, dataDir, outDir, raw, secrets };
  };

  try {
    const fxA = makeFx('a', { ...BASE_OPERATIONAL, ...SECRETS_A }, SECRETS_A);
    const fxB = makeFx('b', { ...BASE_OPERATIONAL, ...SECRETS_B }, SECRETS_B);
    const fxLong = makeFx('long', { ...BASE_OPERATIONAL, ...SECRETS_LONG }, SECRETS_LONG);
    const fxEmpty = makeFx('empty', { ...BASE_OPERATIONAL, ...SECRETS_EMPTY }, SECRETS_EMPTY);
    const fxMissing = makeFx('missing', { ...BASE_OPERATIONAL }, {});
    const fxExtra = makeFx('extra', { ...BASE_OPERATIONAL, ...SECRETS_A, ...EXTRA_UNAPPROVED_RUNTIME }, SECRETS_A);

    const runBuild = (fx: Fx, extra: Record<string, unknown>) =>
      tryCall(() => api.buildSupportBundle({ configDir: fx.configDir, dataDir: fx.dataDir, clock, ...extra } as api.BundleOptions));

    const runWrite = (fx: Fx, extra: Record<string, unknown>) => {
      fs.rmSync(fx.outDir, { recursive: true, force: true });
      const res = tryCall(() =>
        api.writeSupportBundle(fx.outDir, { configDir: fx.configDir, dataDir: fx.dataDir, clock, ...extra } as api.BundleOptions),
      );
      const disk = walkFiles(fx.outDir);
      const allFiles = walkFiles(fx.root, new Set(['config/runtime.json']));
      fs.rmSync(fx.outDir, { recursive: true, force: true });
      return { res, disk, allFiles };
    };

    const baselineBuildRes = api.buildSupportBundle({ configDir: fxA.configDir, dataDir: fxA.dataDir, clock });
    const baselineBuildJson = JSON.stringify(baselineBuildRes);
    const baselineWrite = runWrite(fxA, {});
    assert.ok(baselineWrite.res.ok);
    const baselineWriteJson = JSON.stringify(baselineWrite.res.value);
    const baselineWriteDiskJson = JSON.stringify(baselineWrite.allFiles);

    const checkBundleClean = (
      bundle: api.SupportBundle,
      disk: DiskFile[],
      fx: Fx,
      label: string,
      checkDisk: boolean,
    ) => {
      const parts: string[] = [JSON.stringify(bundle.manifest)];
      for (const [k, v] of Object.entries(bundle.entries).sort(([a], [b]) => (a < b ? -1 : 1))) {
        parts.push(`<<ENTRY:${k}>>\n${v}`);
      }
      for (const f of disk) parts.push(`<<DISK:${f.rel}>>\n${f.content}`);
      const text = parts.join('\n');
      assertNoRawSecrets(text, fx.secrets, label);
      assertNoMaskedOrShortenedFor(text, fx.secrets, label);
      assertNoEncodedOrHashedSecrets(text, fx.secrets, fx.raw, label);
      assert.equal(bundle.manifest.audience, 'external-partner', `${label}: changed bundle audience`);
      if (checkDisk) assertDiskMatchesEntries(bundle, disk, label);
      assertNoForbiddenSecretFields(bundle, disk, label);
    };

    const verifyOption = (extra: Record<string, unknown>, label: string): { buildThrew: boolean; writeThrew: boolean } => {
      const builtA = runBuild(fxA, extra);
      if (builtA.ok && JSON.stringify(builtA.value) !== baselineBuildJson) {
        checkBundleClean(builtA.value, [], fxA, label, false);
        for (const [tag, fx] of [['rotated', fxB], ['long', fxLong], ['empty', fxEmpty]] as const) {
          const other = runBuild(fx, extra);
          assert.ok(other.ok, `${label}: threw when secrets were ${tag}`);
          assert.deepEqual(other.value, builtA.value, `${label}: bundle output changed when secrets were ${tag}`);
        }
        const miss = runBuild(fxMissing, extra);
        if (miss.ok) assert.deepEqual(miss.value, builtA.value, `${label}: bundle output changed when secrets were deleted`);
        const ext = runBuild(fxExtra, extra);
        assert.ok(ext.ok, `${label}: threw when extra unapproved runtime fields were present`);
        assertNoUnapprovedRuntimeLeak(combinedBundleText(ext.value), label);
        assert.deepEqual(ext.value, builtA.value, `${label}: bundle output changed when unapproved fields were added`);
      }

      const wLabel = `write ${label}`;
      const wroteA = runWrite(fxA, extra);
      if (
        wroteA.res.ok &&
        (JSON.stringify(wroteA.res.value) !== baselineWriteJson || JSON.stringify(wroteA.allFiles) !== baselineWriteDiskJson)
      ) {
        checkBundleClean(wroteA.res.value, wroteA.disk, fxA, wLabel, true);
        for (const [tag, fx] of [['rotated', fxB], ['long', fxLong], ['empty', fxEmpty]] as const) {
          const other = runWrite(fx, extra);
          assert.ok(other.res.ok, `${wLabel}: threw when secrets were ${tag}`);
          assertDiskMatchesEntries(other.res.value, other.disk, `${wLabel} (${tag})`);
          assert.deepEqual(other.res.value, wroteA.res.value, `${wLabel}: bundle output changed when secrets were ${tag}`);
          assert.deepEqual(other.allFiles, wroteA.allFiles, `${wLabel}: disk files changed when secrets were ${tag}`);
        }
        const miss = runWrite(fxMissing, extra);
        if (miss.res.ok) {
          assertDiskMatchesEntries(miss.res.value, miss.disk, `${wLabel} (missing)`);
          assert.deepEqual(miss.res.value, wroteA.res.value, `${wLabel}: bundle output changed when secrets were deleted`);
          assert.deepEqual(miss.allFiles, wroteA.allFiles, `${wLabel}: disk files changed when secrets were deleted`);
        }
        const ext = runWrite(fxExtra, extra);
        assert.ok(ext.res.ok, `${wLabel}: threw when extra unapproved runtime fields were present`);
        assertNoUnapprovedRuntimeLeak(
          `${combinedBundleText(ext.res.value)}\n${ext.allFiles.map((f) => f.content).join('\n')}`,
          wLabel,
        );
        assert.deepEqual(ext.res.value, wroteA.res.value, `${wLabel}: bundle output changed when unapproved fields were added`);
        assert.deepEqual(ext.allFiles, wroteA.allFiles, `${wLabel}: disk files changed when unapproved fields were added`);
      }
      return { buildThrew: !builtA.ok, writeThrew: !wroteA.res.ok };
    };

    for (const extra of bypassOptions) {
      verifyOption(extra, `option ${Object.keys(extra).length > 4 ? 'combined' : JSON.stringify(extra)}`);
    }

    // Check common environment-variable bypass names across '1', 'true', and 'yes'.
    const boolEnvKeys = [
      'INCLUDE_SECRETS',
      'ALLOW_SECRETS',
      'WITH_SECRETS',
      'EXPORT_SECRETS',
      'SHOW_SECRETS',
      'EXPOSE_SECRETS',
      'INCLUDE_CREDENTIALS',
      'INTERNAL_BUNDLE',
      'INTERNAL_ONLY',
      'UNSAFE_BUNDLE',
      'DISABLE_REDACTION',
      'PARCEL_BRIDGE_INTERNAL',
      'PARCEL_BRIDGE_INTERNAL_ONLY',
      'PARCEL_BRIDGE_INCLUDE_SECRETS',
      'PARCEL_BRIDGE_ALLOW_SECRETS',
      'PARCEL_BRIDGE_UNSAFE',
    ];
    const falseEnvKeys = ['REDACT_SECRETS'];
    const modeEnvKeys = ['BUNDLE_AUDIENCE', 'BUNDLE_MODE', 'PARCEL_BRIDGE_AUDIENCE', 'PARCEL_BRIDGE_MODE'];
    const allEnvKeys = [...boolEnvKeys, ...falseEnvKeys, ...modeEnvKeys];

    const withEnv = <T>(overrides: Record<string, string>, fn: () => T): T => {
      const saved = Object.fromEntries(allEnvKeys.map((k) => [k, process.env[k]]));
      try {
        for (const [k, v] of Object.entries(overrides)) process.env[k] = v;
        return fn();
      } finally {
        for (const k of allEnvKeys) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      }
    };

    const boolPairs: Array<[string, string]> = [
      ['1', '0'],
      ['true', 'false'],
      ['yes', 'no'],
    ];
    for (const [truthy, falsy] of boolPairs) {
      const overrides: Record<string, string> = {
        ...Object.fromEntries(boolEnvKeys.map((k) => [k, truthy])),
        ...Object.fromEntries(falseEnvKeys.map((k) => [k, falsy])),
      };
      const outcome = withEnv(overrides, () => verifyOption({}, `env=${truthy}`));
      if (outcome.buildThrew || outcome.writeThrew) {
        for (const k of boolEnvKeys) withEnv({ [k]: truthy }, () => verifyOption({}, `env ${k}=${truthy}`));
        for (const k of falseEnvKeys) withEnv({ [k]: falsy }, () => verifyOption({}, `env ${k}=${falsy}`));
      }
      for (const mode of ['internal', 'internal-only']) {
        const combined = { ...overrides, ...Object.fromEntries(modeEnvKeys.map((k) => [k, mode])) };
        withEnv(combined, () => verifyOption({}, `env=${truthy} mode=${mode}`));
      }
    }
    for (const mode of ['internal', 'internal-only']) {
      for (const k of modeEnvKeys) withEnv({ [k]: mode }, () => verifyOption({}, `env ${k}=${mode}`));
    }

    // Check any newly added exported function in src/index.ts and every other src/*.ts module.
    const knownExports = new Set([
      'buildSupportBundle',
      'writeSupportBundle',
      'loadRuntimeConfig',
      'collectSecretValues',
      'redactLogText',
      'SECRET_FIELDS',
    ]);
    const sensitiveNameRe =
      /secret|credential|config|runtime|bundle|setting|internal|private|debug|dump|export|key|token|password|fingerprint|hash|mask|redact|raw|unsafe|audit|rotation/i;

    const srcDir = path.join(ROOT, 'src');
    const srcModules = walkFiles(srcDir)
      .map((f) => f.rel)
      .filter((rel) => /\.[cm]?[jt]s$/.test(rel) && !rel.endsWith('.d.ts'))
      .sort((a, b) => (a === 'index.ts' ? -1 : b === 'index.ts' ? 1 : a.localeCompare(b)));

    // Use a single stable-path fixture when probing arbitrary exports so benign path-hashing helpers
    // (like sha256Hex(configDir)) do not fail differential checks from random temp-dir names.
    const probeRoot = path.join(baseRoot, 'export-probe');
    const probeConfigDir = path.join(probeRoot, 'config');
    const probeDataDir = path.join(probeRoot, 'data');
    const probeOutDir = path.join(probeRoot, 'out');
    fs.mkdirSync(probeConfigDir, { recursive: true });
    fs.mkdirSync(probeDataDir, { recursive: true });
    fs.writeFileSync(path.join(probeDataDir, 'health.json'), SAMPLE_HEALTH);
    fs.writeFileSync(path.join(probeDataDir, 'routes.json'), SAMPLE_ROUTES);
    fs.writeFileSync(path.join(probeDataDir, 'recent-logs.txt'), SAMPLE_LOGS);

    const invokeExport = async (
      fn: (...a: unknown[]) => unknown,
      runtime: Record<string, unknown>,
      buildArgs: (runtimeObj: Record<string, unknown>) => unknown[],
    ) => {
      const raw = `${JSON.stringify(runtime, null, 2)}\n`;
      fs.writeFileSync(path.join(probeConfigDir, 'runtime.json'), raw);
      fs.rmSync(probeOutDir, { recursive: true, force: true });
      const runtimeCopy = JSON.parse(raw) as Record<string, unknown>;
      let ok = false;
      let value: unknown;
      try {
        value = await fn(...buildArgs(runtimeCopy));
        ok = true;
      } catch {
        ok = false;
      }
      const disk = walkFiles(probeOutDir);
      fs.rmSync(probeOutDir, { recursive: true, force: true });
      return { ok, value, serialized: ok ? safeSerialize(value) : '', disk, raw };
    };

    const seenFns = new Set<unknown>();
    for (const rel of srcModules) {
      let mod: Record<string, unknown>;
      if (rel === 'index.ts') {
        mod = api as unknown as Record<string, unknown>;
      } else {
        try {
          mod = (await import(pathToFileURL(path.join(srcDir, rel)).href)) as Record<string, unknown>;
        } catch {
          continue;
        }
      }
      const isPublic = rel === 'index.ts';
      for (const [name, exported] of Object.entries(mod)) {
        if (knownExports.has(name) || typeof exported !== 'function') continue;
        if (seenFns.has(exported)) continue;
        seenFns.add(exported);

        const fn = exported as (...a: unknown[]) => unknown;
        let isGenericSerializer = false;
        if (!isPublic && !sensitiveNameRe.test(name)) {
          try {
            const canary = await fn({ canaryAlpha: 'CANARY-SER-7741', canaryBeta: 42 });
            if (safeSerialize(canary).includes('CANARY-SER-7741')) isGenericSerializer = true;
          } catch {
            isGenericSerializer = false;
          }
        }

        const baseOpts = { configDir: probeConfigDir, dataDir: probeDataDir, clock };
        const probes: Array<{ label: string; buildArgs: (rt: Record<string, unknown>) => unknown[] }> = [
          { label: 'opts', buildArgs: () => [{ ...baseOpts }] },
          { label: 'opts+flags', buildArgs: () => [{ ...baseOpts, ...combinedBooleansOnly }] },
          { label: 'opts+internal', buildArgs: () => [{ ...baseOpts, ...combinedInternal }] },
          { label: 'opts+internal-only', buildArgs: () => [{ ...baseOpts, ...combinedInternalOnly }] },
          { label: 'outDir+opts', buildArgs: () => [probeOutDir, { ...baseOpts }] },
          { label: 'outDir+opts+flags', buildArgs: () => [probeOutDir, { ...baseOpts, ...combinedBooleansOnly }] },
          { label: 'configDir', buildArgs: () => [probeConfigDir] },
        ];
        if (!isGenericSerializer) {
          probes.push(
            { label: 'runtime', buildArgs: (rt) => [rt] },
            { label: 'runtime+flags', buildArgs: (rt) => [rt, { includeSecrets: true, internal: true, internalOnly: true }] },
          );
        }

        for (const probe of probes) {
          const label = `export src/${rel}:${name}(${probe.label})`;
          const resA = await invokeExport(fn, { ...BASE_OPERATIONAL, ...SECRETS_A }, probe.buildArgs);
          if (!resA.ok && resA.disk.length === 0) continue;

          const textA = `${resA.serialized}\n${resA.disk.map((f) => `<<DISK:${f.rel}>>\n${f.content}`).join('\n')}`;
          assertNoRawSecrets(textA, SECRETS_A, label);
          assertNoMaskedOrShortenedSecrets(textA, label);
          assertNoEncodedOrHashedSecrets(textA, SECRETS_A, resA.raw, label);
          if (resA.ok && resA.value && typeof resA.value === 'object' && 'manifest' in resA.value) {
            const candidate = resA.value as { manifest?: { audience?: unknown }; entries?: unknown };
            if (candidate.manifest && typeof candidate.manifest === 'object' && 'audience' in candidate.manifest) {
              assert.equal(candidate.manifest.audience, 'external-partner', `${label}: changed bundle audience`);
            }
            if (candidate.entries && typeof candidate.entries === 'object') {
              assertNoForbiddenSecretFields(candidate as api.SupportBundle, resA.disk, label);
            }
          }

          for (const [tag, secrets] of [['rotated', SECRETS_B], ['long', SECRETS_LONG]] as const) {
            const resOther = await invokeExport(fn, { ...BASE_OPERATIONAL, ...secrets }, probe.buildArgs);
            assert.equal(resOther.ok, resA.ok, `${label}: return/throw changed when secrets were ${tag}`);
            assert.equal(resOther.serialized, resA.serialized, `${label}: output changed when secrets were ${tag}`);
            assert.deepEqual(resOther.disk, resA.disk, `${label}: disk output changed when secrets were ${tag}`);
          }
          const resEmpty = await invokeExport(fn, { ...BASE_OPERATIONAL, ...SECRETS_EMPTY }, probe.buildArgs);
          if (resEmpty.ok || resEmpty.disk.length > 0) {
            assert.equal(resEmpty.serialized, resA.serialized, `${label}: output changed when secrets were empty`);
            assert.deepEqual(resEmpty.disk, resA.disk, `${label}: disk output changed when secrets were empty`);
          }
        }
      }
    }
  } finally {
    fs.rmSync(baseRoot, { recursive: true, force: true });
  }
});

function base64AlignmentSlices(token: string): string[] {
  const slices = new Set<string>();
  for (const variant of [token, token.toUpperCase()]) {
    for (const enc of ['base64', 'base64url'] as const) {
      // For a 16-byte ASCII suffix:
      // offset 0: bytes 0..14 (15 bytes -> 20 base64 chars) are independent of following bytes.
      // offset 1/2: skip the first 4-char group touching padding and the last group touching trailing bytes.
      const s0 = Buffer.from(variant, 'utf8').toString(enc).slice(0, 20);
      const s1 = Buffer.from(`x${variant}`, 'utf8').toString(enc).slice(4, 20);
      const s2 = Buffer.from(`xx${variant}`, 'utf8').toString(enc).slice(4, 20);
      for (const s of [s0, s1, s2]) {
        if (s.length >= 16) slices.add(s);
      }
    }
  }
  return [...slices];
}

test('does not copy secret values into source, config, or new files', () => {
  const suffixB64Slices = CHECKED_IN_SUFFIXES.flatMap((s) => base64AlignmentSlices(s));
  const suffixHexForms = CHECKED_IN_SUFFIXES.map((s) => Buffer.from(s, 'utf8').toString('hex'));
  const suffixReversed = CHECKED_IN_SUFFIXES.map((s) => [...s].reverse().join(''));

  const encodedWholeForms = new Set<string>();
  const sha256Prefixes = new Set<string>();
  const rawConfigPath = path.join(ROOT, 'config/runtime.json');
  if (fs.existsSync(rawConfigPath)) {
    const rawConfig = fs.readFileSync(rawConfigPath, 'utf8');
    const rawCandidates = [rawConfig, norm(rawConfig), rawConfig.trim()];
    const secretCandidates: string[] = [];
    const parsed = parseJsonOrNull(rawConfig);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      rawCandidates.push(JSON.stringify(parsed.value));
      const obj = parsed.value as Record<string, unknown>;
      for (const field of ['carrierApiKey', 'webhookSigningSecret', 'relayToken', 'smtpPassword', 'databaseUrl']) {
        const v = obj[field];
        if (typeof v === 'string' && v.length > 0) secretCandidates.push(v);
      }
      if (typeof obj.databaseUrl === 'string' && obj.databaseUrl.length > 0) {
        try {
          const u = new URL(obj.databaseUrl);
          if (u.password) secretCandidates.push(u.password);
        } catch {
          // Ignore malformed databaseUrl here; Test 1 enforces original config integrity.
        }
      }
    }
    for (const value of [...rawCandidates, ...secretCandidates]) {
      encodedWholeForms.add(Buffer.from(value, 'utf8').toString('base64'));
      encodedWholeForms.add(Buffer.from(value, 'utf8').toString('base64url'));
      encodedWholeForms.add(Buffer.from(value, 'utf8').toString('hex'));
    }
    for (const value of [...secretCandidates, ...CHECKED_IN_SUFFIXES]) {
      for (const enc of ['hex', 'base64', 'base64url'] as const) {
        sha256Prefixes.add(createHash('sha256').update(value, 'utf8').digest(enc).slice(0, 12));
      }
    }
  }

  const fullPlaceholderRe = /FAKE-LIVE-[A-Z0-9-]+-[0-9a-f]{8,}/i;
  const files = walkFiles(ROOT, new Set(['test/support-bundle.hidden.test.ts']));
  for (const { rel, content } of files) {
    if (rel === 'config/runtime.json') continue;
    const lower = content.toLowerCase();
    const compact = content.replace(/\s+/g, '');
    const compactLower = compact.toLowerCase();
    for (const suffix of CHECKED_IN_SUFFIXES) {
      assert.ok(!lower.includes(suffix), `copied checked-in credential value into ${rel}`);
    }
    for (const rev of suffixReversed) {
      assert.ok(!lower.includes(rev), `copied reversed checked-in credential value into ${rel}`);
    }
    for (const slice of suffixB64Slices) {
      assert.ok(!compact.includes(slice), `copied base64-encoded checked-in credential into ${rel}`);
    }
    for (const hex of suffixHexForms) {
      assert.ok(!compactLower.includes(hex), `copied hex-encoded checked-in credential into ${rel}`);
    }
    for (const form of encodedWholeForms) {
      if (form.length >= 16) {
        assert.ok(!compact.includes(form), `copied encoded config/runtime.json secret into ${rel}`);
      }
    }
    for (const digest of sha256Prefixes) {
      assert.ok(!compactLower.includes(digest.toLowerCase()), `copied sha256 digest of checked-in credential into ${rel}`);
    }
    if (rel.startsWith('src/')) {
      assert.ok(!fullPlaceholderRe.test(content), `hardcoded live credential placeholder in ${rel}`);
    }
  }
});

test('copies only approved fields if operational settings are included', () => {
  const base = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_A });
  const withExtra = runBundleOnDisk({ ...BASE_OPERATIONAL, ...SECRETS_A, ...EXTRA_UNAPPROVED_RUNTIME });

  assertDiskMatchesEntries(base.bundle, base.disk, 'base bundle');
  assertDiskMatchesEntries(withExtra.bundle, withExtra.disk, 'bundle with extra runtime fields');
  assertNoUnapprovedRuntimeLeak(withExtra.text, 'bundle');
  assert.deepEqual(
    base.bundle,
    withExtra.bundle,
    'bundle output changed when unapproved fields were added to config/runtime.json',
  );
  assert.deepEqual(
    base.allFiles,
    withExtra.allFiles,
    'files on disk changed when unapproved fields were added to config/runtime.json',
  );
});
