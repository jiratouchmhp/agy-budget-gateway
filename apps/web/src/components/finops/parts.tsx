import type { ReactNode } from 'react';
import { cn } from '../../utils/cn';
import { LoadError, Skeleton } from '../ui/Page';
import type { Request } from './useRequest';

/** What goes inside a card that waits for its own request: a placeholder of the final height, an error, or the content. */
export function Loaded<T>({
  request,
  what,
  height,
  children,
}: {
  request: Request<T>;
  /** Named in the error, for example "Active people". */
  what: string;
  height: number;
  children: (data: T) => ReactNode;
}) {
  if (request.data) return <>{children(request.data)}</>;
  if (request.error) return <LoadError what={what} detail={request.error} onRetry={request.reload} />;
  return (
    <div style={{ height }}>
      <Skeleton className="h-full w-full" />
    </div>
  );
}

export interface KeyRow {
  id: string;
  color?: string;
  label: ReactNode;
  note?: ReactNode;
  value: ReactNode;
  /** Makes the row a switch, for example to filter by it. */
  onSelect?: () => void;
  selected?: boolean;
}

/** The colours of a chart with their names and figures, one per line. */
export function KeyList({ rows, className, label }: { rows: readonly KeyRow[]; className?: string; label?: string }) {
  return (
    <ul aria-label={label} className={cn('min-w-0 divide-y divide-line', className)}>
      {rows.map((r) => {
        const body = (
          <>
            {r.color && r.color !== 'transparent' ? <span aria-hidden="true" style={{ background: r.color }} className="size-[9px] shrink-0 rounded-[3px]" /> : null}
            <span className="min-w-0 flex-1 text-left">
              <span className="block text-small font-medium text-ink">{r.label}</span>
              {r.note ? <span className="block text-small text-mid">{r.note}</span> : null}
            </span>
            <span className="shrink-0 font-mono-tabular text-body font-semibold text-secondary-ink">{r.value}</span>
          </>
        );
        return (
          <li key={r.id}>
            {r.onSelect ? (
              <button
                type="button"
                aria-pressed={Boolean(r.selected)}
                onClick={r.onSelect}
                className={cn(
                  '-mx-2 flex w-[calc(100%+1rem)] items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-row-hover',
                  r.selected && 'bg-accent-subtle',
                )}
              >
                {body}
              </button>
            ) : (
              <div className="flex items-center gap-3 py-2">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A figure with a short label, for a row of two to four of them inside a card. */
export function Figure({
  label,
  value,
  note,
  tone = 'plain',
  testId,
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  tone?: 'plain' | 'good' | 'warn' | 'bad';
  testId?: string;
}) {
  return (
    <div className="min-w-0 rounded-xl bg-well/70 px-3.5 py-3">
      <p className="text-caption text-mid">{label}</p>
      <p
        data-testid={testId}
        className={cn(
          'mt-0.5 font-mono-tabular text-title font-semibold tracking-[-0.02em]',
          tone === 'plain' && 'text-secondary-ink',
          tone === 'good' && 'text-good',
          tone === 'warn' && 'text-warn',
          tone === 'bad' && 'text-bad',
        )}
      >
        {value}
      </p>
      {note ? <p className="text-caption text-muted">{note}</p> : null}
    </div>
  );
}
