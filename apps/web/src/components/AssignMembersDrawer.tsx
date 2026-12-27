import { useEffect, useMemo, useRef, useState } from 'react';
import type { PaginatedUsersResponse, TeamNode, UserRole } from '@agy/shared';
import { Search, X } from 'lucide-react';
import { addUserMembership, bulkAssignUsers, getPaginatedUsers } from '../api/client';
import { cn } from '../utils/cn';
import { formatRoleLabel, pluralize } from '../utils/format';
import { SlideOverDrawer } from './SlideOverDrawer';
import { useToast } from './ToastProvider';
import { Face } from './ui/Face';
import { Segmented } from './ui/KpiTabs';

export interface AssignMembersTarget {
  team: TeamNode;
  buName: string;
  initialMode?: 'primary' | 'secondary';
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
type AssignMode = 'primary' | 'secondary';

export function AssignMembersDrawer({
  target,
  isOrgAdmin,
  isBuAdmin = false,
  currentBuId = null,
  onClose,
  onAssigned,
}: AssignMembersDrawerProps) {
  const { pushToast } = useToast();
  const [mode, setMode] = useState<AssignMode>('primary');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [results, setResults] = useState<DirectoryUser[]>([]);
  const [totalMatches, setTotalMatches] = useState(0);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);

  // Preserve selection across server search queries for large directories
  const [selectedUsers, setSelectedUsers] = useState<Map<string, DirectoryUser>>(
    () => new Map(),
  );
  const [selectedRole, setSelectedRole] = useState<UserRole | ''>('');
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!target) return;
    setMode(target.initialMode ?? 'primary');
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

  useEffect(() => {
    if (!target) return;
    const timer = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput, target]);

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
        setFetchError(err instanceof Error ? err.message : 'Could not search people. Try again.');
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

  function handleModeChange(next: AssignMode) {
    if (next === mode) return;
    setMode(next);
    setSelectedUsers(new Map());
    setSubmitError(null);
  }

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
      if (mode === 'secondary') {
        const usersToAdd = Array.from(selectedUsers.values());
        let addedCount = 0;
        const failures: string[] = [];

        const BATCH = 6;
        for (let i = 0; i < usersToAdd.length; i += BATCH) {
          const chunk = usersToAdd.slice(i, i + BATCH);
          const settled = await Promise.allSettled(
            chunk.map((u) =>
              addUserMembership(u.userId, {
                teamId: target.team.teamId,
                membershipType: 'secondary',
              }),
            ),
          );
          settled.forEach((outcome, idx) => {
            if (outcome.status === 'fulfilled') {
              addedCount += 1;
            } else {
              const reason =
                outcome.reason instanceof Error ? outcome.reason.message : 'Could not add membership';
              failures.push(`${chunk[idx].displayName}: ${reason}`);
            }
          });
        }

        if (addedCount === 0) {
          setSubmitError(failures[0] ?? 'Could not add selected people as secondary members.');
          return;
        }

        pushToast({
          variant: failures.length > 0 ? 'warning' : 'success',
          title: `Added ${pluralize(addedCount, 'person', 'people')} as secondary members of ${target.team.name}`,
          description:
            failures.length > 0
              ? `${pluralize(failures.length, 'person', 'people')} could not be added (${failures[0]}).`
              : 'Primary home teams and personal daily/monthly caps remain unchanged.',
        });
        onAssigned();
        onClose();
        return;
      }

      const res = await bulkAssignUsers({
        userIds: Array.from(selectedUsers.keys()),
        targetTeamId: target.team.teamId,
        ...(selectedRole ? { targetRole: selectedRole } : {}),
      });
      if (res.skippedCount > 0 && res.updatedCount === 0) {
        setSubmitError(
          res.skippedReasons[0]?.reason ?? 'The selected people could not be moved to this team.',
        );
        return;
      }
      pushToast({
        variant: res.skippedCount > 0 ? 'warning' : 'success',
        title: `Moved ${pluralize(res.updatedCount, 'person', 'people')} to ${target.team.name}`,
        description:
          res.skippedCount > 0
            ? `${pluralize(res.skippedCount, 'person', 'people')} skipped (${res.skippedReasons[0]?.reason ?? 'restricted'}).`
            : selectedRole
              ? `Role updated to ${formatRoleLabel(selectedRole)}. New team cap applies right away.`
              : 'Primary team membership and budget cap updated right away.',
      });
      onAssigned();
      onClose();
    } catch (err) {
      setSubmitError(
        err instanceof Error
          ? err.message
          : mode === 'secondary'
            ? 'Could not add secondary members. Try again.'
            : 'Could not move selected people. Try again.',
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <SlideOverDrawer
      open={target !== null}
      onClose={onClose}
      title={target ? `Assign members to ${target.team.name}` : 'Assign members'}
      subtitle={
        target
          ? `${target.buName} · ${pluralize(target.team.userCount, 'primary member')}`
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
            {saving
              ? 'Saving…'
              : selectedCount > 0
                ? mode === 'secondary'
                  ? `Add ${pluralize(selectedCount, 'person', 'people')} as secondary`
                  : `Move ${pluralize(selectedCount, 'person', 'people')} to ${target?.team.name ?? 'team'}`
                : mode === 'secondary'
                  ? 'Select people to add'
                  : 'Select people to move'}
          </button>
        </>
      }
    >
      {target ? (
        <div className="space-y-5">
          {submitError ? (
            <div
              role="alert"
              data-testid="assign-members-error"
              className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3.5 py-2.5 text-small text-status-blocked"
            >
              {submitError}
            </div>
          ) : null}

          <div className="space-y-2.5">
            <Segmented<AssignMode>
              label="Membership mode"
              value={mode}
              onChange={handleModeChange}
              options={[
                {
                  id: 'primary',
                  label: 'Move primary team',
                  testId: 'assign-mode-primary',
                },
                {
                  id: 'secondary',
                  label: 'Add as secondary member',
                  testId: 'assign-mode-secondary',
                },
              ]}
            />
            {mode === 'primary' ? (
              <p className="text-body text-mid">
                Selected people move their primary home team to{' '}
                <strong className="font-semibold text-ink">{target.team.name}</strong> and count
                toward its monthly budget and allowance defaults right away.
              </p>
            ) : (
              <p
                data-testid="assign-mode-secondary-hint"
                className="rounded-xl border border-line bg-paper px-3.5 py-2.5 text-small text-mid"
              >
                Selected people keep their primary home team and personal daily/monthly caps, while
                gaining pilot model access and team visibility inside{' '}
                <strong className="font-semibold text-ink">{target.team.name}</strong>.
              </p>
            )}
          </div>

          <div>
            <label htmlFor="assign-members-search" className="ledger-label">
              Search active people
            </label>
            <div className="relative">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted"
                strokeWidth={1.75}
                aria-hidden="true"
              />
              <input
                id="assign-members-search"
                data-testid="assign-members-search-input"
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search by name, email, or current team…"
                className="preline-search-soft pr-9 pl-9"
              />
              {searchInput ? (
                <button
                  type="button"
                  onClick={() => setSearchInput('')}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2 grid size-7 -translate-y-1/2 place-items-center rounded text-muted transition-colors hover:text-ink"
                >
                  <X className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            <p className="ledger-hint">
              Showing up to 20 matches at a time. Selections stay checked while you search.
            </p>
          </div>

          {selectedCount > 0 ? (
            <div className="border-y border-line py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono-tabular text-small font-medium text-ink">
                  {pluralize(selectedCount, 'person', 'people')} selected
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedUsers(new Map())}
                  className="text-small font-medium text-plot hover:underline"
                >
                  Clear selection
                </button>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {selectedList.slice(0, 8).map((u) => (
                  <span
                    key={u.userId}
                    className="inline-flex items-center gap-1 rounded-full border border-line bg-well px-2.5 py-0.5 text-caption font-medium text-ink"
                  >
                    <span className="max-w-[160px] truncate" title={u.displayName}>
                      {u.displayName}
                    </span>
                    <button
                      type="button"
                      onClick={() => toggleUser(u)}
                      aria-label={`Remove ${u.displayName}`}
                      className="text-muted hover:text-ink"
                    >
                      <X className="size-3" strokeWidth={2} aria-hidden="true" />
                    </button>
                  </span>
                ))}
                {selectedList.length > 8 ? (
                  <span className="inline-flex items-center rounded-full border border-line bg-well px-2.5 py-0.5 font-mono-tabular text-caption text-mid">
                    +{selectedList.length - 8} more
                  </span>
                ) : null}
              </div>
            </div>
          ) : null}

          {mode === 'primary' ? (
            <div>
              <label htmlFor="assign-members-role" className="ledger-label">
                Also change role (optional)
              </label>
              <select
                id="assign-members-role"
                data-testid="assign-members-role-select"
                value={selectedRole}
                onChange={(e) => setSelectedRole(e.target.value as UserRole | '')}
                disabled={saving}
                className="ledger-input"
              >
                <option value="">Keep current role</option>
                <option value="developer">Developer</option>
                <option value="team_manager">Team manager</option>
                <option value="finops_viewer">FinOps viewer</option>
                <option value="security_auditor">Security auditor</option>
                <option value="bu_admin">Unit admin</option>
                {isOrgAdmin ? <option value="org_admin">Organization admin</option> : null}
              </select>
            </div>
          ) : null}

          <div className="overflow-hidden rounded-xl border border-line bg-card">
            <div className="flex items-center justify-between border-b border-line bg-paper px-3.5 py-2 text-caption font-medium text-muted">
              <span>Matching active people</span>
              <span className="font-mono-tabular">
                {loading
                  ? 'Searching…'
                  : `${results.length} of ${totalMatches.toLocaleString('en-US')}`}
              </span>
            </div>

            {fetchError ? (
              <div className="px-4 py-6 text-center text-small text-status-blocked">
                {fetchError}
              </div>
            ) : loading && results.length === 0 ? (
              <div className="px-4 py-8 text-center text-small text-muted">Searching…</div>
            ) : results.length === 0 ? (
              <div className="px-4 py-8 text-center text-small text-muted">
                No active people matched your search.
              </div>
            ) : (
              <ul
                data-testid="assign-members-results"
                className="max-h-[340px] divide-y divide-line overflow-y-auto"
              >
                {results.map((u) => {
                  const isPrimaryInTeam = u.teamId === target.team.teamId;
                  const isSecondaryInTeam = Boolean(
                    u.secondaryTeamIds?.includes(target.team.teamId) ||
                      u.memberships?.some(
                        (m) => m.teamId === target.team.teamId && m.membershipType === 'secondary',
                      ),
                  );
                  const restrictedForUnitAdmin =
                    mode === 'primary' && isBuAdmin && u.role === 'org_admin';
                  const disabled =
                    mode === 'primary'
                      ? isPrimaryInTeam || restrictedForUnitAdmin
                      : isPrimaryInTeam || isSecondaryInTeam;
                  const checked = selectedUsers.has(u.userId);

                  const rightNote = isPrimaryInTeam
                    ? 'Primary member'
                    : isSecondaryInTeam
                      ? mode === 'secondary'
                        ? 'Already secondary'
                        : 'Secondary · promote'
                      : restrictedForUnitAdmin
                        ? 'Organization admin'
                        : formatRoleLabel(u.role);

                  return (
                    <li key={u.userId}>
                      <label
                        className={cn(
                          'flex items-start gap-3 px-3.5 py-2.5 transition-colors',
                          disabled
                            ? 'cursor-not-allowed bg-paper/60'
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
                        <Face name={u.displayName} className={disabled ? 'opacity-50' : undefined} />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className={cn(
                                'text-body font-medium',
                                disabled ? 'text-muted' : 'text-ink',
                              )}
                            >
                              {u.displayName}
                            </span>
                            <span className="text-caption text-muted">{rightNote}</span>
                          </div>
                          <p title={u.email} className="truncate text-caption text-muted">
                            {u.email}
                          </p>
                          <p className="mt-0.5 text-caption text-mid">
                            Home: {u.teamName} · {u.buName}
                            {u.secondaryTeamIds && u.secondaryTeamIds.length > 0
                              ? ` · +${pluralize(u.secondaryTeamIds.length, 'secondary team')}`
                              : ''}
                          </p>
                        </div>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}

            {totalMatches > results.length ? (
              <div className="border-t border-line bg-paper/60 px-3.5 py-2 text-caption text-muted">
                Showing the first {results.length} of {totalMatches.toLocaleString('en-US')} people.
                Type a name or email to narrow the list.
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </SlideOverDrawer>
  );
}
