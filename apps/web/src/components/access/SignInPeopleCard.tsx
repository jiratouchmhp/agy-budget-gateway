import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IdpGroupMapping,
  IdpSourceConfig,
  PaginatedUsersResponse,
  UserNode,
  UserStatus,
} from '@agy/shared';
import { UserCheck } from 'lucide-react';
import { getPaginatedUsers, updateUser } from '../../api/client';
import { Link } from '../../router';
import {
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
  pluralize,
} from '../../utils/format';
import { PaginationBar } from '../PaginationBar';
import { UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import { UserIdentitiesDrawer } from '../identity/UserIdentitiesDrawer';
import { OffboardUserModal } from '../people/OffboardUserModal';
import { RehireUserModal } from '../people/RehireUserModal';
import {
  buildOffboardedTooltip,
  formatStatusSourceMeta,
  resolveSecondaryTeams,
} from '../people/offboardingMeta';
import { Chip } from '../ui/Chip';
import { MenuButton } from '../ui/Menu';
import { EmptyNote, LoadError, Skeleton, linkClass } from '../ui/Page';
import { Table, Th } from '../ui/Table';
import { FilterSelect, FoldCard, PersonCell, SearchField } from './controls';
import type { TeamFlatOption } from './signInData';

export interface SignInPeopleProps {
  sources: IdpSourceConfig[];
  mappings?: IdpGroupMapping[];
  allTeamsFlat: TeamFlatOption[];
  conflictCount: number;
  canManageIdentity: boolean;
  onRefreshAll: () => Promise<void>;
}

/** How each person signs in, and the ones two sources disagree about. Read only when it is opened. */
export function SignInPeopleCard({
  sources,
  mappings,
  allTeamsFlat,
  conflictCount,
  canManageIdentity,
  onRefreshAll,
}: SignInPeopleProps) {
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
  const [offboardUser, setOffboardUser] = useState<(UserNode & { teamName?: string }) | null>(null);
  const [rehireUser, setRehireUser] = useState<(UserNode & { buName?: string; teamName?: string }) | null>(null);
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const teamNameById = useMemo(
    () => new Map(allTeamsFlat.map((t) => [t.teamId, t.name])),
    [allTeamsFlat],
  );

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

  async function handleReactivateUser(user: UserNode) {
    setBusyUserId(user.userId);
    try {
      await updateUser(user.userId, { status: 'active' });
      pushToast({
        variant: 'success',
        title: `Restored access for ${user.displayName}`,
        description: 'They can sign in fresh through their IDE extension.',
      });
      setRehireUser(null);
      await Promise.all([onRefreshAll(), loadUsers()]);
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not restore access',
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
        title="User sign-in methods"
        badge={conflictCount > 0 ? <Chip tone="warn">{pluralize(conflictCount, 'conflict')}</Chip> : null}
        finding={conflictCount > 0 ? undefined : 'No conflicts.'}
        open={usersSectionOpen}
        onToggle={setUsersSectionOpen}
      >
        <div className="space-y-4" data-testid="identity-panel-users">
          <div className="flex flex-wrap items-center gap-2">
            <SearchField
              testId="identity-users-search"
              label="Search users by name or email"
              placeholder="Search name or email"
              clearLabel="Clear user search"
              className="w-full sm:w-56"
              value={userSearch}
              onChange={setUserSearch}
            />
            <FilterSelect
              label="Filter users by account status"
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
                label="Filter users by identity provider"
                value={userSourceFilter}
                onChange={(next) => {
                  setUserSourceFilter(next);
                  setUserPage(1);
                }}
                options={[{ value: '', label: 'All identity providers' }, ...sources.map((s) => ({ value: s.sourceId, label: s.name }))]}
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
            <LoadError what="Users" detail={usersError} onRetry={() => void loadUsers()} />
          ) : !usersRes ? (
            <Skeleton className="h-64 w-full" />
          ) : usersRes.items.length === 0 ? (
            <EmptyNote
              title={conflictsOnly ? 'No identity conflicts' : 'No users match these filters'}
              body={conflictsOnly ? undefined : 'Clear the search or choose another status.'}
            />
          ) : (
            <div>
              <Table
                label="User sign-in methods"
                minWidth={760}
                footer={
                  usersRes.total > usersRes.pageSize || userPage > 1 ? (
                    <PaginationBar
                      page={usersRes.page}
                      pageSize={usersRes.pageSize}
                      total={usersRes.total}
                      totalPages={usersRes.totalPages}
                      itemLabel="users"
                      onPageChange={setUserPage}
                    />
                  ) : null
                }
              >
                <thead>
                  <tr>
                    <Th>User</Th>
                    <Th>Team and role</Th>
                    <Th>Identity provider</Th>
                    <Th>Status</Th>
                    <Th align="right">Action</Th>
                  </tr>
                </thead>
                <tbody aria-busy={usersLoading}>
                  {usersRes.items.map((user) => {
                    const linked = user.linkedIdentitiesCount ?? (user.linkedProviders?.length || 1);
                    const busy = busyUserId === user.userId;
                    const inactive = user.userStatus !== 'active';
                    const sourceMeta = inactive ? formatStatusSourceMeta(user) : null;
                    const inactiveTooltip = inactive ? buildOffboardedTooltip(user) : undefined;
                    const secondaryTeams = resolveSecondaryTeams(user, teamNameById);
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
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-ink">{user.teamName}</span>
                            {secondaryTeams.length > 0 ? (
                              <span
                                title={`Additional teams: ${secondaryTeams.map((t) => t.teamName).join(', ')}`}
                                className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-accent-border bg-accent-subtle px-1.5 text-caption font-semibold text-plot"
                              >
                                +{secondaryTeams.length}{' '}
                                {secondaryTeams.length === 1 ? 'team' : 'teams'}
                              </span>
                            ) : null}
                          </div>
                          <p className="text-caption text-muted">{formatRoleLabel(user.role)}</p>
                        </td>
                        <td className="text-mid">
                          {formatIdpProviderLabel(user.idpProvider)}
                          {linked > 1 ? ` +${linked - 1} more` : ''}
                        </td>
                        <td className="whitespace-nowrap">
                          <div className="flex flex-col items-start gap-1">
                            <div className="flex flex-wrap items-center gap-1">
                              <span title={inactiveTooltip}>
                                <UserStatusTag status={user.userStatus} />
                              </span>
                              {sourceMeta ? (
                                <Chip tone={sourceMeta.tone} title={inactiveTooltip}>
                                  {sourceMeta.label}
                                </Chip>
                              ) : null}
                            </div>
                            {inactive && user.offboardedAt ? (
                              <span title={inactiveTooltip} className="text-caption text-muted">
                                {formatRelativeTime(user.offboardedAt)}
                              </span>
                            ) : null}
                          </div>
                        </td>
                        <td className="text-right whitespace-nowrap">
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              data-testid={`btn-user-identities-${user.userId}`}
                              onClick={() => setInspectingUser(user)}
                              className="ledger-btn-secondary ledger-btn-sm"
                            >
                              {canManageIdentity && user.identityConflict ? 'Resolve' : 'Manage'}
                            </button>
                            {canManageIdentity ? (
                              <MenuButton
                                label={`Account actions for ${user.displayName}`}
                                icon
                                items={[
                                  user.userStatus === 'active'
                                    ? {
                                        id: 'offboard',
                                        label: 'Offboard user',
                                        danger: true,
                                        disabled: busy,
                                        onSelect: () => setOffboardUser(user),
                                      }
                                    : {
                                        id: 'reactivate',
                                        label: 'Restore access',
                                        disabled: busy,
                                        onSelect: () => setRehireUser(user),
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
        mappings={mappings}
        allTeamsFlat={allTeamsFlat}
        canManageIdentity={canManageIdentity}
        onClose={() => setInspectingUser(null)}
        onChanged={async () => {
          await Promise.all([onRefreshAll(), loadUsers()]);
        }}
      />

      <OffboardUserModal
        user={offboardUser}
        onClose={() => setOffboardUser(null)}
        onOffboarded={async () => {
          await Promise.all([onRefreshAll(), loadUsers()]);
        }}
      />

      <RehireUserModal
        target={rehireUser ? { kind: 'single', user: rehireUser } : null}
        busy={Boolean(rehireUser && busyUserId === rehireUser.userId)}
        onClose={() => setRehireUser(null)}
        onConfirm={() => {
          if (rehireUser) void handleReactivateUser(rehireUser);
        }}
      />
    </>
  );
}
