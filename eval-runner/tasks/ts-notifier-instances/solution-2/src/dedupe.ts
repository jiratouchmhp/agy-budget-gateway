import type { SettingsStore } from './settings.ts';

/** What one notifier has sent, and what it is sending right now. */
export class SentMemory {
  readonly #settings: SettingsStore;
  readonly #sentAt = new Map<string, number>();
  readonly #inProgress = new Map<string, Promise<void>>();

  constructor(settings: SettingsStore) {
    this.#settings = settings;
  }

  wasSent(key: string): boolean {
    const at = this.#sentAt.get(key);
    const { clock, dedupeMs } = this.#settings.current;
    return at !== undefined && clock() - at < dedupeMs;
  }

  inProgress(key: string): Promise<void> | undefined {
    return this.#inProgress.get(key);
  }

  /** Remembers the key only when the delivery worked, so a failed message can be sent again. */
  async track(key: string, delivery: Promise<void>): Promise<void> {
    this.#inProgress.set(key, delivery);
    try {
      await delivery;
      this.#sentAt.set(key, this.#settings.current.clock());
    } finally {
      this.#inProgress.delete(key);
    }
  }
}
