import { ChevronLeft, ChevronRight } from 'lucide-react';

interface PaginationBarProps {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  itemLabel?: string;
  singularLabel?: string;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange?: (nextSize: number) => void;
}

function singularizeLabel(label: string): string {
  if (label === 'people') return 'person';
  if (label.endsWith('ies')) return `${label.slice(0, -3)}y`;
  if (label.endsWith('s') && !label.endsWith('ss')) return label.slice(0, -1);
  return label;
}

export function PaginationBar({
  page,
  pageSize,
  total,
  totalPages,
  itemLabel = 'records',
  singularLabel,
  onPageChange,
  onPageSizeChange,
}: PaginationBarProps) {
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  const displayLabel = total === 1 ? (singularLabel ?? singularizeLabel(itemLabel)) : itemLabel;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-b-[inherit] border-t border-line bg-card px-4 py-2.5 text-small text-mid">
      <span className="font-mono-tabular">
        Showing <strong className="font-semibold text-ink">{from.toLocaleString('en-US')}</strong>–
        <strong className="font-semibold text-ink">{to.toLocaleString('en-US')}</strong> of{' '}
        <strong className="font-semibold text-ink">{total.toLocaleString('en-US')}</strong>{' '}
        {displayLabel}
      </span>

      <div className="flex items-center gap-3">
        {onPageSizeChange ? (
          <label className="flex items-center gap-1.5 text-small text-muted">
            <span>Rows</span>
            <select
              aria-label="Rows per page"
              value={pageSize}
              onChange={(e) => onPageSizeChange(Number(e.target.value))}
              className="h-10 rounded-[9px] border border-line bg-card px-2.5 font-mono-tabular text-small text-ink transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 sm:h-[30px]"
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
            className="ledger-btn-secondary ledger-btn-sm max-sm:min-w-10"
          >
            <ChevronLeft className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span className="max-sm:sr-only">Previous</span>
          </button>
          <span className="px-2 font-mono-tabular text-small whitespace-nowrap text-mid">
            {page} / {Math.max(1, totalPages)}
          </span>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => onPageChange(Math.min(totalPages, page + 1))}
            aria-label="Next page"
            className="ledger-btn-secondary ledger-btn-sm max-sm:min-w-10"
          >
            <span className="max-sm:sr-only">Next</span>
            <ChevronRight className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>
  );
}
