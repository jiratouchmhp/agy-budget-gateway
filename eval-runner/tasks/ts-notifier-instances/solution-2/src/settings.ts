import type { Settings } from './types.ts';

/** The settings of one notifier. Looks at NOTIFY_SENDER once, and only when no sender is given. */
export class SettingsStore {
  current: Settings;

  constructor(given: Partial<Settings>) {
    this.current = {
      sender: given.sender ?? process.env.NOTIFY_SENDER ?? 'no-reply@example.com',
      dedupeMs: given.dedupeMs ?? 60_000,
      clock: given.clock ?? Date.now,
    };
  }

  /** Changes only the settings that are given. */
  change(patch: Partial<Settings>): void {
    this.current = { ...this.current, ...patch };
  }
}
