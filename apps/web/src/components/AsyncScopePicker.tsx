import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { HierarchyTreeResponse, PaginatedUsersResponse, ScopeType } from '@agy/shared';
import { Building2, ChevronDown, Search, User, Users, X } from 'lucide-react';
import { getPaginatedUsers } from '../api/client';
import { cn } from '../utils/cn';
import { formatSpendPrecise, pluralize } from '../utils/format';
import { colorFor } from './ui/colors';
import { Face } from './ui/Face';
import { Popover } from './ui/Popover';
import { rememberScopedPerson } from './ui/ScopeBar';

export interface ScopeSelection {
  scopeType: ScopeType;
  scopeId: string;
  label: string;
  user?: PaginatedUsersResponse['items'][number];
}

interface AsyncScopePickerProps {
  tree: HierarchyTreeResponse | null;
  value: ScopeSelection;
  allowedScopeTypes: ScopeType[];
  userTeamId?: string | null;
  onChange: (next: ScopeSelection) => void;
  align?: 'left' | 'right';
  className?: string;
}

const SCOPE_LABELS: Record<ScopeType, string> = {
  org: 'Organization',
  bu: 'Unit',
  team: 'Team',
  user: 'Person',
};

const SCOPE_SHORT_TAGS: Record<ScopeType, string> = {
  org: 'Org',
  bu: 'Unit',
  team: 'Team',
  user: 'Person',
};

const SCOPE_SEARCH_PLACEHOLDERS: Record<ScopeType, string> = {
  org: 'Filter organizations…',
  bu: 'Filter units…',
  team: 'Filter teams…',
  user: 'Search people by name or email…',
};

const SCOPE_LIST_LABELS: Record<ScopeType, string> = {
  org: 'Organizations',
  bu: 'Units',
  team: 'Teams',
  user: 'People',
};

interface PickerOption {
  id: string;
  label: string;
  sub: string;
  aside?: string;
  user?: PaginatedUsersResponse['items'][number];
}

/**
 * Searchable scope picker built to scale cleanly to 60+ teams and 1,200–50,000+ people.
 * Organization, unit, and team options come from the lightweight tree; people are searched
 * asynchronously on the server via GET /api/v1/users?q=...
 */
