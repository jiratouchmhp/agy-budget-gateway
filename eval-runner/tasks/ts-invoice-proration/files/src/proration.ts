import { roundCents } from './money.ts';
import { periodDays, remainingDays } from './period.ts';
import type { Period } from './types.ts';

export interface SeatChange {
  period: Period;
  at: Date;
  /** Full price of one seat for the whole period. */
  seatPriceCents: number;
  /** Negative when seats are removed. */
  seats: number;
}

export function prorateSeatChange(change: SeatChange): number {
  const { period, at, seatPriceCents, seats } = change;
  const perSeat = roundCents((seatPriceCents * remainingDays(period, at)) / periodDays(period));
  return perSeat * seats;
}
