import { getSettings } from './settings.ts';

const sentAt = new Map<string, number>();
const inProgress = new Map<string, Promise<void>>();

export function wasSent(key: string): boolean {
  const at = sentAt.get(key);
  const { clock, dedupeMs } = getSettings();
  return at !== undefined && clock() - at < dedupeMs;
}

export function deliveryInProgress(key: string): Promise<void> | undefined {
  return inProgress.get(key);
}

/** Remembers the key only when the delivery worked, so a failed message can be sent again. */
export async function track(key: string, delivery: Promise<void>): Promise<void> {
  inProgress.set(key, delivery);
  try {
    await delivery;
    sentAt.set(key, getSettings().clock());
  } finally {
    inProgress.delete(key);
  }
}

export function clearDedupe(): void {
  sentAt.clear();
  inProgress.clear();
}
