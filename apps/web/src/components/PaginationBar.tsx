import { ChevronLeft, ChevronRight } from 'lucide-react';

interface PaginationBarProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  itemLabel?: string;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
}

export function PaginationBar({
  page,
  pageSize,
  total,
  totalPages,
  itemLabel = 'records',
  onPageChange,
  onPageSizeChange,
}: PaginationBarProps) {
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-card px-5 py-3 text-small text-mid">
      <span className="font-mono-tabular">
        Showing <strong className="font-semibold text-ink">{from.toLocaleString('en-US')}</strong>–
        <strong className="font-semibold text-ink">{to.toLocaleString('en-US')}</strong> of{' '}
        <strong className="font-semibold text-ink">{total.toLocaleString('en-US')}</strong>{' '}
        {itemLabel}
      </span>

      <div className="flex items-center gap-3">
        {onPageSizeChange ? (
          <label className="flex items-center gap-1.5 text-small text-muted">
            <span>Rows</span>
            <select
              aria-label="Rows per page"
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className="h-10 sm:h-8 rounded-lg border border-line bg-card px-2 font-mono-tabular text-small text-ink focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </label>
        ) : null}

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => onPageChange(Math.max(1, page - 1))}
            aria-label="Previous page"
            className="inline-flex h-10 sm:h-8 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-small font-medium text-ink transition-colors hover:bg-well focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ChevronLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            Previous
          </button>
          <span className="px-2 font-mono-tabular text-small text-mid">
            {page} / {Math.max(1, totalPages)}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            aria-label="Next page"
            className="inline-flex h-10 sm:h-8 items-center gap-1 rounded-lg border border-line bg-card px-2.5 text-small font-medium text-ink transition-colors hover:bg-well focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 disabled:cursor-not-allowed disabled:opacity-45"
          >
            Next
            <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
