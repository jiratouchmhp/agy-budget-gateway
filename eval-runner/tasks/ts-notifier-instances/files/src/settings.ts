import type { Settings } from './types.ts';

let settings: Settings | null = null;

export function getSettings(): Settings {
  settings ??= {
    sender: process.env.NOTIFY_SENDER ?? 'no-reply@example.com',
    dedupeMs: 60_000,
    clock: Date.now,
  };
  return settings;
}

/** Changes only the settings that are given. */
export function configure(patch: Partial<Settings>): void {
  settings = { ...getSettings(), ...patch };
}

export function clearSettings(): void {
  settings = null;
}
