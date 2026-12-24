import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type ThHTMLAttributes } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { cn } from '../../utils/cn';
import { useColorVersion } from './colors';

/**
 * The frame every table sits in: rounded corners, a tinted header, and rows that light up under the pointer.
 * The header stays in view while a long page scrolls. On narrow screens the table scrolls sideways instead.
 * Children are plain `<thead>` with `Th`, and `<tbody>`.
 */
export function Table({
  label,
  minWidth,
  children,
  footer,
  bare = false,
  testId,
  className,
}: {
  /** What the table lists, for screen readers. */
  label: string;
  /** Pixels below which the table scrolls sideways. */
  minWidth?: number;
  children: ReactNode;
  /** `PaginationBar`, for lists paged by the server. */
  footer?: ReactNode;
  /** Without its own frame, for a table inside `Card flush`. */
  bare?: boolean;
  testId?: string;
  className?: string;
}) {
  useColorVersion();
  const ref = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(false);

  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    // A box that scrolls sideways would also trap the sticky header, so it only scrolls when it has to.
    const measure = () => {
      const table = box.querySelector('table');
      setFits(!table || table.offsetWidth <= box.clientWidth + 1);
    };
    measure();
    const watcher = new ResizeObserver(measure);
    watcher.observe(box);
    const table = box.querySelector('table');
    if (table) watcher.observe(table);
    return () => watcher.disconnect();
  }, []);

  return (
    <div
      className={cn(
        bare ? 'rounded-b-[15px]' : 'rounded-2xl border border-line bg-card shadow-[var(--elevation-card)]',
        className,
      )}
    >
      <div
        ref={ref}
        role={fits ? undefined : 'region'}
        aria-label={fits ? undefined : label}
        tabIndex={fits ? undefined : 0}
        style={{ '--table-top': fits ? 'var(--page-bar-height, 0px)' : '0px' } as CSSProperties}
        className={cn(
          bare ? 'border-t border-line' : 'rounded-t-[15px]',
          !footer && 'rounded-b-[15px]',
          fits ? 'overflow-clip max-sm:overflow-x-auto' : 'overflow-x-auto',
        )}
      >
        <table data-testid={testId} aria-label={label} style={minWidth ? { minWidth } : undefined} className="data-table">
          {children}
        </table>
      </div>
      {footer}
    </div>
  );
}

/** A column heading. With `onSort` it is a button that shows and changes the order. */
export function Th({
  align = 'left',
  sorted,
  onSort,
  children,
  className,
  ...rest
}: Omit<ThHTMLAttributes<HTMLTableCellElement>, 'align'> & {
  align?: 'left' | 'right' | 'center';
  sorted?: 'asc' | 'desc' | null;
  onSort?: () => void;
}) {
  const Arrow = sorted === 'asc' ? ArrowUp : ArrowDown;
  return (
    <th
      scope="col"
      aria-sort={onSort ? (sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none') : undefined}
      {...rest}
      className={cn('ledger-th', align === 'right' && 'text-right', align === 'center' && 'text-center', className)}
    >
      {onSort ? (
        <button
          type="button"
          onClick={onSort}
          className={cn(
            'group -mx-1.5 -my-1 inline-flex items-center gap-1 rounded-md px-1.5 py-1 transition-colors hover:bg-line/70 hover:text-ink max-sm:-my-2.5 max-sm:min-h-10',
            sorted && 'text-ink',
          )}
        >
          {children}
          <Arrow
            aria-hidden="true"
            strokeWidth={2}
            className={cn('size-3 transition-opacity', sorted ? 'opacity-100' : 'opacity-0 group-hover:opacity-60 group-focus-visible:opacity-60')}
          />
        </button>
      ) : (
        children
      )}
    </th>
  );
}
