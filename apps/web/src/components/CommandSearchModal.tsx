import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  HierarchyTreeResponse,
  PaginatedUsersResponse,
  ScopeType,
  UserStatus,
} from '@agy/shared';
import { Building2, Search, User, Users, X } from 'lucide-react';
import { getHierarchy, getPaginatedUsers } from '../api/client';
import { formatCurrency, formatSpendPrecise, pluralize } from '../utils/format';

interface CommandSearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelectScope: (scopeType: ScopeType, scopeId: string) => void;
  onJumpSection: (section: 'dashboard' | 'budgets' | 'gateway' | 'access') => void;
}

const USER_STATUS_SORT_ORDER: Record<UserStatus, number> = {
  active: 0,
  suspended: 1,
  offboarded: 2,
};

const WORKSPACE_SHORTCUTS = [
  ['dashboard', 'Dashboard & ROI'],
  ['budgets', 'Budgets & People'],
  ['gateway', 'Gateway & Models'],
  ['access', 'Access & Audit'],
] as const;

/**
 * Global ⌘K quick jump modal engineered for 1,000–50,000+ users.
 * Queries /api/v1/hierarchy?includeUsers=false for Org/BU/Teams and debounced
 * /api/v1/users?q=... for engineers.
 */
export function CommandSearchModal({
  open,
  onClose,
  onSelectScope,
  onJumpSection,
}: CommandSearchModalProps) {
  const [query, setQuery] = useState('');
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [users, setUsers] = useState<PaginatedUsersResponse['items']>([]);
  const [totalUsers, setTotalUsers] = useState(0);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    setQuery('');
    setActiveIndex(0);
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    getHierarchy({ includeUsers: false })
      .then((h) => setTree(h))
      .catch(() => {});
    return () => {
      window.clearTimeout(t);
      previouslyFocused?.focus?.();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      getPaginatedUsers({
        q: query.trim() || undefined,
        sortBy: 'spend_desc',
        page: 1,
        pageSize: 8,
      })
        .then((res) => {
          if (!active) return;
          setUsers(res.items);
          setTotalUsers(res.total);
        })
        .catch(() => {
          if (active) setUsers([]);
        })
        .finally(() => {
          if (active) setSearching(false);
        });
    }, 160);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, query]);

  const q = query.trim().toLowerCase();

  const sortedUsers = useMemo(
    () =>
      [...users].sort(
        (a, b) =>
          (USER_STATUS_SORT_ORDER[a.userStatus] ?? 9) -
          (USER_STATUS_SORT_ORDER[b.userStatus] ?? 9),
      ),
    [users],
  );

  const bus = useMemo(
    () =>
      (tree?.organizations ?? [])
        .flatMap((o) => o.businessUnits)
        .filter(
          (b) =>
            !q ||
            b.name.toLowerCase().includes(q) ||
            (b.costCenter ?? '').toLowerCase().includes(q),
        )
        .slice(0, 4),
    [tree, q],
  );

  const teams = useMemo(
    () =>
      (tree?.organizations ?? [])
        .flatMap((o) =>
          o.businessUnits.flatMap((b) => b.teams.map((t) => ({ ...t, buName: b.name }))),
        )
        .filter(
          (t) =>
            !q ||
            t.name.toLowerCase().includes(q) ||
            t.buName.toLowerCase().includes(q),
        )
        .slice(0, 5),
    [tree, q],
  );

  const navActions = useMemo(() => {
    const actions: Array<() => void> = [];
    for (const u of sortedUsers) {
      actions.push(() => {
        onSelectScope('user', u.userId);
        onClose();
      });
    }
    for (const t of teams) {
      actions.push(() => {
        onSelectScope('team', t.teamId);
        onClose();
      });
    }
    for (const b of bus) {
      actions.push(() => {
        onSelectScope('bu', b.buId);
        onClose();
      });
    }
    if (!q) {
      for (const [id] of WORKSPACE_SHORTCUTS) {
        actions.push(() => {
          onJumpSection(id);
          onClose();
        });
      }
    }
    return actions;
  }, [sortedUsers, teams, bus, q, onSelectScope, onJumpSection, onClose]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, sortedUsers.length, teams.length, bus.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'ArrowDown' && navActions.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = (prev + 1) % navActions.length;
          itemRefs.current[next]?.scrollIntoView({ block: 'nearest' });
          return next;
        });
        return;
      }
      if (e.key === 'ArrowUp' && navActions.length > 0) {
        e.preventDefault();
        setActiveIndex((prev) => {
          const next = (prev - 1 + navActions.length) % navActions.length;
          itemRefs.current[next]?.scrollIntoView({ block: 'nearest' });
          return next;
        });
        return;
      }
      if (
        e.key === 'Enter' &&
        navActions.length > 0 &&
        document.activeElement === inputRef.current
      ) {
        const clamped = Math.min(Math.max(activeIndex, 0), navActions.length - 1);
        const action = navActions[clamped];
        if (action) {
          e.preventDefault();
          action();
        }
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((el) => el.offsetParent !== null);
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, navActions, activeIndex]);

  if (!open) return null;

  const teamOffset = sortedUsers.length;
  const buOffset = teamOffset + teams.length;
  const workspaceOffset = buOffset + bus.length;
  itemRefs.current.length = navActions.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Quick search"
      className="fixed inset-0 z-50 flex items-start justify-center bg-ink/25 px-4 pt-[12vh] backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl overflow-hidden rounded-2xl border border-line bg-card shadow-[0_24px_60px_-12px_rgb(2_6_23/0.24)]"
      >
        <div className="flex items-center gap-3 border-b border-line px-4 py-3">
          <Search className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search engineers, teams, business units, or workspaces"
            placeholder="Jump to engineer, team, business unit, or workspace…"
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="rounded-md p-1 text-muted hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="max-h-[62vh] space-y-4 overflow-y-auto p-3">
          {/* Engineers (Async server search, active prioritized) */}
          <div>
            <div className="flex items-center justify-between px-2.5 pb-1 text-[11px] font-medium text-muted">
              <span>Engineers</span>
              <span className="font-mono-tabular">
                {searching ? 'Searching…' : `${totalUsers.toLocaleString('en-US')} total`}
              </span>
            </div>
            {sortedUsers.length === 0 && !searching ? (
              <p className="px-2.5 py-2 text-[12.5px] text-muted">No matching engineers</p>
            ) : (
              <ul className="space-y-0.5">
                {sortedUsers.map((u, idx) => {
                  const isSelected = activeIndex === idx;
                  return (
                    <li key={u.userId}>
                      <button
                        ref={(el) => {
                          itemRefs.current[idx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setActiveIndex(idx)}
                        onClick={() => {
                          onSelectScope('user', u.userId);
                          onClose();
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                          isSelected ? 'bg-accent-subtle/80' : 'hover:bg-well'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <User className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                          <span className="min-w-0">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className={`truncate text-[13px] font-medium ${
                                  u.userStatus === 'active' ? 'text-ink' : 'text-mid'
                                }`}
                              >
                                {u.displayName}
                              </span>
                              {u.userStatus === 'suspended' ? (
                                <span className="inline-flex shrink-0 items-center rounded border border-status-alert-border bg-status-alert-bg/80 px-1.5 py-0.5 text-[10px] font-medium leading-none text-status-alert">
                                  Suspended
                                </span>
                              ) : u.userStatus === 'offboarded' ? (
                                <span className="inline-flex shrink-0 items-center rounded border border-status-blocked-border bg-status-blocked-bg/70 px-1.5 py-0.5 text-[10px] font-medium leading-none text-status-blocked">
                                  Offboarded
                                </span>
                              ) : null}
                            </span>
                            <span className="block truncate font-mono-tabular text-[11px] text-muted">
                              {u.email} · {u.teamName}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-[12px] font-medium text-mid">
                          {formatCurrency(u.monthlySpendUsd, 2)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {teams.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Teams</p>
              <ul className="space-y-0.5">
                {teams.map((t, idx) => {
                  const navIdx = teamOffset + idx;
                  const isSelected = activeIndex === navIdx;
                  return (
                    <li key={t.teamId}>
                      <button
                        ref={(el) => {
                          itemRefs.current[navIdx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setActiveIndex(navIdx)}
                        onClick={() => {
                          onSelectScope('team', t.teamId);
                          onClose();
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                          isSelected ? 'bg-accent-subtle/80' : 'hover:bg-well'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <Users className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {t.name}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              {t.buName} · {t.userCount.toLocaleString('en-US')}{' '}
                              {t.userCount === 1 ? 'member' : 'members'}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-[12px] font-medium text-mid">
                          {formatSpendPrecise(t.monthlySpendUsd)} /{' '}
                          {formatCurrency(t.effectiveLimitUsd, 0)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {bus.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Business Units</p>
              <ul className="space-y-0.5">
                {bus.map((b, idx) => {
                  const navIdx = buOffset + idx;
                  const isSelected = activeIndex === navIdx;
                  return (
                    <li key={b.buId}>
                      <button
                        ref={(el) => {
                          itemRefs.current[navIdx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setActiveIndex(navIdx)}
                        onClick={() => {
                          onSelectScope('bu', b.buId);
                          onClose();
                        }}
                        className={`flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                          isSelected ? 'bg-accent-subtle/80' : 'hover:bg-well'
                        }`}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <Building2 className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {b.name}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              {pluralize(b.teamCount, 'team')} ·{' '}
                              {b.userCount.toLocaleString('en-US')}{' '}
                              {b.userCount === 1 ? 'user' : 'users'}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-[12px] font-medium text-mid">
                          {formatSpendPrecise(b.monthlySpendUsd)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {!q ? (
            <div className="border-t border-line pt-2.5">
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Workspaces</p>
              <div className="flex flex-wrap gap-1.5 px-2">
                {WORKSPACE_SHORTCUTS.map(([id, label], idx) => {
                  const navIdx = workspaceOffset + idx;
                  const isSelected = activeIndex === navIdx;
                  return (
                    <button
                      key={id}
                      ref={(el) => {
                        itemRefs.current[navIdx] = el;
                      }}
                      type="button"
                      onMouseEnter={() => setActiveIndex(navIdx)}
                      onClick={() => {
                        onJumpSection(id);
                        onClose();
                      }}
                      className={`rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40 ${
                        isSelected
                          ? 'border-accent-border bg-accent-subtle text-ink'
                          : 'border-line bg-paper text-mid hover:bg-well hover:text-ink'
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line bg-paper/70 px-4 py-2 text-[11px] text-muted">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                ↑↓
              </kbd>
              <span>Navigate</span>
            </span>
            <span aria-hidden="true" className="text-line-strong">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                ↵
              </kbd>
              <span>Open</span>
            </span>
            <span aria-hidden="true" className="text-line-strong">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                Esc
              </kbd>
              <span>Close</span>
            </span>
          </div>
          {!searching && totalUsers > sortedUsers.length ? (
            <span className="shrink-0 font-mono-tabular text-[10.5px] text-muted">
              Top {sortedUsers.length} of {totalUsers.toLocaleString('en-US')}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
