import type { Settings } from './types.ts';

export function createSettings(given: Partial<Settings>) {
  let settings: Settings = {
    sender: given.sender ?? process.env.NOTIFY_SENDER ?? 'no-reply@example.com',
    dedupeMs: given.dedupeMs || 60_000,
    clock: given.clock ?? Date.now,
  };
  return {
    get: (): Settings => settings,
    /** Changes only the settings that are given. */
    configure(patch: Partial<Settings>): void {
      settings = { ...settings, ...patch };
    },
  };
}