export function AsyncScopePicker({
  tree,
  value,
  allowedScopeTypes,
  userTeamId = null,
  onChange,
  align = 'left',
  className,
}: AsyncScopePickerProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ScopeType>(value.scopeType);
  const [query, setQuery] = useState('');
  const [highlighted, setHighlighted] = useState(0);
  const [userResults, setUserResults] = useState<PaginatedUsersResponse['items']>([]);
  const [userTotal, setUserTotal] = useState(0);
  const [loadingUsers, setLoadingUsers] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const popoverId = useId();
  const listId = useId();

  useEffect(() => {
    setActiveTab(value.scopeType);
  }, [value.scopeType]);

  function closePopover(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) {
      window.requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(t);
  }, [open]);

  // Debounced async directory search whenever the "Person" tab is open
  useEffect(() => {
    if (!open || activeTab !== 'user') return;
    let active = true;
    setLoadingUsers(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: query.trim() || undefined,
        teamId: userTeamId || undefined,
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 15,
      })
        .then((res) => {
          if (!active) return;
          setUserResults(res.items);
          setUserTotal(res.total);
        })
        .catch(() => {
          if (!active) return;
          setUserResults([]);
          setUserTotal(0);
        })
        .finally(() => {
          if (active) setLoadingUsers(false);
        });
    }, 180);

    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, activeTab, query, userTeamId]);

  const qLower = query.trim().toLowerCase();

  const staticOptions = useMemo<PickerOption[]>(() => {
    if (!tree || activeTab === 'user') return [];
    const items: PickerOption[] = [];
    for (const org of tree.organizations) {
      if (activeTab === 'org') {
        items.push({
          id: org.orgId,
          label: org.name,
          sub: `${pluralize(org.buCount, 'unit')} · ${pluralize(org.userCount, 'person', 'people')}`,
          aside: formatSpendPrecise(org.monthlySpendUsd),
        });
      }
      for (const bu of org.businessUnits) {
        if (activeTab === 'bu') {
          items.push({
            id: bu.buId,
            label: bu.name,
            sub: `${bu.costCenter ? `${bu.costCenter} · ` : ''}${pluralize(bu.teamCount, 'team')} · ${pluralize(bu.userCount, 'person', 'people')}`,
            aside: formatSpendPrecise(bu.monthlySpendUsd),
          });
        }
        if (activeTab === 'team') {
          for (const tm of bu.teams) {
            if (userTeamId && tm.teamId !== userTeamId) continue;
            items.push({
              id: tm.teamId,
              label: tm.name,
              sub: `${bu.name} · ${pluralize(tm.userCount, 'person', 'people')}`,
              aside: formatSpendPrecise(tm.monthlySpendUsd),
            });
          }
        }
      }
    }
    return items;
  }, [tree, activeTab, userTeamId]);

  const options = useMemo<PickerOption[]>(() => {
    if (activeTab === 'user') {
      return userResults.map((u) => ({
        id: u.userId,
        label: u.displayName,
        sub: `${u.email} · ${u.teamName}`,
        aside: formatSpendPrecise(u.monthlySpendUsd),
        user: u,
      }));
    }
    if (!qLower) return staticOptions;
    return staticOptions.filter(
      (o) =>
        o.label.toLowerCase().includes(qLower) ||
        o.sub.toLowerCase().includes(qLower) ||
        o.id.toLowerCase().includes(qLower),
    );
  }, [activeTab, userResults, staticOptions, qLower]);

  const activeIndex = options.length > 0 ? Math.min(highlighted, options.length - 1) : -1;

  useEffect(() => {
    if (!open) return;
    const selectedIdx =
      value.scopeType === activeTab ? options.findIndex((o) => o.id === value.scopeId) : -1;
    setHighlighted(selectedIdx >= 0 ? selectedIdx : 0);
  }, [open, activeTab, query, options, value.scopeType, value.scopeId]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    listRef.current
      ?.querySelector(`[data-option-index="${activeIndex}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIndex]);

  function selectOption(opt: PickerOption | undefined) {
    if (!opt) return;
    if (activeTab === 'user' && opt.user) {
      rememberScopedPerson({
        userId: opt.user.userId,
        displayName: opt.user.displayName,
        email: opt.user.email,
        orgId: opt.user.orgId,
        buId: opt.user.buId,
        buName: opt.user.buName,
        teamId: opt.user.teamId,
        teamName: opt.user.teamName,
      });
    }
    onChange({
      scopeType: activeTab,
      scopeId: opt.id,
      label: opt.label,
      ...(opt.user ? { user: opt.user } : {}),
    });
    closePopover(true);
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (options.length > 0) {
        setHighlighted((activeIndex + 1) % options.length);
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (options.length > 0) {
        setHighlighted((activeIndex - 1 + options.length) % options.length);
      }
    } else if (e.key === 'Enter') {
      if (activeIndex >= 0 && options[activeIndex]) {
        e.preventDefault();
        selectOption(options[activeIndex]);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePopover(true);
    }
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLButtonElement>, idx: number) {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      const nextIdx = (idx + 1) % allowedScopeTypes.length;
      setActiveTab(allowedScopeTypes[nextIdx]);
      setQuery('');
      tabRefs.current[nextIdx]?.focus();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      const prevIdx = (idx - 1 + allowedScopeTypes.length) % allowedScopeTypes.length;
      setActiveTab(allowedScopeTypes[prevIdx]);
      setQuery('');
      tabRefs.current[prevIdx]?.focus();
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      inputRef.current?.focus();
    }
  }

  const ScopeIcon =
    value.scopeType === 'user' ? User : value.scopeType === 'team' ? Users : Building2;

  return (
    <div className={className}>
      <button
        ref={triggerRef}
        type="button"
        id="scope-picker-trigger"
        data-testid="analytics-scope-entity"
        aria-label={`${SCOPE_LABELS[value.scopeType]}: ${value.label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        onClick={() => setOpen((v) => !v)}
        className="ledger-btn-secondary max-w-full"
      >
        <ScopeIcon className="size-3.5 shrink-0 text-muted" strokeWidth={1.75} aria-hidden="true" />
        <span
          data-testid="scope-picker-level-tag"
          className="shrink-0 rounded-md bg-well px-1.5 py-0.5 text-caption font-medium text-mid"
        >
          {SCOPE_SHORT_TAGS[value.scopeType]}
        </span>
        <span className="max-w-[180px] truncate" title={`${SCOPE_LABELS[value.scopeType]}: ${value.label}`}>
          {value.label}
        </span>
        <ChevronDown
          className={cn('size-3.5 shrink-0 text-muted transition-transform duration-200', open && 'rotate-180')}
          strokeWidth={1.75}
          aria-hidden="true"
        />
      </button>

      {open ? (
        <Popover
          anchor={triggerRef}
          align={align}
          onClose={closePopover}
          id={popoverId}
          role="dialog"
          aria-label="Choose scope"
          className="w-[360px] max-w-[calc(100vw-20px)] p-2.5"
        >
          {allowedScopeTypes.length > 1 ? (
            <div
              role="tablist"
              aria-label="Scope level"
              className="flex gap-0.5 rounded-lg bg-well p-0.5"
            >
              {allowedScopeTypes.map((t, idx) => {
                const isActive = activeTab === t;
                return (
                  <button
                    key={t}
                    ref={(el) => {
                      tabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => {
                      setActiveTab(t);
                      setQuery('');
                      inputRef.current?.focus();
                    }}
                    onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    className={cn(
                      'flex-1 rounded-md px-2 py-1.5 text-caption font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                      isActive
                        ? 'bg-card text-ink shadow-[var(--shadow-ledger)]'
                        : 'text-mid hover:text-ink',
                    )}
                  >
                    {SCOPE_LABELS[t]}
                  </button>
                );
              })}
            </div>
          ) : null}

          {allowedScopeTypes.length > 1 ? (
            <p className="mt-1.5 px-1 text-caption text-muted">
              Inspect an organization, unit, team, or any single person.
            </p>
          ) : null}

          <div className={cn('relative', allowedScopeTypes.length > 1 ? 'mt-2' : '')}>
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted"
              strokeWidth={1.75}
              aria-hidden="true"
            />
            <input
              ref={inputRef}
              type="text"
              role="combobox"
              aria-expanded="true"
              aria-autocomplete="list"
              aria-controls={listId}
              aria-activedescendant={activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined}
              aria-label={SCOPE_SEARCH_PLACEHOLDERS[activeTab]}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={SCOPE_SEARCH_PLACEHOLDERS[activeTab]}
              className="min-h-10 sm:min-h-9 w-full rounded-[9px] border border-line bg-paper py-1.5 pr-8 pl-8 text-body text-ink transition-colors placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
                className="absolute top-1/2 right-1.5 grid size-7 -translate-y-1/2 place-items-center rounded text-muted hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
              >
                <X className="size-3.5" aria-hidden="true" />
              </button>
            ) : null}
          </div>

          <div
            ref={listRef}
            id={listId}
            role="listbox"
            aria-label={SCOPE_LIST_LABELS[activeTab]}
            className="mt-2 max-h-72 overflow-y-auto"
          >
            {activeTab === 'user' && loadingUsers ? (
              <p className="px-2.5 py-6 text-center text-small text-muted">Searching directory…</p>
            ) : options.length === 0 ? (
              <p className="px-2.5 py-6 text-center text-small text-muted">
                {activeTab === 'user' ? 'No matching people' : 'No matches found'}
              </p>
            ) : (
              <>
                <div className="space-y-0.5">
                  {options.map((opt, idx) => {
                    const selected = value.scopeType === activeTab && value.scopeId === opt.id;
                    const isHighlighted = idx === activeIndex;
                    return (
                      <div
                        key={opt.id}
                        id={`${listId}-opt-${idx}`}
                        role="option"
                        aria-selected={selected}
                        data-option-index={idx}
                        data-highlighted={isHighlighted ? 'true' : undefined}
                        onMouseMove={() => idx !== activeIndex && setHighlighted(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          selectOption(opt);
                        }}
                        className={cn(
                          'flex cursor-pointer items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors',
                          selected
                            ? 'bg-accent-subtle text-ink'
                            : isHighlighted
                              ? 'bg-well text-ink'
                              : 'hover:bg-well/70',
                        )}
                      >
                        {activeTab === 'user' ? (
                          <Face name={opt.label} size={28} />
                        ) : activeTab === 'org' ? null : (
                          <span
                            aria-hidden="true"
                            style={{ background: colorFor('unit', opt.id) }}
                            className="size-[9px] shrink-0 rounded-[3px]"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-body font-medium text-ink" title={opt.label}>
                            {opt.label}
                          </p>
                          <p className="truncate text-small text-muted" title={opt.sub}>
                            {opt.sub}
                          </p>
                        </div>
                        {opt.aside ? (
                          <span className="shrink-0 font-mono-tabular text-small font-medium text-mid">
                            {opt.aside}
                          </span>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
                {activeTab === 'user' && userTotal > userResults.length ? (
                  <p className="mt-1.5 border-t border-line px-2 pt-1.5 text-caption text-muted">
                    Showing top {userResults.length} of {userTotal.toLocaleString('en-US')} people.
                    Type to narrow it down
                  </p>
                ) : activeTab === 'team' && staticOptions.length > 20 && !qLower ? (
                  <p className="mt-1.5 border-t border-line px-2 pt-1.5 text-caption text-muted">
                    {staticOptions.length.toLocaleString('en-US')} teams. Type to filter
                  </p>
                ) : null}
              </>
            )}
          </div>
        </Popover>
      ) : null}
    </div>
  );
}
