import type { Settings } from './types.ts';

export function createDedupe(getSettings: () => Settings) {
  const sentAt = new Map<string, number>();
  const inProgress = new Map<string, Promise<void>>();
  return {
    wasSent(key: string): boolean {
      const at = sentAt.get(key);
      const { clock, dedupeMs } = getSettings();
      return at !== undefined && clock() - at < dedupeMs;
    },
    deliveryInProgress: (key: string): Promise<void> | undefined => inProgress.get(key),
    /** Remembers the key only when the delivery worked, so a failed message can be sent again. */
    async track(key: string, delivery: Promise<void>): Promise<void> {
      inProgress.set(key, delivery);
      try {
        await delivery;
        sentAt.set(key, getSettings().clock());
      } finally {
        inProgress.delete(key);
      }
    },
  };
}
