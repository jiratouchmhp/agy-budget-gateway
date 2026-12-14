import { useEffect, useRef, useState } from 'react';
import type { HierarchyTreeResponse, PaginatedUsersResponse, ScopeType } from '@agy/shared';
import { Building2, Search, User, Users, X } from 'lucide-react';
import { getHierarchy, getPaginatedUsers } from '../api/client';
import { formatCurrency } from '../utils/format';

interface CommandSearchModalProps {
  open: boolean;
  onClose: () => void;
  onSelectScope: (scopeType: ScopeType, scopeId: string) => void;
  onJumpSection: (section: 'overview' | 'usage' | 'budgets' | 'gateway' | 'access') => void;
}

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
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    setQuery('');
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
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
  }, [open, onClose]);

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

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const bus = (tree?.organizations ?? [])
    .flatMap((o) => o.businessUnits)
    .filter((b) => !q || b.name.toLowerCase().includes(q) || (b.costCenter ?? '').toLowerCase().includes(q))
    .slice(0, 4);
  const teams = (tree?.organizations ?? [])
    .flatMap((o) =>
      o.businessUnits.flatMap((b) => b.teams.map((t) => ({ ...t, buName: b.name }))),
    )
    .filter((t) => !q || t.name.toLowerCase().includes(q) || t.buName.toLowerCase().includes(q))
    .slice(0, 5);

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
            placeholder="Jump to engineer, team, business unit, or workspace…"
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-muted focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close search"
            className="rounded-md p-1 text-muted hover:bg-well hover:text-ink"
          >
            <X className="size-4" strokeWidth={1.75} />
          </button>
        </div>

        <div className="max-h-[62vh] space-y-4 overflow-y-auto p-3">
          {/* Engineers (Async server search) */}
          <div>
            <div className="flex items-center justify-between px-2.5 pb-1 text-[11px] font-medium text-muted">
              <span>Engineers</span>
              <span className="font-mono-tabular">
                {searching ? 'Searching…' : `${totalUsers.toLocaleString('en-US')} total`}
              </span>
            </div>
            {users.length === 0 && !searching ? (
              <p className="px-2.5 py-2 text-[12.5px] text-muted">No matching engineers</p>
            ) : (
              <ul className="space-y-0.5">
                {users.map((u) => (
                  <li key={u.userId}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectScope('user', u.userId);
                        onClose();
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-well"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <User className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] font-medium text-ink">
                            {u.displayName}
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
                ))}
              </ul>
            )}
          </div>

          {teams.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Teams</p>
              <ul className="space-y-0.5">
                {teams.map((t) => (
                  <li key={t.teamId}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectScope('team', t.teamId);
                        onClose();
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-well"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Users className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] font-medium text-ink">
                            {t.name}
                          </span>
                          <span className="block truncate text-[11px] text-muted">
                            {t.buName} · {t.userCount.toLocaleString('en-US')} members
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 font-mono-tabular text-[12px] font-medium text-mid">
                        {formatCurrency(t.monthlySpendUsd, 0)} / {formatCurrency(t.effectiveLimitUsd, 0)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {bus.length > 0 ? (
            <div>
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Business Units</p>
              <ul className="space-y-0.5">
                {bus.map((b) => (
                  <li key={b.buId}>
                    <button
                      type="button"
                      onClick={() => {
                        onSelectScope('bu', b.buId);
                        onClose();
                      }}
                      className="flex w-full items-center justify-between gap-3 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-well"
                    >
                      <span className="flex min-w-0 items-center gap-2.5">
                        <Building2 className="size-4 shrink-0 text-muted" strokeWidth={1.75} />
                        <span className="min-w-0">
                          <span className="block truncate text-[13px] font-medium text-ink">
                            {b.name}
                          </span>
                          <span className="block truncate text-[11px] text-muted">
                            {b.teamCount} teams · {b.userCount.toLocaleString('en-US')} users
                          </span>
                        </span>
                      </span>
                      <span className="shrink-0 font-mono-tabular text-[12px] font-medium text-mid">
                        {formatCurrency(b.monthlySpendUsd, 0)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {!q ? (
            <div className="border-t border-line pt-2.5">
              <p className="px-2.5 pb-1 text-[11px] font-medium text-muted">Workspaces</p>
              <div className="flex flex-wrap gap-1.5 px-2">
                {(
                  [
                    ['overview', 'Overview'],
                    ['usage', 'Usage & FinOps'],
                    ['budgets', 'Budgets & People'],
                    ['gateway', 'Gateway & Models'],
                    ['access', 'Access & Audit'],
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => {
                      onJumpSection(id);
                      onClose();
                    }}
                    className="rounded-lg border border-line bg-paper px-2.5 py-1 text-[12px] font-medium text-mid transition-colors hover:bg-well hover:text-ink"
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
