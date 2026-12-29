import { holderAt } from './standIns.ts';
import type { Store } from './store.ts';

const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

export interface Reminder {
  to: string;
  /** IDs of the requests that have been waiting in their inbox for three days or longer. */
  requests: number[];
}

/** One reminder for each person who lets requests wait. */
export function reminders(store: Store, now: Date): Reminder[] {
  const { requests, standIns, budgetEvents } = store.load();
  const nowMs = now.getTime();
  const late = new Map<string, number[]>();
  for (const request of requests) {
    if (request.status !== 'waiting') continue;
    if (nowMs - Date.parse(request.waitingSince) < THREE_DAYS) continue;
    const { to, since } = holderAt(request, standIns, budgetEvents, nowMs);
    if (nowMs - since < THREE_DAYS) continue;
    late.set(to, [...(late.get(to) ?? []), request.id]);
  }
  return [...late].map(([to, ids]) => ({ to, requests: ids }));
}
