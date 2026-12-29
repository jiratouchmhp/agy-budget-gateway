import { addOneDayMs, resolveDecider, startOfDayMs } from './standins.ts';
import type { Store } from './store.ts';
import type { Data, Request } from './types.ts';

const THREE_DAYS = 3 * 24 * 60 * 60 * 1000;

export interface Reminder {
  to: string;
  /** IDs of the requests that have been waiting for three days or longer. */
  requests: number[];
}

function currentInboxStreak(
  data: Data,
  request: Request,
  nowMs: number,
): { owner: string; durationMs: number } {
  const startMs = Date.parse(request.waitingSince);
  const pointSet = new Set<number>([startMs, nowMs]);

  for (const entry of data.standIns ?? []) {
    if (entry.upTo !== undefined && request.amount > entry.upTo) continue;
    const act = Math.max(Date.parse(entry.createdAt), startOfDayMs(entry.from));
    const deact = Math.min(
      addOneDayMs(entry.to),
      entry.cancelledAt !== undefined ? Date.parse(entry.cancelledAt) : Infinity,
    );
    if (act >= deact) continue;
    if (act > startMs && act <= nowMs) pointSet.add(act);
    if (deact > startMs && deact <= nowMs) pointSet.add(deact);

    if (entry.budget !== undefined) {
      for (const event of data.budgetEvents ?? []) {
        if (event.standInId !== entry.id) continue;
        const eventMs = Date.parse(event.at);
        if (eventMs > startMs && eventMs <= nowMs) pointSet.add(eventMs);
      }
    }
  }

  const points = [...pointSet].sort((a, b) => a - b);
  const owner = resolveDecider(data, request, nowMs).decider;
  let streakStart = nowMs;

  for (let i = points.length - 2; i >= 0; i -= 1) {
    const t = points[i];
    if (resolveDecider(data, request, t).decider !== owner) break;
    streakStart = t;
  }

  return { owner, durationMs: nowMs - streakStart };
}

/** One reminder for each person who lets requests wait. */
export function reminders(store: Store, now: Date): Reminder[] {
  const data = store.load();
  const nowMs = now.getTime();
  const late = new Map<string, number[]>();

  for (const request of data.requests) {
    if (request.status !== 'waiting' || request.waitingFor === null) continue;
    if (nowMs - Date.parse(request.waitingSince) < THREE_DAYS) continue;
    const { owner, durationMs } = currentInboxStreak(data, request, nowMs);
    if (durationMs < THREE_DAYS) continue;
    late.set(owner, [...(late.get(owner) ?? []), request.id]);
  }

  return [...late].map(([to, requests]) => ({ to, requests }));
}
