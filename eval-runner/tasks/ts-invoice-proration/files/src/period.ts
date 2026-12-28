import type { Period } from './types.ts';

const DAY_MS = 86_400_000;

/** Whole days between two moments. */
export function daysBetween(from: Date, to: Date): number {
  return Math.floor((to.getTime() - from.getTime()) / DAY_MS);
}

export function periodDays(period: Period): number {
  return daysBetween(period.start, period.end);
}

/** Days left in the period when something changes at `at`. */
export function remainingDays(period: Period, at: Date): number {
  return Math.max(0, daysBetween(at, period.end));
}
