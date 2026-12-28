import type { Period } from './types.ts';

const DAY_MS = 86_400_000;

const utcDay = (date: Date): number => Math.floor(date.getTime() / DAY_MS);

/** Calendar days in UTC between two moments. */
export function daysBetween(from: Date, to: Date): number {
  return utcDay(to) - utcDay(from);
}

export function periodDays(period: Period): number {
  return daysBetween(period.start, period.end);
}

/** Days left in the period when something changes at `at`. */
export function remainingDays(period: Period, at: Date): number {
  return Math.min(periodDays(period), Math.max(0, daysBetween(at, period.end)));
}
