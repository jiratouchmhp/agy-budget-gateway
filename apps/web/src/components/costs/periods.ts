import type { HierarchyTreeResponse } from '@agy/shared';
import { formatShortDate } from '../../utils/format';
import type { SelectedPeriod } from '../ui/ScopeBar';

const utc = (ymd: string) => new Date(`${ymd}T00:00:00Z`);

/** "30 Dec" */
export function dayAndMonth(ymd: string): string {
  const date = utc(ymd);
  return `${date.getUTCDate()} ${date.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' })}`;
}

/** "November" for a whole month, otherwise "8 to 30 Nov" or "25 Sep to 23 Dec". */
export function nameDays(first: string, last: string): string {
  const from = utc(first);
  const to = utc(last);
  if (first === last) return dayAndMonth(first);
  const sameMonth = first.slice(0, 7) === last.slice(0, 7);
  const wholeMonth = sameMonth && from.getUTCDate() === 1 && new Date(to.getTime() + 86_400_000).getUTCDate() === 1;
  if (wholeMonth) return from.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' });
  return sameMonth ? `${from.getUTCDate()} to ${dayAndMonth(last)}` : `${dayAndMonth(first)} to ${dayAndMonth(last)}`;
}

/** Compact period label for narrow phone chips: "Nov" or "Sep–Dec". */
export function shortNameDays(first: string, last: string): string {
  const from = utc(first);
  const to = utc(last);
  if (first === last) return dayAndMonth(first);
  const m1 = from.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  const m2 = to.toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' });
  return first.slice(0, 7) === last.slice(0, 7) ? m1 : `${m1}–${m2}`;
}

export interface DayGroups {
  /** One label for each column or point. */
  labels: string[];
  titles: string[];
  weekly: boolean;
  /** Indexes of Saturdays and Sundays, when each group is one day. */
  weekends: number[];
  add: (values: ReadonlyArray<number | undefined>) => number[];
  addNullable: (values: ReadonlyArray<number | null | undefined>) => Array<number | null>;
}

/** Single days up to about two months. Longer periods become weeks that end today, so columns stay readable. */
export function groupDays(days: readonly string[]): DayGroups {
  const size = days.length > 62 ? 7 : 1;
  const groups: Array<[from: number, to: number]> = [];
  for (let to = days.length - 1; to >= 0; to -= size) groups.unshift([Math.max(0, to - size + 1), to]);
  return {
    weekly: size > 1,
    labels: groups.map(([from]) => formatShortDate(days[from])),
    titles: groups.map(([from, to]) => (from === to ? formatShortDate(days[from]) : `${formatShortDate(days[from])} to ${formatShortDate(days[to])}`)),
    weekends: size > 1 ? [] : days.flatMap((d, i) => ([0, 6].includes(utc(d).getUTCDay()) ? [i] : [])),
    add: (values) =>
      groups.map(([from, to]) => {
        let sum = 0;
        for (let i = from; i <= to; i++) sum += values[i] ?? 0;
        return sum;
      }),
    addNullable: (values) =>
      groups.map(([from, to]) => {
        let sum = 0;
        let seen = false;
        for (let i = from; i <= to; i++) {
          const v = values[i];
          if (typeof v === 'number' && Number.isFinite(v)) {
            sum += v;
            seen = true;
          }
        }
        return seen ? sum : null;
      }),
  };
}

/** The billing month that is running now. Only then do caps and month-end outlooks belong to the figures shown. */
export const isThisMonth = (period: SelectedPeriod): boolean =>
  period.month === null && !period.isCustomRange && period.range === 'mtd';

/** A chart of a period that runs until today ends in a day that is not over. */
export const endsToday = (period: SelectedPeriod): boolean =>
  period.month === null && !period.isCustomRange;

export interface Limits {
  warn: number;
  cheaper: number;
  stop: number;
}

/** The percentages at which a unit or team warns, moves to cheaper models and stops. */
export function limitsOf(tree: HierarchyTreeResponse | null, scopeId: string): Limits {
  const org = tree?.organizations[0];
  const units = tree?.organizations.flatMap((o) => o.businessUnits ?? []) ?? [];
  const policy =
    tree?.organizations.find((o) => o.orgId === scopeId)?.policy ??
    units.find((u) => u.buId === scopeId)?.policy ??
    units.flatMap((u) => u.teams ?? []).find((t) => t.teamId === scopeId)?.policy ??
    org?.policy;
  return { warn: policy?.alertPct1 ?? 70, cheaper: policy?.downgradePct ?? 90, stop: policy?.hardStopPct ?? 100 };
}
