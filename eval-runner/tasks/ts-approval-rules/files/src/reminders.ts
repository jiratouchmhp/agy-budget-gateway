import type { Store } from './store.ts';

const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

export interface Reminder {
  to: string;
  /** IDs of the requests that have been waiting for three days or longer. */
  requests: number[];
}

/** One reminder for each person who lets requests wait. */
export function reminders(store: Store, now: Date): Reminder[] {
  const late = new Map<string, number[]>();
  for (const request of store.load().requests) {
    if (request.status !== 'waiting') continue;
    if (now.getTime() - Date.parse(request.waitingSince) < THREE_DAYS) continue;
    const to = request.waitingFor!;
    late.set(to, [...(late.get(to) ?? []), request.id]);
  }
  return [...late].map(([to, requests]) => ({ to, requests }));
}
