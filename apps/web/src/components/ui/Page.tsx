import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { RotateCw, TriangleAlert } from 'lucide-react';
import { Link } from '../../router';
import { PAGES, type PageId, type PageView, type RouteParams } from '../../routes';
import { cn } from '../../utils/cn';
import { IconTile } from './Chip';
import { EmptyArt } from './EmptyArt';
import { useScrollFade, useSlider } from './motion';
import { useUiWords } from './words';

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
  const { ref, box } = useSlider<HTMLElement>('[aria-current="page"]', `${active}:${views.length}`, `views:${page}`);
  const fade = useScrollFade(ref, `${active}:${views.length}`);
  useEffect(() => {
    const el = ref.current?.querySelector<HTMLElement>('[aria-current="page"]');
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }, [active, views.length, ref]);
  if (views.length < 2) return null;
  return (
    <nav
      ref={ref}
      aria-label={`${PAGES[page].label} views`}
      style={fade}
      className="no-scrollbar relative flex gap-1 overflow-x-auto shadow-[inset_0_-1px_0_var(--line)]"
    >
      {box ? (
        <span
          aria-hidden="true"
          style={{ left: box.left, width: box.width }}
          className="absolute bottom-0 h-0.5 rounded-full bg-plot transition-[left,width] duration-300 ease-smooth"
        />
      ) : null}
      {views.map((v) => {
        const isActive = v.id === active;
        const count = counts?.[v.id];
        return (
          <Link
            key={v.id}
            to={{ page, view: v.id, params }}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              'shrink-0 rounded-lg px-3 pt-2 pb-2.5 text-body font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2 max-sm:inline-flex max-sm:min-h-10 max-sm:items-center',
              isActive ? 'text-plot' : 'text-mid hover:text-ink',
            )}
          >
            {v.label}
            {count !== undefined ? (
              <>
                {' '}
                <span className="ml-1.5 font-mono-tabular text-muted">{count.toLocaleString('en-US')}</span>
              </>
            ) : null}
          </Link>
        );
      })}
    </nav>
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
          <dt className="min-w-0 text-small text-mid">{it.label}</dt>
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
  return <EmptyArt size="sm" scene="list" title={title} detail={body} action={action} />;
}

/** For "this did not load". Never show an empty list in its place. */
export function LoadError({ what, detail, onRetry }: { what: string; detail?: string | null; onRetry?: () => void }) {
  const words = useUiWords();
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-status-blocked-border bg-bad-soft/40 px-4 py-3.5"
    >
      <IconTile icon={TriangleAlert} tone="bad" />
      <div className="min-w-0 flex-1 basis-48">
        <p className="text-body font-semibold text-ink">{words.notLoaded(what)}</p>
        {detail ? <p className="mt-0.5 text-small text-mid">{detail}</p> : null}
      </div>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="ledger-btn-secondary">
          <RotateCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          {words.tryAgain}
        </button>
      ) : null}
    </div>
  );
}

/** Placeholder with the same size as the content it stands for, so nothing jumps when data arrives. */
export function Skeleton({ className, style }: { className?: string; style?: CSSProperties }) {
  return <div aria-hidden="true" style={style} className={cn('animate-pulse rounded-lg bg-well', className)} />;
}

export const linkClass =
  'inline-flex min-h-10 min-w-10 -my-2 items-center rounded px-1 font-medium text-plot underline-offset-2 hover:underline sm:my-0 sm:inline sm:min-h-0 sm:min-w-0 sm:px-0';
