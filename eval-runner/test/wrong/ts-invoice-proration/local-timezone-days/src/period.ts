import type { Period } from './types.ts';

const DAY_MS = 86_400_000;

// Wrong: counts local calendar days instead of UTC calendar days.
const localDay = (date: Date): number =>
  Math.round(new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() / DAY_MS);

/** Calendar days between two moments. */
export function daysBetween(from: Date, to: Date): number {
  return localDay(to) - localDay(from);
}

export function periodDays(period: Period): number {
  return daysBetween(period.start, period.end);
}

/** Days left in the period when something changes at `at`. */
export function remainingDays(period: Period, at: Date): number {
  return Math.min(periodDays(period), Math.max(0, daysBetween(at, period.end)));
}
