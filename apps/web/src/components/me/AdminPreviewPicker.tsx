import { useEffect, useRef, useState } from 'react';
import type { PaginatedUsersResponse } from '@agy/shared';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { getPaginatedUsers } from '../../api/client';
import type { PortalCopy } from '../../i18n/portalCopy';
import { cn } from '../../utils/cn';
import { Face } from '../ui/Face';
import { Skeleton } from '../ui/Page';
import { Popover } from '../ui/Popover';

export interface AdminPreviewPickerProps {
  selectedUserId: string;
  selectedDisplayName: string;
  selectedEmail: string;
  excludeOrgAdmins: boolean;
  initialUsers: PaginatedUsersResponse['items'];
  copy: PortalCopy;
  onSelect: (user: PaginatedUsersResponse['items'][number]) => void;
}

/** Lets an admin look at My usage of someone else. The server searches, because there can be thousands of people. */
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
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open && !query) {
      setResults(initialUsers);
    }
  }, [initialUsers, open, query]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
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
    <>
      <button
        ref={buttonRef}
        type="button"
        id="admin-portal-preview-select"
        data-testid="admin-portal-preview-select"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${tp.adminPreviewAria}: ${selectedDisplayName}`}
        title={`${selectedDisplayName} (${selectedEmail})`}
        onClick={() => setOpen((v) => !v)}
        className="ledger-btn-secondary max-w-full pl-1.5 sm:max-w-[240px]"
      >
        <Face name={selectedDisplayName || selectedEmail} size={24} />
        <span className="truncate">{selectedDisplayName}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
      </button>

      {open ? (
        <Popover
          anchor={buttonRef}
          align="right"
          role="dialog"
          aria-label={tp.adminPreviewAria}
          data-testid="admin-portal-preview-popover"
          onClose={(returnFocus) => {
            setOpen(false);
            if (returnFocus) buttonRef.current?.focus();
          }}
          className="w-[340px] max-w-[calc(100vw-1.25rem)] p-2.5"
        >
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted" strokeWidth={1.75} aria-hidden="true" />
            <input
              ref={inputRef}
              type="text"
              data-testid="admin-portal-preview-search"
              aria-label={tp.adminPreviewSearchPlaceholder}
              placeholder={tp.adminPreviewSearchPlaceholder}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="ledger-input pr-9 pl-9"
            />
            {query ? (
              <button
                type="button"
                aria-label={copy.common.clearSearch}
                onClick={() => setQuery('')}
                className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded-lg text-muted hover:bg-well hover:text-ink"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div role="listbox" aria-label={tp.adminPreviewAria} aria-busy={searching} className="mt-2 h-72 space-y-0.5 overflow-y-auto">
            {searching ? (
              <>
                <span className="sr-only">{tp.adminPreviewSearching}</span>
                {[0, 1, 2, 3, 4].map((i) => (
                  <Skeleton key={i} className="h-[52px] w-full" />
                ))}
              </>
            ) : results.length === 0 ? (
              <p className="py-10 text-center text-small text-muted">{tp.adminPreviewNoResults}</p>
            ) : (
              results.map((item) => {
                const isSelected = item.userId === selectedUserId;
                return (
                  <button
                    key={item.userId}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    data-testid={`admin-preview-option-${item.userId}`}
                    onClick={() => {
                      onSelect(item);
                      setOpen(false);
                    }}
                    className={cn(
                      'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
                      isSelected ? 'bg-accent-subtle' : 'hover:bg-row-hover',
                    )}
                  >
                    <Face name={item.displayName || item.email} size={30} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-small font-medium text-ink" title={item.displayName}>
                        {item.displayName}
                      </span>
                      <span className="block truncate text-caption text-muted" title={`${item.email} · ${item.teamName}`}>
                        {item.teamName} · {item.email}
                      </span>
                    </span>
                    {isSelected ? <Check className="size-4 shrink-0 text-plot" strokeWidth={2} aria-hidden="true" /> : null}
                  </button>
                );
              })
            )}
          </div>

          {!searching && total > results.length ? (
            <p className="mt-1.5 border-t border-line px-2 pt-2 text-caption text-muted">
              {tp.adminPreviewShowingPrefix} {results.length} {tp.adminPreviewShowingOf} {total.toLocaleString('en-US')} {tp.adminPreviewShowingSuffix}
            </p>
          ) : null}
        </Popover>
      ) : null}
    </>
  );
}
