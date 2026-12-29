import type { Settings } from './types.ts';

export function createDedupe(getSettings: () => Settings) {
  // Remembers until when a key counts as sent, so one look is enough.
  const sentUntil = new Map<string, number>();
  const inProgress = new Map<string, Promise<void>>();
  return {
    wasSent: (key: string): boolean => getSettings().clock() < (sentUntil.get(key) ?? -Infinity),
    deliveryInProgress: (key: string): Promise<void> | undefined => inProgress.get(key),
    /** Remembers the key only when the delivery worked, so a failed message can be sent again. */
    async track(key: string, delivery: Promise<void>): Promise<void> {
      inProgress.set(key, delivery);
      try {
        await delivery;
        const { clock, dedupeMs } = getSettings();
        sentUntil.set(key, clock() + dedupeMs);
      } finally {
        inProgress.delete(key);
      }
    },
  };
}
