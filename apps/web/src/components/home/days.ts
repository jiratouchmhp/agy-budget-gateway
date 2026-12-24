import type { HierarchyTreeResponse, HomeSummaryResponse } from '@agy/shared';
import { colorFor } from '../ui/colors';

const at = (date: string) => new Date(`${date}T00:00:00Z`);

/** "Dec 23". */
export const shortDay = (date: string) => at(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

/** "November". */
export const monthName = (date: string) => at(date).toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });

/** Saturdays and Sundays, by position. */
export const weekendIndexes = (dates: readonly string[]) =>
  dates.flatMap((d, i) => (at(d).getUTCDay() % 6 === 0 ? [i] : []));

/** What to call the month before: its name, or "last cycle" when billing months do not start on the 1st. */
export function previousName(home: HomeSummaryResponse): string {
  const first = home.previousDays[0]?.date;
  if (!first) return 'the month before';
  return home.billingCycleStartDay > 1 ? 'the last cycle' : monthName(first);
}

/** "Nov 1–23", so that a shorter month before is not mistaken for all of it. */
export function daySpan(dates: readonly string[]): string {
  if (dates.length === 0) return '';
  const first = shortDay(dates[0]);
  const last = shortDay(dates[dates.length - 1]);
  if (first === last) return first;
  return first.split(' ')[0] === last.split(' ')[0] ? `${first}–${last.split(' ')[1]}` : `${first}–${last}`;
}

/** The colour of a unit or team. Inside one unit its teams would all look the same, so there each has its own. */
export function placeColor(home: HomeSummaryResponse, _tree: HierarchyTreeResponse | null, id: string): string {
  if (home.scope.scopeType === 'bu') return colorFor('team', id);
  return colorFor('unit', id);
}
