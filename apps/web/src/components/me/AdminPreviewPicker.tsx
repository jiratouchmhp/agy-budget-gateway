import { useEffect, useRef, useState } from 'react';
import type { PaginatedUsersResponse } from '@agy/shared';
import { Check, ChevronDown, Loader2, Search, X } from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import type { PortalCopy } from '../../i18n/portalCopy';

export interface AdminPreviewPickerProps {
  selectedUserId: string;
  selectedDisplayName: string;
  selectedEmail: string;
  excludeOrgAdmins: boolean;
  initialUsers: PaginatedUsersResponse['items'];
  copy: PortalCopy;
  onSelect: (user: PaginatedUsersResponse['items'][number]) => void;
}

/**
 * Async person switcher for admins previewing `/me` across 1,000+ person organizations.
 * Queries `GET /api/v1/users?q=...&userStatus=active&page=1&pageSize=20` with 250ms debounce.
 */
export function AdminPreviewPicker({
  selectedUserId,
  selectedDisplayName,
  selectedEmail,
  excludeOrgAdmins,
  initialUsers,
  copy,
  onSelect,
}: AdminPreviewPickerProps) {
  const tp = copy.portal;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PaginatedUsersResponse['items']>(initialUsers);
  const [total, setTotal] = useState<number>(initialUsers.length);
  const [searching, setSearching] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open && !query) {
      setResults(initialUsers);
    }
  }, [initialUsers, open, query]);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onMouseDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers(
        {
          q: query.trim() || undefined,
          userStatus: 'active',
          page: 1,
          pageSize: 20,
          sortBy: 'spend_desc',
        },
        { signal: controller.signal },
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          const items = excludeOrgAdmins
            ? res.items.filter((item) => item.role !== 'org_admin')
            : res.items;
          setResults(items);
          setTotal(excludeOrgAdmins ? items.length : res.total);
        })
        .catch(() => {
          if (!controller.signal.aborted) setResults([]);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, query, excludeOrgAdmins]);

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        id="admin-portal-preview-select"
        data-testid="admin-portal-preview-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={tp.adminPreviewAria}
        onClick={() => setOpen((v) => !v)}
        className="flex min-h-10 sm:min-h-0 sm:h-9 w-full max-w-[320px] items-center justify-between gap-2 rounded-lg border border-line bg-card px-3 text-left text-small text-ink shadow-[var(--shadow-ledger)] transition-colors hover:border-line-strong focus:border-plot focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <Search className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
          <span className="truncate font-medium text-ink" title={`${selectedDisplayName} (${selectedEmail})`}>
            {selectedDisplayName}
          </span>
        </span>
        <ChevronDown className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label={tp.adminPreviewAria}
          data-testid="admin-portal-preview-popover"
          className="absolute right-0 top-full z-40 mt-1.5 w-[320px] max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-2.5 shadow-[var(--shadow-popover)]"
        >
          <div className="relative">
            <Search
              className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              data-testid="admin-portal-preview-search"
              aria-label={tp.adminPreviewSearchPlaceholder}
              placeholder={tp.adminPreviewSearchPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="ledger-input py-1.5 pr-7 pl-8 text-small"
            />
            {query ? (
              <button
                type="button"
                aria-label={copy.common.clearSearch}
                onClick={() => setQuery('')}
                className="absolute top-2 right-2 rounded p-0.5 text-muted hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div role="listbox" aria-label={tp.adminPreviewAria} className="mt-2 max-h-64 overflow-y-auto">
            {searching ? (
              <div className="flex items-center justify-center gap-2 py-6 text-small text-muted">
                <Loader2 className="size-3.5 animate-spin text-plot" aria-hidden="true" />
                <span>{tp.adminPreviewSearching}</span>
              </div>
            ) : results.length === 0 ? (
              <p className="py-6 text-center text-small text-muted">{tp.adminPreviewNoResults}</p>
            ) : (
              <ul className="space-y-0.5">
                {results.map((item) => {
                  const isSelected = item.userId === selectedUserId;
                  return (
                    <li key={item.userId}>
                      <button
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`admin-preview-option-${item.userId}`}
                        onClick={() => {
                          onSelect(item);
                          setOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors ${
                          isSelected ? 'bg-accent-subtle text-ink' : 'hover:bg-well/70'
                        }`}
                      >
                        <div className="min-w-0">
                          <p className="truncate text-small font-medium text-ink" title={item.displayName}>
                            {item.displayName}
                          </p>
                          <p
                            className="truncate font-mono-tabular text-caption text-muted"
                            title={`${item.email} · ${item.teamName}`}
                          >
                            {item.email} · {item.teamName}
                          </p>
                        </div>
                        {isSelected ? (
                          <Check className="size-3.5 shrink-0 text-plot" strokeWidth={2} aria-hidden="true" />
                        ) : null}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {!searching && total > results.length ? (
            <p className="mt-1.5 border-t border-line px-2 pt-1.5 text-caption text-muted">
              {tp.adminPreviewShowingPrefix} {results.length} {tp.adminPreviewShowingOf}{' '}
              {total.toLocaleString('en-US')} {tp.adminPreviewShowingSuffix}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
