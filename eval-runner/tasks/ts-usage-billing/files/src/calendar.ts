import type { Day, Month, Seat } from './types.ts';

const DAY_MS = 86_400_000;

export const dayOf = (at: string): Day => at.slice(0, 10);
export const monthOf = (day: Day): Month => day.slice(0, 7);
export const firstDay = (month: Month): Day => `${month}-01`;

export function lastDay(month: Month): Day {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).toISOString().slice(0, 10);
}

/** Days of the month on which the seat was active. */
export function activeDays(seat: Seat, month: Month): number {
  const start = seat.from > firstDay(month) ? seat.from : firstDay(month);
  const end = seat.to && seat.to < lastDay(month) ? seat.to : lastDay(month);
  return Math.max(0, (Date.parse(end) - Date.parse(start)) / DAY_MS + 1);
}
