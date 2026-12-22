import { useId, type ReactNode } from 'react';
import { Link } from '../../router';
import { PAGES, type PageId, type PageView, type RouteParams } from '../../routes';
import { cn } from '../../utils/cn';

/** One per page. `actions` holds at most one primary button; everything else is secondary or in a menu. */
export function PageHeader({
  title,
  lede,
  actions,
}: {
  title: ReactNode;
  lede?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-display font-semibold text-balance text-ink">{title}</h1>
        {lede ? <p className="mt-1 max-w-[72ch] text-body text-mid">{lede}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2 pt-0.5">{actions}</div> : null}
    </header>
  );
}

/** The views of a page, as links. Pass only the views this person may open. */
export function ViewTabs({
  page,
  views,
  active,
  params,
  counts,
}: {
  page: PageId;
  views: readonly PageView[];
  active: string | null;
  /** Filters to carry over to the other views. */
  params?: RouteParams;
  counts?: Record<string, number | undefined>;
}) {
  if (views.length < 2) return null;
  return (
    <nav
      aria-label={`${PAGES[page].label} views`}
      className="no-scrollbar flex gap-6 overflow-x-auto border-b border-line"
    >
      {views.map((v) => {
        const isActive = v.id === active;
        const count = counts?.[v.id];
        return (
          <Link
            key={v.id}
            to={{ page, view: v.id, params }}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              '-mb-px shrink-0 rounded-t border-b-2 pt-2 pb-2.5 sm:pt-1 text-body font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
              isActive
                ? 'border-plot text-ink'
                : 'border-transparent text-mid hover:border-line-strong hover:text-ink',
            )}
          >
            {v.label}
            {count !== undefined ? (
              <span className="ml-1.5 font-mono-tabular text-muted">{count.toLocaleString('en-US')}</span>
            ) : null}
          </Link>
        );
      })}
    </nav>
  );
}

/** A titled part of a page. Sections are separated by space and hairlines, not by boxes inside boxes. */
export function Section({
  title,
  hint,
  action,
  children,
  className,
  testId,
}: {
  title: ReactNode;
  hint?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} data-testid={testId} className={className}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 id={id} className="text-lead font-semibold text-ink">
          {title}
        </h2>
        {action ? <div className="flex items-center gap-3 text-body">{action}</div> : null}
      </div>
      {hint ? <p className="mt-0.5 max-w-[72ch] text-small text-muted">{hint}</p> : null}
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** A figure with its label above and an optional comparison below. */
export function Stat({
  label,
  value,
  note,
  tone = 'plain',
}: {
  label: ReactNode;
  value: ReactNode;
  note?: ReactNode;
  tone?: 'plain' | 'good' | 'watch' | 'bad';
}) {
  return (
    <div className="min-w-0">
      <p className="text-small text-mid">{label}</p>
      <p className="mt-0.5 font-mono-tabular text-title font-semibold text-ink">{value}</p>
      {note ? (
        <p
          className={cn(
            'mt-0.5 text-small',
            tone === 'plain' && 'text-muted',
            tone === 'good' && 'text-positive',
            tone === 'watch' && 'text-status-alert',
            tone === 'bad' && 'text-status-blocked',
          )}
        >
          {note}
        </p>
      ) : null}
    </div>
  );
}

/** Label on the left, value on the right, one per line. */
export function FactList({
  items,
  className,
}: {
  items: ReadonlyArray<{ label: ReactNode; value: ReactNode }>;
  className?: string;
}) {
  return (
    <dl className={cn('divide-y divide-line', className)}>
      {items.map((it, i) => (
        <div key={i} className="flex items-baseline justify-between gap-6 py-2">
          <dt className="min-w-0 text-body text-mid">{it.label}</dt>
          <dd className="text-right font-mono-tabular text-body font-semibold text-ink">{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** For "nothing here". Say what would appear and, when there is one, the next step. */
export function EmptyNote({
  title,
  body,
  action,
}: {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="px-1 py-8">
      <p className="text-body font-semibold text-ink">{title}</p>
      {body ? <p className="mt-1 max-w-[60ch] text-body text-mid">{body}</p> : null}
      {action ? <div className="mt-3">{action}</div> : null}
    </div>
  );
}

/** For "this did not load". Never show an empty list in its place. */
export function LoadError({ what, detail, onRetry }: { what: string; detail?: string | null; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-3 border-y border-line py-4">
      <div className="min-w-0">
        <p className="text-body font-semibold text-ink">{what} could not be loaded</p>
        {detail ? <p className="mt-0.5 text-small text-mid">{detail}</p> : null}
      </div>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="ledger-btn-secondary">
          Try again
        </button>
      ) : null}
    </div>
  );
}

/** Placeholder with the same size as the content it stands for, so nothing jumps when data arrives. */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn('animate-pulse rounded-md bg-well motion-reduce:animate-none', className)} />;
}

export const linkClass =
  'rounded font-medium text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40';
