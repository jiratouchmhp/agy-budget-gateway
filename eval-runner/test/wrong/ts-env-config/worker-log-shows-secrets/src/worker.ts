import { Settings } from './settings.ts';

/** Environment variables for the export worker, which is started as a process of its own. */
export function workerEnv(settings: Settings): Record<string, string> {
  const { environment } = settings;
  const values = settings.entries().map(({ name, value }) => ({ name, value }));
  return { APP_ENV: environment, WORKER_SETTINGS: JSON.stringify({ environment, values }) };
}

/** Called by the export worker when it starts, with its environment variables. */
export function readWorkerSettings(env: Record<string, string | undefined>): Settings {
  const { environment, values } = JSON.parse(env.WORKER_SETTINGS ?? '');
  return new Settings(environment, values);
}
