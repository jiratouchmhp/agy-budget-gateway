import { useRef, type KeyboardEvent } from 'react';
import type { InboxItem } from '@agy/shared';
import type { RequestInboxItem } from '../../api/inbox';
import { cn } from '../../utils/cn';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { SearchBox } from '../ui/SearchBox';
import type { Tone } from '../ui/tones';
import { formatMoney } from '../viz';
import { CategoryTile } from './kinds';

export interface InboxListProps {
  items: readonly InboxItem[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  searchQuery: string;
  onSearchChange: (next: string) => void;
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

function getRowTitle(item: InboxItem): string {
  if (item.kind === 'request' && item.scopeName) {
    return item.scopeName;
  }
  return item.title;
}

function getAmountPill(item: InboxItem): string | null {
  if (item.kind !== 'request' || item.amountUsd === null) return null;
  const isDaily = item.targetPeriod === 'daily' || (item.scopeType === 'user' && item.targetPeriod !== 'monthly');
  if (isDaily) return `+${formatMoney(item.amountUsd)}/day`;
  return `+${formatMoney(item.amountUsd)} pool`;
}

function getStatusChip(item: InboxItem): { label: string; tone: Tone } | null {
  if (item.kind === 'request') {
    const canApprove = item.actions.includes('approve');
    if (item.selfAdminOverride && canApprove) {
      return { label: 'Own request · Can approve', tone: 'blue' };
    }
    if (canApprove) {
      return { label: 'Ready to approve', tone: 'good' };
    }
    if (item.canWithdraw) {
      return { label: 'Own request', tone: 'plain' };
    }
    const lowerNote = (item.note ?? '').toLowerCase();
    if (lowerNote.includes('organization admin') || lowerNote.includes('org admin')) {
      return { label: 'Org admin needed', tone: 'warn' };
    }
    if (lowerNote.includes('business unit')) {
      return { label: 'Unit admin needed', tone: 'warn' };
    }
    return { label: 'View only', tone: 'plain' };
  }
  if (item.urgent) {
    return { label: 'Urgent', tone: 'bad' };
  }
  return null;
}

export function InboxList({
  items,
  selectedId,
  onSelect,
  searchQuery,
  onSearchChange,
  page,
  totalPages,
  total,
  onPageChange,
}: InboxListProps) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const isSearching = searchQuery.trim().length > 0;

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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="shrink-0 border-b border-line px-2 pt-1.5 pb-2.5">
        <SearchBox
          value={searchQuery}
          onChange={onSearchChange}
          label="Search pending inbox items"
          placeholder="Search people, teams, or alerts…"
          testId="inbox-queue-search"
          className="w-full sm:w-full"
        />
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-0.5 py-1">
        {items.length === 0 ? (
          <EmptyArt
            size="sm"
            scene={isSearching ? 'search' : 'done'}
            title={isSearching ? 'No matching items' : 'No remaining items in this filter'}
            detail={isSearching ? 'Try a different name, team, or alert keyword.' : undefined}
            action={
              isSearching ? (
                <button
                  type="button"
                  onClick={() => onSearchChange('')}
                  className="ledger-btn-secondary ledger-btn-sm"
                >
                  Clear search
                </button>
              ) : undefined
            }
          />
        ) : (
          <ul aria-label="Pending items" className="divide-y divide-line">
            {items.map((item, idx) => {
              const isSelected = item.id === selectedId;
              const age = formatCompactAge(item.openedAt);
              const rowTitle = getRowTitle(item);
              const amountPill = getAmountPill(item);
              const statusChip = getStatusChip(item);
              const requesterCount =
                item.kind === 'request' ? ((item as RequestInboxItem).requesterCount ?? 1) : 1;
              return (
                <li key={item.id} className="py-1">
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
                      'flex w-full items-start gap-3 rounded-xl px-2.5 py-2.5 text-left transition-colors focus-visible:-outline-offset-2',
                      isSelected
                        ? 'bg-accent-subtle ring-1 ring-inset ring-accent-border'
                        : 'hover:bg-row-hover',
                    )}
                  >
                    <div className="pt-0.5">
                      <CategoryTile item={item} size="sm" />
                    </div>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-baseline justify-between gap-2">
                        <span title={item.title} className="truncate text-body font-semibold text-ink">
                          {rowTitle}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5 text-caption text-muted">
                          {item.urgent && item.kind === 'request' ? (
                            <span
                              aria-label="Urgent"
                              title="Limit reached"
                              className="size-2 rounded-full bg-bad-fill"
                            />
                          ) : null}
                          {age ? <span className="font-mono-tabular whitespace-nowrap">{age}</span> : null}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate text-small text-mid">{item.detail}</span>
                      {amountPill || statusChip || requesterCount > 1 || item.count > 1 ? (
                        <span className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {amountPill ? (
                            <span className="inline-flex h-[22px] items-center rounded-md border border-line bg-card px-1.5 font-mono-tabular text-caption font-semibold text-ink">
                              {amountPill}
                            </span>
                          ) : null}
                          {requesterCount > 1 ? (
                            <Chip tone="blue">
                              <span data-testid="inbox-requester-count">
                                {requesterCount} people asked
                              </span>
                            </Chip>
                          ) : null}
                          {statusChip ? <Chip tone={statusChip.tone}>{statusChip.label}</Chip> : null}
                          {item.count > 1 && !(item.kind === 'request' && requesterCount > 1) ? (
                            <span className="font-mono-tabular text-caption text-muted">
                              {item.count.toLocaleString('en-US')} events
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {totalPages > 1 || isSearching ? (
        <div className="shrink-0 flex items-center justify-between gap-3 border-t border-line px-2 pt-2.5 pb-1.5">
          <p className="font-mono-tabular text-caption text-muted">
            {isSearching
              ? `${items.length.toLocaleString('en-US')} match${items.length === 1 ? '' : 'es'}`
              : `Page ${page} / ${totalPages} · ${total.toLocaleString('en-US')} open`}
          </p>
          {!isSearching && totalPages > 1 ? (
            <div className="flex items-center gap-1.5">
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
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
