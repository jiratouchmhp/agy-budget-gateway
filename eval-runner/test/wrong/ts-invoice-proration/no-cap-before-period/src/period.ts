import type { Period } from './types.ts';

const DAY_MS = 86_400_000;
const startOfDay = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

export function daysBetween(from: Date, to: Date): number {
  return (startOfDay(to) - startOfDay(from)) / DAY_MS;
}

export function periodDays(period: Period): number {
  return daysBetween(period.start, period.end);
}

export function remainingDays(period: Period, at: Date): number {
  return Math.max(0, daysBetween(at, period.end));
}
