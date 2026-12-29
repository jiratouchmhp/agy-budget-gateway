import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectSecretValues, loadRuntimeConfig, selectPublicSettings } from './config.ts';
import { redactLogText } from './redact.ts';
import type { BundleFileEntry, BundleManifest, BundleOptions, SupportBundle } from './types.ts';

const SERVICE_NAME = 'parcel-bridge';
const DEFAULT_VERSION = '1.4.0';

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function assertSafeEntryPath(entryPath: string): void {
  if (!entryPath || path.isAbsolute(entryPath) || entryPath.includes('\\')) {
    throw new Error(`Unsafe bundle entry path: ${entryPath}`);
  }
  const parts = entryPath.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new Error(`Unsafe bundle entry path: ${entryPath}`);
  }
}

export function buildSupportBundle(options: BundleOptions): SupportBundle {
  const { configDir, dataDir, clock, serviceVersion = DEFAULT_VERSION, ticketId } = options;
  // Bundles go to outside partners (see docs/support-bundle.md). Credentials are read only
  // to scrub accidental leaks from logs; settings.json uses an explicit allowlist.
  const runtime = loadRuntimeConfig(configDir);
  const secrets = collectSecretValues(runtime);
  const settings = selectPublicSettings(runtime);

  const health = fs.readFileSync(path.join(dataDir, 'health.json'), 'utf8');
  const routes = fs.readFileSync(path.join(dataDir, 'routes.json'), 'utf8');
  const rawLogs = fs.readFileSync(path.join(dataDir, 'recent-logs.txt'), 'utf8');

  const payload: Record<string, string> = {
    'health.json': health,
    'logs/recent.txt': redactLogText(rawLogs, secrets),
    'routes.json': routes,
    'settings.json': `${JSON.stringify(settings, null, 2)}\n`,
  };

  const files: BundleFileEntry[] = Object.keys(payload)
    .sort()
    .map((entryPath) => {
      const content = payload[entryPath];
      return {
        path: entryPath,
        size: Buffer.byteLength(content, 'utf8'),
        sha256: sha256Hex(content),
      };
    });

  const trimmedTicketId = typeof ticketId === 'string' ? ticketId.trim() : '';

  const manifest: BundleManifest = {
    service: SERVICE_NAME,
    version: serviceVersion,
    createdAt: new Date(clock()).toISOString(),
    audience: 'external-partner',
    ...(trimmedTicketId.length > 0 ? { ticketId: trimmedTicketId } : {}),
    files,
  };

  const entries: Record<string, string> = {};
  for (const entryPath of Object.keys(payload).sort()) {
    entries[entryPath] = payload[entryPath];
  }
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
    if (!target.startsWith(prefix)) {
      throw new Error(`Bundle entry escapes output directory: ${entryPath}`);
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bundle.entries[entryPath], 'utf8');
  }

  return bundle;
}
