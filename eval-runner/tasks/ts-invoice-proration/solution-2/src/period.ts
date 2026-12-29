import type { Period } from './types.ts';

const DAY_MS = 86_400_000;

/** Number of the UTC calendar day a moment falls on. */
const dayOf = (moment: Date): number => Math.floor(moment.getTime() / DAY_MS);

/** Calendar days in UTC from the day of `from` to the day of `to`. */
export function daysBetween(from: Date, to: Date): number {
  return dayOf(to) - dayOf(from);
}

export function periodDays(period: Period): number {
  return daysBetween(period.start, period.end);
}

/** Days left in the period when something changes at `at`. Never more than the period has. */
export function remainingDays(period: Period, at: Date): number {
  const from = at < period.start ? period.start : at;
  return Math.max(0, daysBetween(from, period.end));
}
