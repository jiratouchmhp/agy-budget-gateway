import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Face } from '../ui/Face';
import { Skeleton } from '../ui/Page';
import { TONE_SOFT, type Tone } from '../ui/tones';
import { clockTime, lastDays, longDay } from './auditUtils';

/**
 * Records under the day they happened on, newest first as given. It is a table, so that a screen reader can go from
 * row to row. The roles are written out because the rows are laid out as boxes that fold on a phone.
 */
export function Timeline<T>({
  label,
  items,
  dayFor,
  timeZone,
  busy,
  children,
}: {
  /** What the records are, for screen readers. */
  label: string;
  items: readonly T[];
  dayFor: (item: T) => string;
  timeZone: string;
  /** A newer version of the list is on its way. */
  busy?: boolean;
  children: (item: T) => ReactNode;
}) {
  const [yesterday, today] = lastDays(2, timeZone);
  const groups: Array<{ day: string; items: T[] }> = [];
  for (const item of items) {
    const day = dayFor(item);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.items.push(item);
    else groups.push({ day, items: [item] });
  }
  return (
    <table role="table" aria-label={label} aria-busy={busy || undefined} className={cn('block border-t border-line text-left transition-opacity duration-200', busy && 'opacity-60')}>
      {groups.map((group, i) => (
        <tbody key={`${group.day}-${i}`} role="rowgroup" className={cn('block divide-y divide-line', i < groups.length - 1 && 'border-b border-line')}>
          <tr role="row" className="block">
            <th role="rowheader" scope="rowgroup" className="flex items-baseline gap-2 bg-surface-hover px-[18px] py-2 text-small font-semibold text-ink">
              {group.day === today ? 'Today' : group.day === yesterday ? 'Yesterday' : longDay(group.day)}
              {group.day === today || group.day === yesterday ? <span className="font-normal text-muted">{longDay(group.day)}</span> : null}
            </th>
          </tr>
          {group.items.map(children)}
        </tbody>
      ))}
    </table>
  );
}

/** One record: a face or an icon, what happened, labels, the time and what can be done. */
export function TimelineRow({
  lead,
  title,
  sub,
  aside,
  at,
  timeZone,
  action,
  below,
  testId,
}: {
  lead: ReactNode;
  title: ReactNode;
  sub?: ReactNode;
  /** Labels and small bars, right of the text or under it on a phone. */
  aside?: ReactNode;
  /** The moment, as ISO text. */
  at: string | null;
  timeZone: string;
  action?: ReactNode;
  /** Opened details, over the full width. */
  below?: ReactNode;
  testId: string;
}) {
  return (
    <>
      <tr role="row" data-testid={testId} className="flex items-start gap-3 px-[18px] py-3 transition-colors hover:bg-row-hover md:items-center">
        <td role="cell" className="shrink-0 pt-0.5 md:pt-0">
          {lead}
        </td>
        <td role="cell" className="flex min-w-0 flex-1 flex-col gap-x-4 gap-y-2 md:flex-row md:items-center">
          <div className="min-w-0 flex-1">
            <p className="text-body font-semibold text-secondary-ink">{title}</p>
            {sub ? <p className="mt-px text-small text-muted">{sub}</p> : null}
          </div>
          {aside ? <div className="flex flex-wrap items-center gap-2 md:justify-end">{aside}</div> : null}
          {at ? (
            <time dateTime={at} className="shrink-0 font-mono-tabular text-caption text-muted md:w-10 md:text-right">
              {clockTime(at, timeZone)}
            </time>
          ) : (
            <span aria-hidden="true" className="hidden w-10 shrink-0 md:block" />
          )}
        </td>
        {action === undefined ? null : (
          <td role="cell" className="flex shrink-0 items-center justify-end gap-1.5 md:min-w-[112px]">
            {action}
          </td>
        )}
      </tr>
      {below ? (
        <tr role="row" className="block">
          <td role="cell" className="block">
            {below}
          </td>
        </tr>
      ) : null}
    </>
  );
}

/** A face with a small icon that says what kind of thing the person did. */
export function BadgedFace({ name, icon: Icon, tone = 'plain' }: { name: string; icon: LucideIcon; tone?: Tone }) {
  return (
    <span className="relative block pr-1.5 pb-1.5">
      <Face name={name} size={36} />
      <span aria-hidden="true" className={cn('absolute right-0 bottom-0 grid size-[17px] place-items-center rounded-full ring-2 ring-card', TONE_SOFT[tone])}>
        <Icon className="size-2.5" strokeWidth={2.25} />
      </span>
    </span>
  );
}

export function TimelineSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div aria-busy="true" className="space-y-3 border-t border-line px-[18px] py-4">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3">
          <Skeleton className="size-9 shrink-0 rounded-full" />
          <Skeleton className="h-9 flex-1" />
        </div>
      ))}
    </div>
  );
}

