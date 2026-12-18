import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  HierarchyTreeResponse,
  ModelCatalogEntry,
  PaginatedUsersResponse,
  ScopeType,
  UserStatus,
} from '@agy/shared';
import {
  Building2,
  CornerDownLeft,
  Cpu,
  LayoutDashboard,
  Search,
  ShieldCheck,
  User,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { getHierarchy, getModels, getPaginatedUsers } from '../api/client';
import { cn } from '../utils/cn';
import {
  formatCurrency,
  formatModelRate,
  formatProviderLabel,
  formatSpendPrecise,
  formatTierLabel,
  pluralize,
} from '../utils/format';

type SearchTopic = 'all' | 'engineers' | 'teams' | 'models' | 'workspaces';

export interface CommandSearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelectScope: (scopeType: ScopeType, scopeId: string) => void;
  onJumpSection: (section: 'dashboard' | 'budgets' | 'gateway' | 'access') => void;
  onSelectModel?: (modelId: string) => void;
}

const USER_STATUS_SORT_ORDER: Record<UserStatus, number> = {
  active: 0,
  suspended: 1,
  offboarded: 2,
};

const TOPIC_TABS: Array<{ id: SearchTopic; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'engineers', label: 'Engineers' },
  { id: 'teams', label: 'Teams' },
  { id: 'models', label: 'Models' },
  { id: 'workspaces', label: 'Workspaces' },
];

const WORKSPACE_SHORTCUTS: Array<{
  id: 'dashboard' | 'budgets' | 'gateway' | 'access';
  label: string;
  breadcrumb: string;
  keywords: string;
  icon: typeof LayoutDashboard;
}> = [
  {
    id: 'dashboard',
    label: 'Dashboard & FinOps ROI',
    breadcrumb: 'Dashboard › Overview',
    keywords: 'dashboard overview spend roi analytics charts efficiency focus chargeback',
    icon: LayoutDashboard,
  },
  {
    id: 'budgets',
    label: 'Budgets & People Directory',
    breadcrumb: 'Budgets › Structure & People',
    keywords: 'budgets hierarchy org bu teams people directory approvals topups caps',
    icon: Wallet,
  },
  {
    id: 'gateway',
    label: 'Gateway, Models & Settings',
    breadcrumb: 'Gateway › Models & Vault',
    keywords: 'gateway models catalog vault credentials simulator console health settings guardrails',
    icon: Cpu,
  },
  {
    id: 'access',
    label: 'Access, SSO & Audit Traces',
    breadcrumb: 'Access › Identity & Audit',
    keywords: 'access identity sso idp devices keys dpop audit logs traces soc alerts',
    icon: ShieldCheck,
  },
];

/**
 * Preline CMS/Admin Frosted ⌘K Command Palette engineered for 1,000–50,000+ users.
 * Queries `/api/v1/hierarchy?includeUsers=false`, `/api/v1/models`, and debounced
 * server-paginated `/api/v1/users?q=...` live.
 */
