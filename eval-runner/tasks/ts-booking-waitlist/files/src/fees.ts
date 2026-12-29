import type { Store } from './store.ts';
import type { StudioClass } from './types.ts';

const LATE_MS = 12 * 3_600_000;
export const LATE_FEE_CENTS = 500;

/** Cancelling less than 12 hours before the class costs 5.00 for each place. */
export function cancellationFee(cls: StudioClass, places: number, now: number): number {
  return cls.startsAt - now < LATE_MS ? places * LATE_FEE_CENTS : 0;
}

export interface StatementLine {
  memberId: string;
  feeCents: number;
}

/** What each member owes for the classes that start from `from` until before `to`. */
export function feeStatement(store: Store, from: number, to: number): StatementLine[] {
  const { classes, bookings } = store.read();
  const inPeriod = new Set(classes.filter((c) => c.startsAt >= from && c.startsAt < to).map((c) => c.id));
  const sums = new Map<string, number>();
  for (const { classId, memberId, feeCents } of bookings) {
    if (feeCents && inPeriod.has(classId)) sums.set(memberId, (sums.get(memberId) ?? 0) + feeCents);
  }
  return [...sums].map(([memberId, feeCents]) => ({ memberId, feeCents }));
}
