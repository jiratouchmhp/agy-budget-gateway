import type { Settings } from './settings.ts';

// Bug: stores settings in an in-memory map instead of serializing them into env.
const store = new Map<string, Settings>();
let nextId = 0;

export function workerEnv(settings: Settings): Record<string, string> {
  const id = String(++nextId);
  store.set(id, settings);
  return { APP_ENV: settings.environment, WORKER_SETTINGS_ID: id };
}

export function readWorkerSettings(env: Record<string, string | undefined>): Settings {
  const settings = store.get(env.WORKER_SETTINGS_ID ?? '');
  if (!settings) throw new Error('Missing worker settings');
  return settings;
}
