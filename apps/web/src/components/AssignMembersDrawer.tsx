import { useEffect, useMemo, useRef, useState } from 'react';
import type { PaginatedUsersResponse, TeamNode, UserRole } from '@agy/shared';
import { Loader2, Search, UserPlus, Users, X } from 'lucide-react';
import { bulkAssignUsers, getPaginatedUsers } from '../api/client';
import { cn } from '../utils/cn';
import { formatRoleLabel, pluralize } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';

export interface AssignMembersTarget {
  team: TeamNode;
  buName: string;
}

interface AssignMembersDrawerProps {
  target: AssignMembersTarget | null;
  isOrgAdmin: boolean;
  isBuAdmin?: boolean;
  currentBuId?: string | null;
  onClose: () => void;
  onAssigned: () => void;
}

type DirectoryUser = PaginatedUsersResponse['items'][number];

export function AssignMembersDrawer({
  target,
  isOrgAdmin,
  isBuAdmin = false,
  currentBuId = null,
  onClose,
  onAssigned,
}: AssignMembersDrawerProps) {
  const { pushToast } = useToast();
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [results, setResults] = useState<DirectoryUser[]>([]);
  const [totalMatches, setTotalMatches] = useState(0);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Preserve selection across server search queries for 1,000+ user directories
  const [selectedUsers, setSelectedUsers] = useState<Map<string, DirectoryUser>>(
    () => new Map(),
  );
  const [selectedRole, setSelectedRole] = useState<UserRole | ''>('');
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Reset state whenever drawer opens for a new team
  useEffect(() => {
    if (!target) return;
    setSearchInput('');
    setDebouncedQuery('');
    setResults([]);
    setTotalMatches(0);
    setFetchError(null);
    setSelectedUsers(new Map());
    setSelectedRole('');
    setSaving(false);
    setSubmitError(null);
  }, [target]);

  // 250ms debounce for server-side directory search
  useEffect(() => {
    if (!target) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, target]);

  // Query GET /api/v1/users (max 20 rows per query — scales cleanly to 50,000+ users)
  useEffect(() => {
    if (!target) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setFetchError(null);

    getPaginatedUsers(
      {
        q: debouncedQuery || undefined,
        buId: isBuAdmin && currentBuId ? currentBuId : undefined,
        userStatus: 'active',
        page: 1,
        pageSize: 20,
      },
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return;
        setResults(res.items);
        setTotalMatches(res.total);
      })
      .catch((err) => {
        if ((err as Error)?.name === 'AbortError' || controller.signal.aborted) return;
        setResults([]);
        setTotalMatches(0);
        setFetchError(err instanceof Error ? err.message : 'Unable to search engineers');
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [target, debouncedQuery, isBuAdmin, currentBuId]);

  const selectedCount = selectedUsers.size;
  const selectedList = useMemo(() => Array.from(selectedUsers.values()), [selectedUsers]);

  function toggleUser(user: DirectoryUser) {
    setSelectedUsers((prev) => {
      const next = new Map(prev);
      if (next.has(user.userId)) {
        next.delete(user.userId);
      } else {
        next.set(user.userId, user);
      }
      return next;
    });
  }

  async function handleAssign() {
    if (!target || selectedCount === 0) return;
    setSubmitError(null);
    setSaving(true);
    try {
      const res = await bulkAssignUsers({
        userIds: Array.from(selectedUsers.keys()),
        targetTeamId: target.team.teamId,
        ...(selectedRole ? { targetRole: selectedRole } : {}),
      });
      if (res.skippedCount > 0 && res.updatedCount === 0) {
        setSubmitError(
          res.skippedReasons[0]?.reason ?? 'Selected engineers could not be assigned.',
        );
        return;
      }
      pushToast({
        variant: res.skippedCount > 0 ? 'warning' : 'success',
        title: `Assigned ${pluralize(res.updatedCount, 'engineer')} to ${target.team.name}`,
        description:
          res.skippedCount > 0
            ? `${pluralize(res.skippedCount, 'engineer')} skipped (${res.skippedReasons[0]?.reason ?? 'restricted'}).`
            : selectedRole
              ? `Updated role to ${formatRoleLabel(selectedRole)} and synced Redis caps.`
              : 'Updated team membership and synced Redis caps.',
      });
      onAssigned();
      onClose();
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to assign engineers');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Assign Engineers to ${target.team.name}` : 'Assign Engineers'}
      subtitle={
        target
          ? `${target.buName} · Currently ${pluralize(target.team.userCount, 'member')}`
          : undefined
      }
      testId="assign-members-drawer"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="ledger-btn-secondary"
          >
            Cancel
          </button>
          <button
            type="button"
            data-testid="assign-members-submit-btn"
            disabled={saving || selectedCount === 0 || !target}
            onClick={() => void handleAssign()}
            className="ledger-btn-primary"
          >
            {saving ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={2} />
            ) : (
              <UserPlus className="size-3.5" strokeWidth={1.75} />
            )}
            {saving
              ? 'Assigning…'
              : `Assign ${pluralize(selectedCount, 'engineer')} to ${target?.team.name ?? 'Team'}`}
          </button>
        </>
      }
    >
      {target ? (
        <div className="space-y-4">
          {submitError ? (
            <div
              role="alert"
              data-testid="assign-members-error"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-xs text-status-blocked"
            >
              {submitError}
            </div>
          ) : null}

          {/* Server-Backed Search Input */}
          <div>
            <label htmlFor="assign-members-search" className="ledger-label">
              Search Active Engineers
            </label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-2.5 left-3 size-3.5 text-muted"
                strokeWidth={1.75}
              />
              <input
                id="assign-members-search"
                data-testid="assign-members-search-input"
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search by name, email, or current team…"
                className="preline-search-soft pr-8 pl-9"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  aria-label="Clear search"
                  className="absolute top-2.5 right-2.5 text-muted transition-colors hover:text-ink"
                >
                  <X className="size-3.5" strokeWidth={1.75} />
                </button>
              ) : null}
            </div>
            <p className="ledger-hint">
              Server-side directory search (up to 20 matches per query). Selection persists across
              searches.
            </p>
          </div>

          {/* Selected Engineers Chips Strip */}
          {selectedCount > 0 ? (
            <div className="rounded-xl border border-accent-border bg-accent-subtle/40 px-3.5 py-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-tabular text-[11.5px] font-semibold text-ink">
                  {pluralize(selectedCount, 'engineer')} selected
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedUsers(new Map())}
                  className="text-[11px] font-medium text-plot hover:underline"
                >
                  Clear all
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {selectedList.slice(0, 8).map((u) => (
                  <span
                    key={u.userId}
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-card px-2 py-0.5 text-[11px] font-medium text-ink"
                  >
                    <span className="max-w-[140px] truncate">{u.displayName}</span>
                    <button
                      type="button"
                      onClick={() => toggleUser(u)}
                      aria-label={`Remove ${u.displayName}`}
                      className="text-muted hover:text-ink"
                    >
                      <X className="size-3" strokeWidth={2} />
                    </button>
                  </span>
                ))}
                {selectedList.length > 8 ? (
                  <span className="inline-flex items-center rounded-full border border-line bg-well px-2 py-0.5 font-mono-tabular text-[11px] text-mid">
                    +{selectedList.length - 8} more
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {/* Optional Role Assignment */}
          <div>
            <label htmlFor="assign-members-role" className="ledger-label">
              Also set role
            </label>
            <select
              id="assign-members-role"
              data-testid="assign-members-role-select"
              value={selectedRole}
              onChange={(e) => setSelectedRole(e.target.value as UserRole | '')}
              disabled={saving}
              className="ledger-input"
            >
              <option value="">Keep existing role</option>
              <option value="developer">Developer</option>
              <option value="team_manager">Team Manager</option>
              <option value="finops_viewer">FinOps Viewer</option>
              <option value="bu_admin">BU Admin</option>
              {isOrgAdmin ? <option value="org_admin">Org Admin</option> : null}
            </select>
          </div>

          {/* Matching Engineers List */}
          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="flex items-center justify-between border-b border-line bg-paper px-3.5 py-2 text-[11px] font-medium text-muted">
              <span className="inline-flex items-center gap-1.5 uppercase tracking-wider">
                <Users className="size-3" strokeWidth={1.75} />
                Matching Active Engineers
              </span>
              <span className="font-mono-tabular">
                {loading
                  ? 'Searching…'
                  : `${results.length} of ${totalMatches.toLocaleString('en-US')}`}
              </span>
            </div>

            {fetchError ? (
              <div className="px-4 py-6 text-center text-xs text-status-blocked">{fetchError}</div>
            ) : loading && results.length === 0 ? (
              <div className="flex items-center justify-center gap-2 px-4 py-8 text-xs text-muted">
                <Loader2 className="size-3.5 animate-spin text-plot" strokeWidth={2} />
                Searching directory…
              </div>
            ) : results.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-muted">
                No active engineers matched your search.
              </div>
            ) : (
              <ul
                data-testid="assign-members-results"
                className="max-h-[340px] divide-y divide-line overflow-y-auto"
              >
                {results.map((u) => {
                  const alreadyInTeam = u.teamId === target.team.teamId;
                  const restrictedForBuAdmin = isBuAdmin && u.role === 'org_admin';
                  const disabled = alreadyInTeam || restrictedForBuAdmin;
                  const checked = selectedUsers.has(u.userId);

                  return (
                    <li key={u.userId}>
                      <label
                        className={cn(
                          'flex items-start gap-3 px-3.5 py-2.5 transition-colors',
                          disabled
                            ? 'cursor-not-allowed bg-paper/50 opacity-65'
                            : checked
                              ? 'cursor-pointer bg-accent-subtle/40'
                              : 'cursor-pointer hover:bg-surface-hover',
                        )}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleUser(u)}
                          aria-label={`Select ${u.displayName}`}
                          className="mt-1 size-4 shrink-0 rounded border-line accent-plot disabled:cursor-not-allowed"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="truncate text-[13px] font-medium text-ink">
                              {u.displayName}
                            </span>
                            {alreadyInTeam ? (
                              <span className="rounded-full border border-line bg-well px-2 py-0.5 text-[10.5px] font-medium text-muted">
                                Already in team
                              </span>
                            ) : restrictedForBuAdmin ? (
                              <span className="rounded-full border border-line bg-well px-2 py-0.5 text-[10.5px] font-medium text-muted">
                                Org Admin
                              </span>
                            ) : (
                              <span className="rounded-full border border-line bg-paper px-2 py-0.5 text-[10.5px] font-medium text-mid">
                                {formatRoleLabel(u.role)}
                              </span>
                            )}
                          </div>
                          <p className="truncate font-mono-tabular text-[11px] text-muted">
                            {u.email}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5">
                            <span className="inline-flex max-w-full truncate rounded border border-line bg-paper px-1.5 py-0.5 text-[10.5px] text-mid">
                              {u.teamName} · {u.buName}
                            </span>
                            {alreadyInTeam ? (
                              <span className="rounded border border-line bg-paper px-1.5 py-0.5 text-[10.5px] text-muted">
                                {formatRoleLabel(u.role)}
                              </span>
                            ) : null}
                          </div>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}

            {totalMatches > results.length ? (
              <div className="border-t border-line bg-paper/60 px-3.5 py-2 text-[11px] text-muted">
                Showing first {results.length} of {totalMatches.toLocaleString('en-US')} matches —
                refine your search to find specific engineers.
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}
