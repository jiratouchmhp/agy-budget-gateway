import type { Day, Month, Seat } from './types.ts';

export const dayOf = (at: string): Day => new Date(at).toISOString().slice(0, 10);
export const monthOf = (day: Day): Month => day.slice(0, 7);
export const firstDay = (month: Month): Day => `${month}-01`;

export function daysIn(month: Month): number {
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 0)).getUTCDate();
}

export function prevMonth(month: Month): Month {
  const [year, number] = month.split('-').map(Number);
  return number === 1 ? `${String(year - 1).padStart(4, '0')}-12` : `${String(year).padStart(4, '0')}-${String(number - 1).padStart(2, '0')}`;
}

export function monthDiff(later: Month, earlier: Month): number {
  const [y1, m1] = later.split('-').map(Number);
  const [y2, m2] = earlier.split('-').map(Number);
  return (y1 - y2) * 12 + (m1 - m2);
}

/** Days of the month that lie in at least one of these periods. */
export function activeDays(periods: readonly Seat[], month: Month): number {
  let days = 0;
  for (let number = 1; number <= daysIn(month); number += 1) {
    const day = `${month}-${String(number).padStart(2, '0')}`;
    if (periods.some(({ from, to }) => from <= day && day <= (to ?? day))) days += 1;
  }
  return days;
}
