import { useRef, type KeyboardEvent } from 'react';
import type { InboxItem } from '@agy/shared';
import { cn } from '../../utils/cn';

export interface InboxListProps {
  items: readonly InboxItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  page: number;
  totalPages: number;
  total: number;
  onPageChange: (nextPage: number) => void;
}

/** Short relative time matching Inbox list density: "20 min", "1 h", "3 d". */
export function formatCompactAge(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'Now';
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `${mins} min`;
  const hours = Math.round(diffSec / 3600);
  if (hours < 24) return `${hours} h`;
  const days = Math.round(diffSec / 86_400);
  return `${days} d`;
}

export function InboxList({
  items,
  selectedId,
  onSelect,
  page,
  totalPages,
  total,
  onPageChange,
}: InboxListProps) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function handleKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = Math.min(items.length - 1, idx + 1);
      btnRefs.current[next]?.focus();
      if (items[next]) onSelect(items[next].id);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = Math.max(0, idx - 1);
      btnRefs.current[prev]?.focus();
      if (items[prev]) onSelect(items[prev].id);
    } else if (e.key === 'Home') {
      e.preventDefault();
      btnRefs.current[0]?.focus();
      if (items[0]) onSelect(items[0].id);
    } else if (e.key === 'End') {
      e.preventDefault();
      const last = items.length - 1;
      btnRefs.current[last]?.focus();
      if (items[last]) onSelect(items[last].id);
    }
  }

  return (
    <div className="min-w-0">
      <ul
        aria-label="Waiting items"
        className="divide-y divide-line border-b border-line"
      >
        {items.map((item, idx) => {
          const isSelected = item.id === selectedId;
          const age = formatCompactAge(item.openedAt);
          return (
            <li key={item.id}>
              <button
                ref={(el) => {
                  btnRefs.current[idx] = el;
                }}
                type="button"
                aria-current={isSelected ? 'true' : undefined}
                data-testid={`inbox-item-${item.id}`}
                onClick={() => onSelect(item.id)}
                onKeyDown={(e) => handleKeyDown(e, idx)}
                className={cn(
                  'flex w-full items-start justify-between gap-4 px-3.5 py-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-plot/40',
                  isSelected
                    ? 'bg-accent-subtle text-ink'
                    : 'bg-transparent text-ink hover:bg-well/60',
                )}
              >
                <div className="min-w-0 flex-1">
                  <p className="text-body font-semibold text-ink">{item.title}</p>
                  <p className="mt-0.5 text-small text-mid">
                    {item.detail}
                    {item.urgent ? (
                      <span className="ml-2 inline-flex items-center gap-1 text-caption font-medium text-status-blocked">
                        <span
                          aria-hidden="true"
                          className="inline-block size-1.5 rounded-full bg-status-blocked"
                        />
                        Urgent
                      </span>
                    ) : null}
                  </p>
                </div>
                {age ? (
                  <span className="shrink-0 pt-0.5 font-mono-tabular text-small text-muted whitespace-nowrap">
                    {age}
                  </span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ul>

      {totalPages > 1 ? (
        <div className="mt-3 flex items-center justify-between gap-3 px-1">
          <p className="text-small text-muted font-mono-tabular">
            Page {page} of {totalPages} ({total.toLocaleString('en-US')} total)
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
              className="ledger-btn-secondary"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => onPageChange(page + 1)}
              className="ledger-btn-secondary"
            >
              Next
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
