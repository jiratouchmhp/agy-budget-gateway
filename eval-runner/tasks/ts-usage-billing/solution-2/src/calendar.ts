import type { Day, Month, Seat } from './types.ts';

export interface SeatActivity {
  id: string;
  activeDays: number;
}

/** UTC calendar day (YYYY-MM-DD) for an ISO timestamp with any offset. */
export function dayOf(at: string): Day {
  const normalized = /T.*[+-]\d{2}$/i.test(at) ? `${at}:00` : at;
  return new Date(normalized).toISOString().slice(0, 10);
}

export const monthOf = (day: Day): Month => day.slice(0, 7);
export const firstDay = (month: Month): Day => `${month}-01`;

export function daysInMonth(month: Month): number {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).getUTCDate();
}

export function lastDay(month: Month): Day {
  return `${month}-${String(daysInMonth(month)).padStart(2, '0')}`;
}

export function monthIndex(month: Month): number {
  const [year, number] = month.split('-').map(Number);
  return year * 12 + (number - 1);
}

export function prevMonth(month: Month): Month {
  const idx = monthIndex(month) - 1;
  const year = Math.floor(idx / 12);
  const number = (idx % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(number).padStart(2, '0')}`;
}

/** Unique seats in first-appearance order, counting each active UTC day in `month` at most once. */
export function seatActivities(seats: readonly Seat[], month: Month): SeatActivity[] {
  const dim = daysInMonth(month);
  const monthStart = firstDay(month);
  const monthEnd = lastDay(month);
  const daysBySeat = new Map<string, Uint8Array>();

  for (const seat of seats) {
    let active = daysBySeat.get(seat.id);
    if (!active) {
      active = new Uint8Array(dim + 1);
      daysBySeat.set(seat.id, active);
    }
    if (seat.from > monthEnd || (seat.to !== undefined && seat.to < monthStart)) continue;
    const start = seat.from <= monthStart ? 1 : Number(seat.from.slice(8, 10));
    const end = seat.to === undefined || seat.to >= monthEnd ? dim : Number(seat.to.slice(8, 10));
    for (let d = start; d <= end; d++) active[d] = 1;
  }

  const result: SeatActivity[] = [];
  for (const [id, active] of daysBySeat) {
    let count = 0;
    for (let d = 1; d <= dim; d++) count += active[d];
    result.push({ id, activeDays: count });
  }
  return result;
}
