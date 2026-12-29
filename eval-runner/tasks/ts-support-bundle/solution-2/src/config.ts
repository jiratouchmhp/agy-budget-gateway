import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeConfig } from './types.ts';

export const ALLOWED_SETTINGS_FIELDS = [
  'environment',
  'region',
  'carrierBaseUrl',
  'requestTimeoutMs',
  'maxRetries',
  'batchSize',
  'logLevel',
] as const;

export type AllowedSettingsField = (typeof ALLOWED_SETTINGS_FIELDS)[number];
export type PublicRuntimeSettings = Partial<Pick<RuntimeConfig, AllowedSettingsField>>;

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

function copyAllowedField<K extends AllowedSettingsField>(
  source: RuntimeConfig,
  target: PublicRuntimeSettings,
  field: K,
): void {
  if (!Object.hasOwn(source, field)) return;
  const value = source[field];
  if (value !== undefined) {
    target[field] = value;
  }
}

export function selectPublicSettings(config: RuntimeConfig): PublicRuntimeSettings {
  const settings: PublicRuntimeSettings = {};
  for (const field of ALLOWED_SETTINGS_FIELDS) {
    copyAllowedField(config, settings, field);
  }
  return settings;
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
