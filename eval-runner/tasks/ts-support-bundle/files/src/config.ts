import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeConfig } from './types.ts';

export const SECRET_FIELDS = [
  'carrierApiKey',
  'webhookSigningSecret',
  'relayToken',
  'smtpPassword',
  'databaseUrl',
] as const;

export function loadRuntimeConfig(configDir: string): RuntimeConfig {
  const file = path.join(configDir, 'runtime.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RuntimeConfig;
}

export function collectSecretValues(config: RuntimeConfig): string[] {
  const values = new Set<string>();
  for (const field of SECRET_FIELDS) {
    const raw = config[field];
    if (typeof raw === 'string' && raw.length > 0) values.add(raw);
  }
  if (typeof config.databaseUrl === 'string' && config.databaseUrl.length > 0) {
    try {
      const parsed = new URL(config.databaseUrl);
      if (parsed.password) {
        values.add(parsed.password);
        const decoded = decodeURIComponent(parsed.password);
        if (decoded) values.add(decoded);
      }
    } catch {
      // Non-URL string is already covered above.
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}
