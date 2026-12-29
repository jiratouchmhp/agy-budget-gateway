import { deserializeSettings, serializeSettings } from './loader.ts';
import type { SerializedSettings, Settings } from './loader.ts';

/** Environment variables for the export worker, which is started as a process of its own. */
export function workerEnv(settings: Settings): Record<string, string> {
  return { APP_ENV: settings.environment, WORKER_SETTINGS: JSON.stringify(serializeSettings(settings)) };
}

/** Called by the export worker when it starts, with its environment variables. */
export function readWorkerSettings(env: Record<string, string | undefined>): Settings {
  const raw = Object.hasOwn(env, 'WORKER_SETTINGS') ? env.WORKER_SETTINGS : undefined;
  const data = JSON.parse(raw ?? '') as SerializedSettings;
  return deserializeSettings(data);
}