export function CommandSearchModal({
  open,
  onClose,
  onSelectScope,
  onJumpSection,
  onSelectModel,
}: CommandSearchModalProps) {
  const [query, setQuery] = useState('');
  const [topic, setTopic] = useState<SearchTopic>('all');
  const [tree, setTree] = useState<HierarchyTreeResponse | null>(null);
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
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
    setTopic('all');
    setActiveIndex(0);
    const t = window.setTimeout(() => inputRef.current?.focus(), 20);
    getHierarchy({ includeUsers: false })
      .then((h) => setTree(h))
      .catch(() => {});
    getModels()
      .then((m) => setModels(m))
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
        .slice(0, topic === 'teams' ? 8 : 4),
    [tree, q, topic],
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
        .slice(0, topic === 'teams' ? 10 : 5),
    [tree, q, topic],
  );

  const filteredModels = useMemo(
    () =>
      models
        .filter(
          (m) =>
            !q ||
            m.displayName.toLowerCase().includes(q) ||
            m.modelId.toLowerCase().includes(q) ||
            m.provider.toLowerCase().includes(q) ||
            m.tier.toLowerCase().includes(q),
        )
        .slice(0, topic === 'models' ? 12 : 4),
    [models, q, topic],
  );

  const filteredWorkspaces = useMemo(
    () =>
      WORKSPACE_SHORTCUTS.filter(
        (w) =>
          !q ||
          w.label.toLowerCase().includes(q) ||
          w.breadcrumb.toLowerCase().includes(q) ||
          w.keywords.includes(q),
      ),
    [q],
  );

  const showEngineers = topic === 'all' || topic === 'engineers';
  const showTeams = topic === 'all' || topic === 'teams';
  const showModels = topic === 'all' || topic === 'models';
  const showWorkspaces = topic === 'all' || topic === 'workspaces';

  const visibleUsers = showEngineers ? sortedUsers : [];
  const visibleTeams = showTeams ? teams : [];
  const visibleBus = showTeams ? bus : [];
  const visibleModels = showModels ? filteredModels : [];
  const visibleWorkspaces = showWorkspaces ? filteredWorkspaces : [];

  const navActions = useMemo(() => {
    const actions: Array<() => void> = [];
    for (const u of visibleUsers) {
      actions.push(() => {
        onSelectScope('user', u.userId);
        onClose();
      });
    }
    for (const t of visibleTeams) {
      actions.push(() => {
        onSelectScope('team', t.teamId);
        onClose();
      });
    }
    for (const b of visibleBus) {
      actions.push(() => {
        onSelectScope('bu', b.buId);
        onClose();
      });
    }
    for (const m of visibleModels) {
      actions.push(() => {
        if (onSelectModel) {
          onSelectModel(m.modelId);
        } else {
          onJumpSection('gateway');
        }
        onClose();
      });
    }
    for (const w of visibleWorkspaces) {
      actions.push(() => {
        onJumpSection(w.id);
        onClose();
      });
    }
    return actions;
  }, [
    visibleUsers,
    visibleTeams,
    visibleBus,
    visibleModels,
    visibleWorkspaces,
    onSelectScope,
    onSelectModel,
    onJumpSection,
    onClose,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [
    query,
    topic,
    visibleUsers.length,
    visibleTeams.length,
    visibleBus.length,
    visibleModels.length,
    visibleWorkspaces.length,
  ]);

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

  const teamOffset = visibleUsers.length;
  const buOffset = teamOffset + visibleTeams.length;
  const modelOffset = buOffset + visibleBus.length;
  const workspaceOffset = modelOffset + visibleModels.length;
  itemRefs.current.length = navActions.length;

  const totalMatches = navActions.length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Global command search"
      data-testid="command-search-modal"
      className="fixed inset-0 z-50 flex items-start justify-center bg-ink/25 px-4 pt-[10vh] backdrop-blur-md dark:bg-black/60"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl overflow-hidden rounded-xl border border-line bg-card shadow-[var(--shadow-floating)]"
      >
        {/* 54px Top Input Bar */}
        <div className="flex h-[54px] items-center gap-3 border-b border-line px-4">
          <Search className="size-4 shrink-0 text-muted" strokeWidth={1.8} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search engineers, teams, models, or jump to a page"
            placeholder="Search engineers, teams, models, or jump to a page…"
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
          />
          {query.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setQuery('');
                inputRef.current?.focus();
              }}
              aria-label="Clear search query"
              className="rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
            >
              Clear
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="grid size-7 shrink-0 place-items-center rounded-lg text-muted transition-colors hover:bg-well hover:text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
          >
            <X className="size-4" strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        {/* Horizontal Topic Filter Pills */}
        <div className="border-b border-line bg-paper/60 px-4 py-2">
          <div
            role="tablist"
            aria-label="Search categories"
            className="flex max-w-full items-center gap-1.5 overflow-x-auto whitespace-nowrap no-scrollbar"
          >
            {TOPIC_TABS.map((t) => {
              const active = topic === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTopic(t.id)}
                  className={cn(
                    'inline-flex shrink-0 items-center rounded-full border px-3 py-1 text-xs font-medium whitespace-nowrap transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                    active
                      ? 'border-plot bg-plot text-white'
                      : 'border-line bg-card text-mid hover:border-line-strong hover:text-ink',
                  )}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Results List */}
        <div className="max-h-[58vh] space-y-4 overflow-y-auto p-3">
          {/* Engineers */}
          {showEngineers ? (
            <div>
              <div className="flex items-center justify-between px-2.5 pb-1.5 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">
                <span>Engineers</span>
                <span className="font-mono-tabular font-medium normal-case">
                  {searching ? 'Searching…' : `${totalUsers.toLocaleString('en-US')} total`}
                </span>
              </div>
              {visibleUsers.length === 0 && !searching ? (
                <p className="px-2.5 py-2 text-xs text-muted">No matching engineers</p>
              ) : (
                <ul className="space-y-0.5">
                  {visibleUsers.map((u, idx) => {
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
                          className={cn(
                            'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                            isSelected ? 'bg-well' : 'hover:bg-well/60',
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span
                              aria-hidden="true"
                              className="grid size-6 shrink-0 place-items-center rounded-md bg-blue-1 text-plot"
                            >
                              <User className="size-3.5" strokeWidth={1.9} />
                            </span>
                            <span className="min-w-0">
                              <span className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className={cn(
                                    'truncate text-[13px] font-medium',
                                    u.userStatus === 'active' ? 'text-ink' : 'text-mid',
                                  )}
                                >
                                  {u.displayName}
                                </span>
                                {u.userStatus === 'suspended' ? (
                                  <span className="inline-flex shrink-0 items-center rounded-full border border-status-alert-border bg-status-alert-bg px-1.5 py-0.5 text-[10px] font-semibold leading-none text-status-alert">
                                    Suspended
                                  </span>
                                ) : u.userStatus === 'offboarded' ? (
                                  <span className="inline-flex shrink-0 items-center rounded-full border border-status-blocked-border bg-status-blocked-bg px-1.5 py-0.5 text-[10px] font-semibold leading-none text-status-blocked">
                                    Offboarded
                                  </span>
                                ) : null}
                              </span>
                              <span className="block truncate text-[11px] text-muted">
                                Budgets › People ·{' '}
                                <span className="font-mono-tabular">{u.email}</span> · {u.teamName}
                              </span>
                            </span>
                          </span>
                          <span className="shrink-0 font-mono-tabular text-xs font-semibold text-mid">
                            {formatCurrency(u.monthlySpendUsd, 2)}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}

          {/* Teams */}
          {showTeams && visibleTeams.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">
                Teams
              </p>
              <ul className="space-y-0.5">
                {visibleTeams.map((t, idx) => {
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
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                          isSelected ? 'bg-well' : 'hover:bg-well/60',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="grid size-6 shrink-0 place-items-center rounded-md bg-well text-mid ring-1 ring-line"
                          >
                            <Users className="size-3.5" strokeWidth={1.85} />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {t.name}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              Budgets › Structure · {t.buName} ·{' '}
                              {t.userCount.toLocaleString('en-US')}{' '}
                              {t.userCount === 1 ? 'member' : 'members'}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-xs font-medium text-mid">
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

          {/* Business Units */}
          {showTeams && visibleBus.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">
                Business Units
              </p>
              <ul className="space-y-0.5">
                {visibleBus.map((b, idx) => {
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
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                          isSelected ? 'bg-well' : 'hover:bg-well/60',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="grid size-6 shrink-0 place-items-center rounded-md bg-well text-mid ring-1 ring-line"
                          >
                            <Building2 className="size-3.5" strokeWidth={1.85} />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {b.name}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              Budgets › Business Units · {pluralize(b.teamCount, 'team')} ·{' '}
                              {b.userCount.toLocaleString('en-US')}{' '}
                              {b.userCount === 1 ? 'user' : 'users'}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-xs font-medium text-mid">
                          {formatSpendPrecise(b.monthlySpendUsd)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {/* Models Catalog */}
          {showModels && visibleModels.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">
                Models
              </p>
              <ul className="space-y-0.5">
                {visibleModels.map((m, idx) => {
                  const navIdx = modelOffset + idx;
                  const isSelected = activeIndex === navIdx;
                  return (
                    <li key={m.modelId}>
                      <button
                        ref={(el) => {
                          itemRefs.current[navIdx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setActiveIndex(navIdx)}
                        onClick={() => {
                          if (onSelectModel) onSelectModel(m.modelId);
                          else onJumpSection('gateway');
                          onClose();
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                          isSelected ? 'bg-well' : 'hover:bg-well/60',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="grid size-6 shrink-0 place-items-center rounded-md bg-accent-subtle text-plot"
                          >
                            <Cpu className="size-3.5" strokeWidth={1.9} />
                          </span>
                          <span className="min-w-0">
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[13px] font-medium text-ink">
                                {m.displayName}
                              </span>
                              {!m.enabled ? (
                                <span className="inline-flex shrink-0 items-center rounded-full border border-line bg-well px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted">
                                  Disabled
                                </span>
                              ) : null}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              Gateway › Models · {formatProviderLabel(m.provider)} ·{' '}
                              {formatTierLabel(m.tier)}
                            </span>
                          </span>
                        </span>
                        <span className="shrink-0 font-mono-tabular text-xs font-medium text-mid">
                          {formatModelRate(m.inputUsdPer1m)}/1M
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {/* Workspaces */}
          {showWorkspaces && visibleWorkspaces.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1.5 text-[11px] font-semibold tracking-[0.04em] text-muted uppercase">
                Workspaces
              </p>
              <ul className="space-y-0.5">
                {visibleWorkspaces.map((w, idx) => {
                  const navIdx = workspaceOffset + idx;
                  const isSelected = activeIndex === navIdx;
                  const Icon = w.icon;
                  return (
                    <li key={w.id}>
                      <button
                        ref={(el) => {
                          itemRefs.current[navIdx] = el;
                        }}
                        type="button"
                        onMouseEnter={() => setActiveIndex(navIdx)}
                        onClick={() => {
                          onJumpSection(w.id);
                          onClose();
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40',
                          isSelected ? 'bg-well' : 'hover:bg-well/60',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-2.5">
                          <span
                            aria-hidden="true"
                            className="grid size-6 shrink-0 place-items-center rounded-md bg-well text-mid ring-1 ring-line"
                          >
                            <Icon className="size-3.5" strokeWidth={1.85} />
                          </span>
                          <span className="min-w-0">
                            <span className="block truncate text-[13px] font-medium text-ink">
                              {w.label}
                            </span>
                            <span className="block truncate text-[11px] text-muted">
                              {w.breadcrumb}
                            </span>
                          </span>
                        </span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted">
                          <span>Jump</span>
                          <CornerDownLeft className="size-3" strokeWidth={1.8} aria-hidden="true" />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          {/* Empty state when specific filter yields zero matches */}
          {!searching && totalMatches === 0 ? (
            <div className="py-10 text-center">
              <p className="text-sm font-medium text-ink">No matching results</p>
              <p className="mt-1 text-xs text-muted">
                Try a different keyword or switch back to the All category.
              </p>
            </div>
          ) : null}
        </div>

        {/* Keyboard Legend Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-line bg-paper/70 px-4 py-2.5 text-[11px] text-muted">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                ↑↓
              </kbd>
              <span>Navigate</span>
            </span>
            <span aria-hidden="true" className="text-line-strong">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                ↵
              </kbd>
              <span>Open</span>
            </span>
            <span aria-hidden="true" className="text-line-strong">
              ·
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-line bg-card px-1.5 py-0.5 font-mono-tabular text-[10px] leading-none text-mid">
                Esc
              </kbd>
              <span>Close</span>
            </span>
          </div>
          {!searching && showEngineers && totalUsers > visibleUsers.length ? (
            <span className="shrink-0 font-mono-tabular text-[10.5px] text-muted">
              Top {visibleUsers.length} of {totalUsers.toLocaleString('en-US')} engineers
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
