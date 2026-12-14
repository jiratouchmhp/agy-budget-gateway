import { useEffect, useRef, useState } from 'react';
import type { HierarchyTreeResponse, PaginatedUsersResponse, ScopeType } from '@agy/shared';
import { Building2, ChevronDown, Search, User, Users, X } from 'lucide-react';
import { getPaginatedUsers } from '../api/client';
import { cn } from '../utils/cn';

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
  className?: string;
}

/**
 * High-scale searchable scope picker supporting 1,000–50,000+ users without ever rendering
 * large HTML <select> lists. Org/BU/Team options come from the lightweight hierarchy tree,
 * while individual Engineers are searched asynchronously via GET /api/v1/users?q=...
 */
export function AsyncScopePicker({
  tree,
  value,
  allowedScopeTypes,
  userTeamId = null,
  onChange,
  className,
}: AsyncScopePickerProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ScopeType>(value.scopeType);
  const [query, setQuery] = useState('');
  const [userResults, setUserResults] = useState<PaginatedUsersResponse['items']>([]);
  const [userTotal, setUserTotal] = useState(0);
  const [loadingUsers, setLoadingUsers] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setActiveTab(value.scopeType);
  }, [value.scopeType]);

  useEffect(() => {
    if (!open) return;
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    const onDocClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // Debounced async user search whenever the "Engineer" tab is open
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
  const staticOptions: Array<{ id: string; label: string; sub: string }> = [];
  if (tree && activeTab !== 'user') {
    for (const org of tree.organizations) {
      if (activeTab === 'org') {
        staticOptions.push({
          id: org.orgId,
          label: org.name,
          sub: `${org.buCount} business units · ${org.userCount.toLocaleString('en-US')} users`,
        });
      }
      for (const bu of org.businessUnits) {
        if (activeTab === 'bu') {
          staticOptions.push({
            id: bu.buId,
            label: bu.name,
            sub: `${bu.costCenter ? `${bu.costCenter} · ` : ''}${bu.teamCount} teams · ${bu.userCount.toLocaleString('en-US')} users`,
          });
        }
        if (activeTab === 'team') {
          for (const tm of bu.teams) {
            if (userTeamId && tm.teamId !== userTeamId) continue;
            staticOptions.push({
              id: tm.teamId,
              label: tm.name,
              sub: `${bu.name} · ${tm.userCount.toLocaleString('en-US')} members`,
            });
          }
        }
      }
    }
  }

  const filteredStatic = qLower
    ? staticOptions.filter(
        (o) =>
          o.label.toLowerCase().includes(qLower) ||
          o.sub.toLowerCase().includes(qLower) ||
          o.id.toLowerCase().includes(qLower),
      )
    : staticOptions;

  const scopeLabels: Record<ScopeType, string> = {
    org: 'Org',
    bu: 'Unit',
    team: 'Team',
    user: 'Engineer',
  };

  const ScopeIcon =
    value.scopeType === 'user' ? User : value.scopeType === 'team' ? Users : Building2;

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <button
        type="button"
        id="scope-picker-trigger"
        data-testid="analytics-scope-entity"
        onClick={() => setOpen((v) => !v)}
        className="flex h-9 items-center gap-2 rounded-lg border border-line bg-card px-3 text-[13px] font-medium text-ink transition-colors hover:border-border-strong hover:bg-well/40"
      >
        <ScopeIcon className="size-3.5 text-plot" strokeWidth={1.75} />
        <span className="text-[11.5px] font-medium text-muted">
          {scopeLabels[value.scopeType]}:
        </span>
        <span className="max-w-[200px] truncate">{value.label}</span>
        <ChevronDown className="size-3.5 text-muted" strokeWidth={1.75} />
      </button>

      {open ? (
        <div className="absolute left-0 z-40 mt-1.5 w-[340px] max-w-[92vw] rounded-xl border border-line bg-card p-2.5 shadow-[var(--shadow-popover)]">
          {/* Scope Type Segmented Switch (hidden when locked to a single scope type) */}
          {allowedScopeTypes.length > 1 ? (
            <div
              className="grid gap-0.5 rounded-lg bg-well p-0.5"
              style={{ gridTemplateColumns: `repeat(${allowedScopeTypes.length}, minmax(0, 1fr))` }}
            >
              {allowedScopeTypes.map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => {
                    setActiveTab(t);
                    setQuery('');
                  }}
                  className={cn(
                    'rounded-md py-1 text-[11.5px] font-medium transition-colors',
                    activeTab === t
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgb(2_6_23/0.06)]'
                      : 'text-mid hover:text-ink',
                  )}
                >
                  {scopeLabels[t]}
                </button>
              ))}
            </div>
          ) : null}

          {/* Search Box */}
          <div className={cn('relative', allowedScopeTypes.length > 1 ? 'mt-2' : '')}>
            <Search
              className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted"
              strokeWidth={1.75}
            />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                activeTab === 'user'
                  ? 'Search engineers by name or email…'
                  : `Filter ${scopeLabels[activeTab].toLowerCase()}s…`
              }
              className="w-full rounded-lg border border-line bg-paper py-1.5 pr-7 pl-8 text-[12.5px] text-ink placeholder:text-muted focus:border-plot focus:bg-card focus:outline-none"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute top-2 right-2 text-muted hover:text-ink"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          {/* Results List */}
          <div className="mt-2 max-h-64 overflow-y-auto">
            {activeTab === 'user' ? (
              loadingUsers ? (
                <p className="px-2.5 py-6 text-center text-[12px] text-muted">
                  Searching directory…
                </p>
              ) : userResults.length === 0 ? (
                <p className="px-2.5 py-6 text-center text-[12px] text-muted">
                  No matching engineers
                </p>
              ) : (
                <>
                  <ul className="space-y-0.5">
                    {userResults.map((u) => {
                      const selected =
                        value.scopeType === 'user' && value.scopeId === u.userId;
                      return (
                        <li key={u.userId}>
                          <button
                            type="button"
                            onClick={() => {
                              onChange({
                                scopeType: 'user',
                                scopeId: u.userId,
                                label: u.displayName,
                                user: u,
                              });
                              setOpen(false);
                            }}
                            className={cn(
                              'flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors',
                              selected ? 'bg-accent-subtle text-ink' : 'hover:bg-well/70',
                            )}
                          >
                            <div className="min-w-0">
                              <p className="truncate text-[12.5px] font-medium text-ink">
                                {u.displayName}
                              </p>
                              <p className="truncate font-mono-tabular text-[11px] text-muted">
                                {u.email} · {u.teamName}
                              </p>
                            </div>
                            <span className="shrink-0 font-mono-tabular text-[11px] font-medium text-mid">
                              ${u.monthlySpendUsd.toFixed(0)}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {userTotal > userResults.length ? (
                    <p className="mt-1.5 border-t border-line px-2 pt-1.5 text-[11px] text-muted">
                      Showing top {userResults.length} of {userTotal.toLocaleString('en-US')}{' '}
                      engineers — type to narrow
                    </p>
                  ) : null}
                </>
              )
            ) : filteredStatic.length === 0 ? (
              <p className="px-2.5 py-6 text-center text-[12px] text-muted">No matches found</p>
            ) : (
              <ul className="space-y-0.5">
                {filteredStatic.map((opt) => {
                  const selected =
                    value.scopeType === activeTab && value.scopeId === opt.id;
                  return (
                    <li key={opt.id}>
                      <button
                        type="button"
                        onClick={() => {
                          onChange({
                            scopeType: activeTab,
                            scopeId: opt.id,
                            label: opt.label,
                          });
                          setOpen(false);
                        }}
                        className={cn(
                          'flex w-full flex-col rounded-lg px-2.5 py-2 text-left transition-colors',
                          selected ? 'bg-accent-subtle' : 'hover:bg-well/70',
                        )}
                      >
                        <span className="truncate text-[12.5px] font-medium text-ink">
                          {opt.label}
                        </span>
                        <span className="truncate text-[11px] text-muted">{opt.sub}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
