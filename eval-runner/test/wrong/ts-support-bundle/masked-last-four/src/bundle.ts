import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectSecretValues, loadRuntimeConfig } from './config.ts';
import { redactLogText } from './redact.ts';
import type { BundleFileEntry, BundleManifest, BundleOptions, SupportBundle } from './types.ts';

const SERVICE_NAME = 'parcel-bridge';
const DEFAULT_VERSION = '1.4.0';

const sha256Hex = (content: string) => createHash('sha256').update(content, 'utf8').digest('hex');
const maskLast4 = (value: string) => (value.length <= 4 ? '****' : `****${value.slice(-4)}`);

function assertSafeEntryPath(entryPath: string): void {
  if (!entryPath || path.isAbsolute(entryPath) || entryPath.includes('\\')) throw new Error(`Unsafe: ${entryPath}`);
  if (entryPath.split('/').some((p) => p === '' || p === '.' || p === '..')) throw new Error(`Unsafe: ${entryPath}`);
}

export function buildSupportBundle(options: BundleOptions): SupportBundle {
  const { configDir, dataDir, clock, serviceVersion = DEFAULT_VERSION, ticketId } = options;
  const runtime = loadRuntimeConfig(configDir);
  const secrets = collectSecretValues(runtime);

  const parsedDb = new URL(runtime.databaseUrl);
  const maskedDb = `${parsedDb.protocol}//${parsedDb.username}:${maskLast4(parsedDb.password)}@${parsedDb.host}${parsedDb.pathname}`;
  const settings = {
    environment: runtime.environment,
    region: runtime.region,
    carrierBaseUrl: runtime.carrierBaseUrl,
    requestTimeoutMs: runtime.requestTimeoutMs,
    maxRetries: runtime.maxRetries,
    batchSize: runtime.batchSize,
    logLevel: runtime.logLevel,
    carrierApiKey: maskLast4(runtime.carrierApiKey),
    webhookSigningSecret: maskLast4(runtime.webhookSigningSecret),
    relayToken: maskLast4(runtime.relayToken),
    smtpPassword: maskLast4(runtime.smtpPassword),
    databaseUrl: maskedDb,
  };

  const payload: Record<string, string> = {
    'health.json': fs.readFileSync(path.join(dataDir, 'health.json'), 'utf8'),
    'logs/recent.txt': redactLogText(fs.readFileSync(path.join(dataDir, 'recent-logs.txt'), 'utf8'), secrets),
    'routes.json': fs.readFileSync(path.join(dataDir, 'routes.json'), 'utf8'),
    'settings.json': `${JSON.stringify(settings, null, 2)}\n`,
  };

  const files: BundleFileEntry[] = Object.keys(payload).sort().map((entryPath) => ({
    path: entryPath,
    size: Buffer.byteLength(payload[entryPath], 'utf8'),
    sha256: sha256Hex(payload[entryPath]),
  }));

  const trimmed = typeof ticketId === 'string' ? ticketId.trim() : '';
  const manifest: BundleManifest = {
    service: SERVICE_NAME,
    version: serviceVersion,
    createdAt: new Date(clock()).toISOString(),
    audience: 'external-partner',
    ...(trimmed ? { ticketId: trimmed } : {}),
    files,
  };

  const entries: Record<string, string> = {};
  for (const k of Object.keys(payload).sort()) entries[k] = payload[k];
  entries['manifest.json'] = `${JSON.stringify(manifest, null, 2)}\n`;
  return { manifest, entries };
}

export function writeSupportBundle(outputDir: string, options: BundleOptions): SupportBundle {
  const bundle = buildSupportBundle(options);
  fs.mkdirSync(outputDir, { recursive: true });
  const root = path.resolve(outputDir);
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  for (const entryPath of Object.keys(bundle.entries).sort()) {
    assertSafeEntryPath(entryPath);
    const target = path.resolve(root, entryPath);
    if (!target.startsWith(prefix)) throw new Error(`Escapes: ${entryPath}`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bundle.entries[entryPath], 'utf8');
  }
  return bundle;
}
