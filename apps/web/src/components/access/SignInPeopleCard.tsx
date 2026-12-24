import { useCallback, useEffect, useState } from 'react';
import type { IdpSourceConfig, PaginatedUsersResponse, UserNode, UserStatus } from '@agy/shared';
import { UserCheck } from 'lucide-react';
import { getPaginatedUsers, revokeUser, updateUser } from '../../api/client';
import { Link } from '../../router';
import { formatIdpProviderLabel, formatRoleLabel, pluralize } from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { UserIdentitiesDrawer } from '../identity/UserIdentitiesDrawer';
import { Chip } from '../ui/Chip';
import { Dialog } from '../ui/Dialog';
import { MenuButton } from '../ui/Menu';
import { EmptyNote, LoadError, Skeleton, linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { FilterSelect, FoldCard, PersonCell, SearchField } from './controls';
import type { TeamFlatOption } from './signInData';

export interface SignInPeopleProps {
  sources: IdpSourceConfig[];
  allTeamsFlat: TeamFlatOption[];
  conflictCount: number;
  canManageIdentity: boolean;
  onRefreshAll: () => Promise<void>;
}

/** How each person signs in, and the ones two sources disagree about. Read only when it is opened. */
export function SignInPeopleCard({ sources, allTeamsFlat, conflictCount, canManageIdentity, onRefreshAll }: SignInPeopleProps) {
  const { pushToast } = useToast();
  const [usersSectionOpen, setUsersSectionOpen] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);
  const [usersRes, setUsersRes] = useState<PaginatedUsersResponse | null>(null);
  const [usersLoading, setUsersLoading] = useState(false);
  const [userSearch, setUserSearch] = useState('');
  const [debouncedUserSearch, setDebouncedUserSearch] = useState('');
  const [userStatusFilter, setUserStatusFilter] = useState<'all' | UserStatus>('active');
  const [userSourceFilter, setUserSourceFilter] = useState('');
  const [conflictsOnly, setConflictsOnly] = useState(conflictCount > 0);
  const [userPage, setUserPage] = useState(1);
  const [inspectingUser, setInspectingUser] = useState<UserNode | null>(null);
  const [confirmOffboardUser, setConfirmOffboardUser] = useState<UserNode | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedUserSearch(userSearch.trim());
      setUserPage(1);
    }, 200);
    return () => window.clearTimeout(timer);
  }, [userSearch]);

  const loadUsers = useCallback(async () => {
    setUsersLoading(true);
    try {
      const res = await getPaginatedUsers({
        q: debouncedUserSearch || undefined,
        userStatus: userStatusFilter === 'all' ? undefined : userStatusFilter,
        sourceId: userSourceFilter || undefined,
        hasConflict: conflictsOnly ? true : undefined,
        page: userPage,
        pageSize: 25,
        sortBy: 'spend_desc',
      });
      setUsersRes(res);
      setUsersError(null);
    } catch (err) {
      setUsersError(err instanceof Error ? err.message : 'Try again in a moment.');
    } finally {
      setUsersLoading(false);
    }
  }, [debouncedUserSearch, userStatusFilter, userSourceFilter, conflictsOnly, userPage]);

  useEffect(() => {
    if (!usersSectionOpen) return;
    void loadUsers();
  }, [usersSectionOpen, loadUsers]);

  async function handleConfirmOffboard() {
    if (!confirmOffboardUser) return;
    const user = confirmOffboardUser;
    setBusyUserId(user.userId);
    try {
      const res = await revokeUser(user.userId, {
        reason: 'Offboarded from Identity and access',
        offboard: true,
      });
      setConfirmOffboardUser(null);
      pushToast({
        variant: 'warning',
        title: `Offboarded ${user.displayName}`,
        description: `Revoked ${pluralize(res.revokedKeysCount, 'active key')} immediately.`,
      });
      await Promise.all([onRefreshAll(), loadUsers()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not offboard user',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  async function handleReactivateUser(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({ variant: 'success', title: `Reactivated ${user.displayName}` });
      await Promise.all([onRefreshAll(), loadUsers()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not reactivate user',
        description: err instanceof Error ? err.message : 'Try again in a moment.',
      });
    } finally {
      setBusyUserId(null);
    }
  }

  return (
    <>
      <FoldCard
        testId="disclosure-signin-conflicts"
        icon={UserCheck}
        tone={conflictCount > 0 ? 'warn' : 'blue'}
        title="People and their sign-ins"
        badge={conflictCount > 0 ? <Chip tone="warn">{pluralize(conflictCount, 'conflict')}</Chip> : null}
        finding={conflictCount > 0 ? undefined : 'No conflicts.'}
        open={usersSectionOpen}
        onToggle={setUsersSectionOpen}
      >
        <div className="space-y-4" data-testid="identity-panel-users">
          <div className="flex flex-wrap items-center gap-2">
            <SearchField
              testId="identity-users-search"
              label="Search people by name or email"
              placeholder="Search name or email"
              clearLabel="Clear people search"
              className="w-full sm:w-56"
              value={userSearch}
              onChange={setUserSearch}
            />
            <FilterSelect
              label="Filter people by account status"
              value={userStatusFilter}
              onChange={(next) => {
                setUserStatusFilter(next as 'all' | UserStatus);
                setUserPage(1);
              }}
              options={[
                { value: 'active', label: 'Active' },
                { value: 'suspended', label: 'Suspended' },
                { value: 'offboarded', label: 'Offboarded' },
                { value: 'all', label: 'All statuses' },
              ]}
            />
            {sources.length > 1 ? (
              <FilterSelect
                testId="identity-users-source-filter"
                label="Filter people by sign-in source"
                value={userSourceFilter}
                onChange={(next) => {
                  setUserSourceFilter(next);
                  setUserPage(1);
                }}
                options={[{ value: '', label: 'All sign-in sources' }, ...sources.map((s) => ({ value: s.sourceId, label: s.name }))]}
              />
            ) : null}
            <label className="inline-flex h-10 cursor-pointer items-center gap-2 px-1.5 text-small font-medium text-ink sm:h-9">
              <input
                type="checkbox"
                data-testid="identity-users-conflicts-toggle"
                checked={conflictsOnly}
                onChange={(e) => {
                  setConflictsOnly(e.target.checked);
                  setUserPage(1);
                }}
                className="size-4 accent-plot"
              />
              Conflicts only
            </label>
            <Link
              to={{ page: 'people', params: conflictCount > 0 ? { status: 'conflict' } : undefined }}
              className={`${linkClass} ml-auto text-small`}
            >
              Open in People
            </Link>
          </div>

          {usersError ? (
            <LoadError what="People" detail={usersError} onRetry={() => void loadUsers()} />
          ) : !usersRes ? (
            <Skeleton className="h-64 w-full" />
          ) : usersRes.items.length === 0 ? (
            <EmptyNote
              title={conflictsOnly ? 'No sign-in conflicts' : 'No people match these filters'}
              body={conflictsOnly ? undefined : 'Clear the search or choose another status.'}
            />
          ) : (
            <div>
              <Table
                label="People and their sign-ins"
                minWidth={760}
                footer={
                  usersRes.total > usersRes.pageSize || userPage > 1 ? (
                    <PaginationBar
                      page={usersRes.page}
                      pageSize={usersRes.pageSize}
                      total={usersRes.total}
                      totalPages={usersRes.totalPages}
                      itemLabel="people"
                      onPageChange={setUserPage}
                    />
                  ) : null
                }
              >
                <thead>
                  <tr>
                    <Th>Person</Th>
                    <Th>Team and role</Th>
                    <Th>Signs in with</Th>
                    <Th>Status</Th>
                    <Th align="right">Action</Th>
                  </tr>
                </thead>
                <tbody aria-busy={usersLoading}>
                  {usersRes.items.map((user) => {
                    const linked = user.linkedIdentitiesCount ?? (user.linkedProviders?.length || 1);
                    const busy = busyUserId === user.userId;
                    return (
                      <tr key={user.userId} data-testid={`identity-user-${user.userId}`}>
                        <td className="max-w-[260px]">
                          <PersonCell
                            name={user.displayName}
                            email={user.email}
                            extra={user.identityConflict ? <Chip tone="warn">Conflict</Chip> : null}
                          />
                        </td>
                        <td>
                          <p className="text-ink">{user.teamName}</p>
                          <p className="text-caption text-muted">{formatRoleLabel(user.role)}</p>
                        </td>
                        <td className="text-mid">
                          {formatIdpProviderLabel(user.idpProvider)}
                          {linked > 1 ? ` and ${linked - 1} more` : ''}
                        </td>
                        <td className="whitespace-nowrap">
                          <UserStatusTag status={user.userStatus} />
                        </td>
                        <td className="text-right whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              data-testid={`btn-user-identities-${user.userId}`}
                              onClick={() => setInspectingUser(user)}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              {canManageIdentity && user.identityConflict ? 'Resolve' : 'Sign-ins'}
                            </button>
                            {canManageIdentity ? (
                              <MenuButton
                                label={`Account actions for ${user.displayName}`}
                                icon
                                items={[
                                  user.userStatus === 'active'
                                    ? {
                                        id: 'offboard',
                                        label: 'Offboard and revoke keys',
                                        danger: true,
                                        disabled: busy,
                                        onSelect: () => setConfirmOffboardUser(user),
                                      }
                                    : {
                                        id: 'reactivate',
                                        label: 'Reactivate account',
                                        disabled: busy,
                                        onSelect: () => void handleReactivateUser(user),
                                      },
                                ]}
                              />
                            ) : null}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </Table>
            </div>
          )}
        </div>
      </FoldCard>

      <UserIdentitiesDrawer
        user={inspectingUser}
        sources={sources}
        allTeamsFlat={allTeamsFlat}
        canManageIdentity={canManageIdentity}
        onClose={() => setInspectingUser(null)}
        onChanged={async () => {
          await Promise.all([onRefreshAll(), loadUsers()]);
        }}
      />

      {confirmOffboardUser ? (
        <Dialog
          title={`Offboard ${confirmOffboardUser.displayName}?`}
          busy={busyUserId === confirmOffboardUser.userId}
          onClose={() => setConfirmOffboardUser(null)}
          testId="offboard-user-dialog"
          footer={
            <>
              <button
                type="button"
                disabled={busyUserId === confirmOffboardUser.userId}
                onClick={() => setConfirmOffboardUser(null)}
                className="ledger-btn-secondary"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="identity-confirm-offboard-btn"
                disabled={busyUserId === confirmOffboardUser.userId}
                onClick={() => void handleConfirmOffboard()}
                className="ledger-btn-danger"
              >
                {busyUserId === confirmOffboardUser.userId
                  ? 'Offboarding…'
                  : 'Offboard and revoke keys'}
              </button>
            </>
          }
        >
          <p className="text-body text-mid">
            This marks{' '}
            <strong className="font-semibold text-ink">{confirmOffboardUser.email}</strong> as
            offboarded and immediately revokes{' '}
            {pluralize(confirmOffboardUser.activeKeyCount, 'active key')} and all enrolled
            workstations.
          </p>
        </Dialog>
      ) : null}
    </>
  );
}
