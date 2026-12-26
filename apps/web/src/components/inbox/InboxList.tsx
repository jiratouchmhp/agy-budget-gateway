import { useRef, type KeyboardEvent } from 'react';
import type { InboxItem } from '@agy/shared';
import { cn } from '../../utils/cn';
import { ItemMark } from './kinds';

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
    <div className="flex min-w-0 flex-1 flex-col">
      <ul aria-label="Pending items">
        {items.map((item, idx) => {
          const isSelected = item.id === selectedId;
          const age = formatCompactAge(item.openedAt);
          return (
            <li key={item.id} className="border-line not-last:border-b">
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
                  'my-1 flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left transition-colors focus-visible:-outline-offset-2',
                  isSelected ? 'bg-accent-subtle' : 'hover:bg-row-hover',
                )}
              >
                <ItemMark item={item} />
                <span className="min-w-0 flex-1">
                  <span className="block text-body font-semibold text-ink">{item.title}</span>
                  <span className="block text-small text-mid">{item.detail}</span>
                </span>
                <span className="flex shrink-0 flex-col items-end text-caption text-muted">
                  {age ? <span className="font-mono-tabular whitespace-nowrap">{age}</span> : null}
                  {item.urgent ? (
                    <span className="flex items-center gap-1.5 font-medium text-bad">
                      <span aria-hidden="true" className="size-[7px] rounded-full bg-bad-fill" />
                      Urgent
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {totalPages > 1 ? (
        <div className="mt-auto flex items-center justify-between gap-3 border-t border-line px-2 pt-3 pb-2">
          <p className="text-small text-muted font-mono-tabular">
            {page} / {totalPages} · {total.toLocaleString('en-US')}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => onPageChange(page - 1)}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Previous
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => onPageChange(page + 1)}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              Next
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
