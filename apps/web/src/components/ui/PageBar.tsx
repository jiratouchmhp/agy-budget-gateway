import { createContext, useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '../../utils/cn';
import { ScopePickers } from './ScopeBar';

/**
 * The place at the top of the page area where the bar goes. `undefined` outside the console, where the bar is
 * drawn in place, and `null` until the place exists.
 */
export const PageBarSlot = createContext<HTMLElement | null | undefined>(undefined);

/**
 * The bar at the top of every page: the title (the page's only `h1`), whose data and which period, and the page's
 * actions. It stays in view while the page scrolls. At most one action is a primary button.
 */
export function PageBar({
  title,
  scope = 'none',
  scopeLabel,
  note,
  actions,
}: {
  title: ReactNode;
  /** `months` for pages about a billing month, `all` for pages that also accept other ranges, `none` for no pickers. */
  scope?: 'months' | 'all' | 'none';
  /** The person's name once the page has loaded it. The address only carries an id. */
  scopeLabel?: string;
  /** A short quiet remark, for example when the data was read. */
  note?: ReactNode;
  actions?: ReactNode;
}) {
  const slot = useContext(PageBarSlot);
  if (slot === null) return null;
  const bar = (
    <header data-page-bar="" className="relative border-b border-line">
      {/* The blur sits on its own layer: on the bar itself it would trap dialogs opened from the actions. */}
      <div aria-hidden="true" className="absolute inset-0 -z-10 bg-paper/90 backdrop-blur-[10px]" />
      <div className="mx-auto flex max-w-[1360px] flex-wrap items-center gap-x-2.5 gap-y-2 px-4 py-2.5 sm:px-7 lg:h-[58px] lg:flex-nowrap lg:py-0">
        <h1 className="mr-auto min-w-0 truncate py-1.5 text-title font-semibold tracking-[-0.02em] text-secondary-ink">
          {title}
        </h1>
        {note ? <span className="shrink-0 text-caption text-muted">{note}</span> : null}
        {scope === 'none' ? null : (
          <div className="order-last flex w-full min-w-0 flex-wrap items-center gap-2 sm:order-none sm:w-auto lg:flex-nowrap">
            <ScopePickers periods={scope} scopeLabel={scopeLabel} align="right" />
          </div>
        )}
        {actions ? <div className={cn('flex max-w-full min-w-0 flex-wrap items-center gap-2 lg:shrink-0')}>{actions}</div> : null}
      </div>
    </header>
  );
  return slot ? createPortal(bar, slot) : bar;
}
