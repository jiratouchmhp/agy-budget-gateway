import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  IdpGroupMapping,
  IdpSourceConfig,
  UserIdentityLink,
  UserNode,
} from '@agy/shared';
import { RefreshCw, TriangleAlert, Users } from 'lucide-react';
import { getUserIdentities, unlinkUserIdentity, type UserIdentitiesResponse } from '../../api/client';
import {
  formatDateTime,
  formatDisplayCurrency,
  formatIdpProviderLabel,
  formatRelativeTime,
  formatRoleLabel,
  pluralize,
} from '../../utils/format';
import { PersonSpendSummary } from '../budgets/SpendTrendChart';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
import {
  buildOffboardedTooltip,
  formatOffboardedReason,
  formatStatusSourceMeta,
  resolveSecondaryTeams,
} from '../people/offboardingMeta';
import { Callout } from '../ui/Callout';
import { InfoButton } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { EmptyArt } from '../ui/EmptyArt';
import { Face } from '../ui/Face';
import { FactList, LoadError, Skeleton } from '../ui/Page';
import { IdentityConflictCard } from './IdentityConflictCard';
import { IdentityLinkRow } from './IdentityLinkRow';

export interface UserIdentitiesTeamOption {
  teamId: string;
  name: string;
  buId: string;
  buName: string;
  userCount?: number;
}

export interface UserIdentitiesDrawerProps {
  user: UserNode | null;
  sources: IdpSourceConfig[];
  allTeamsFlat: UserIdentitiesTeamOption[];
  canManageIdentity: boolean;
  /** Optional IdP group rules used to detect multi-group priority ties for this person. */
  mappings?: readonly IdpGroupMapping[];
  onClose: () => void;
  onChanged: () => Promise<void>;
}

/** One person: what they spend, how they sign in, and any disagreement between sign-in sources. */
export function UserIdentitiesDrawer({ user, onClose, ...rest }: UserIdentitiesDrawerProps) {
  return (
    <SlideOverDrawer
      open={Boolean(user)}
      onClose={onClose}
      title={user?.displayName ?? 'User'}
      subtitle={user ? 'Monthly spend and linked accounts' : undefined}
      widthClass="max-w-xl"
      testId="user-identities-drawer"
      footer={
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          Close
        </button>
      }
    >
      {user ? <UserIdentitiesContent key={user.userId} user={user} {...rest} /> : null}
    </SlideOverDrawer>
  );
}

export function UserIdentitiesContent({
  user,
  sources,
  allTeamsFlat,
  canManageIdentity,
  mappings,
  onChanged,
  initialData,
  hasAmbiguousTie,
}: Omit<UserIdentitiesDrawerProps, 'user' | 'onClose'> & {
  user: UserNode;
  initialData?: UserIdentitiesResponse | null;
  hasAmbiguousTie?: boolean;
}) {
  const { pushToast } = useToast();
  const { userId } = user;
  const [data, setData] = useState<UserIdentitiesResponse | null>(initialData ?? null);
  const [loading, setLoading] = useState(initialData === undefined);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await getUserIdentities(userId));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Try again in a moment.');
    } finally {
      setLoading(false);
    }
  }, [userId]);
  useEffect(() => {
    if (initialData !== undefined) return;
    void load();
  }, [load, initialData]);

  const reload = async () => {
    await Promise.all([load(), onChanged()]);
  };

  async function unlink(link: UserIdentityLink) {
    try {
      await unlinkUserIdentity(userId, link.identityId);
      pushToast({ variant: 'info', title: `Unlinked ${formatIdpProviderLabel(link.idpProvider)}`, description: `${link.externalEmail} no longer belongs to ${user.displayName}.` });
      await reload();
    } catch (err) {
      pushToast({ variant: 'error', title: 'Could not unlink this account', description: err instanceof Error ? err.message : 'Try again.' });
    }
  }

  const identities = data?.identities ?? [];
  const activeCount = identities.filter((i) => i.status === 'active').length;
  const nameOf = (sourceId: string | null | undefined) => sources.find((s) => s.sourceId === sourceId)?.name;
  const decidingId = data?.authoritativeSourceId ?? user.authoritativeSourceId ?? null;
  const team = allTeamsFlat.find((t) => t.teamId === user.teamId);
  const hasConflict = data ? data.identityConflict : Boolean(user.identityConflict);
  const teamNameById = useMemo(
    () => new Map(allTeamsFlat.map((t) => [t.teamId, t.name])),
    [allTeamsFlat],
  );
  const secondaryTeams = useMemo(
    () => resolveSecondaryTeams(user, teamNameById),
    [user, teamNameById],
  );
  const idpGroupMemberships = (user.memberships ?? []).filter((m) => m.source === 'idp_group');
  const detectedPriorityTie = useMemo(() => {
    if (hasAmbiguousTie) return true;
    if (!mappings || mappings.length < 2) return false;
    const matchedMappingIds = new Set(
      idpGroupMemberships
        .map((m) => m.idpMappingId)
        .filter((id): id is string => Boolean(id)),
    );
    const groupNamesLower = new Set(
      identities.flatMap((i) => i.lastGroups).map((g) => g.toLowerCase()),
    );
    const matched = mappings.filter(
      (m) =>
        matchedMappingIds.has(m.mappingId) ||
        groupNamesLower.has(m.idpGroupId.toLowerCase()) ||
        groupNamesLower.has(m.idpGroupName.toLowerCase()),
    );
    if (matched.length < 2) return false;
    const minPriority = Math.min(...matched.map((m) => m.priority));
    const topTeams = new Set(
      matched.filter((m) => m.priority === minPriority).map((m) => m.teamId),
    );
    return topTeams.size > 1;
  }, [hasAmbiguousTie, mappings, idpGroupMemberships, identities]);
  const inactive = user.userStatus !== 'active';
  const sourceMeta = inactive ? formatStatusSourceMeta(user) : null;
  const inactiveTooltip = inactive ? buildOffboardedTooltip(user) : undefined;
  const readableReason = formatOffboardedReason(user.offboardedReason);

  return (
    <div className="space-y-5">
      <section data-testid="user-identities-summary" className="flex items-center gap-3">
        <Face name={user.displayName} size={44} />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span className="text-body font-semibold text-ink">{formatRoleLabel(user.role)}</span>
            <span title={inactiveTooltip}>
              <UserStatusTag status={user.userStatus} />
            </span>
            {sourceMeta ? (
              <Chip tone={sourceMeta.tone} title={inactiveTooltip}>
                {sourceMeta.label}
              </Chip>
            ) : null}
            {hasConflict ? <Chip tone="warn">Sign-in conflict</Chip> : null}
            {idpGroupMemberships.length > 1 ? (
              <Chip tone="blue" icon={Users}>
                Matched {pluralize(idpGroupMemberships.length, 'group')}
              </Chip>
            ) : null}
            {detectedPriorityTie ? (
              <Chip tone="warn" icon={TriangleAlert}>
                Priority tie
              </Chip>
            ) : null}
          </p>
          <p className="truncate text-small text-mid" title={user.email}>
            {user.email}
          </p>
          <p className="text-small text-muted">
            {team ? `Primary team: ${team.name}, ${team.buName}` : 'No primary team'}
          </p>
        </div>
      </section>

      <PersonSpendSummary user={user} />

      {data?.identityConflict ? <IdentityConflictCard user={user} data={data} sources={sources} teams={allTeamsFlat} canManage={canManageIdentity} onResolved={reload} /> : null}

      <FactList
        items={[
          { label: 'Daily limit', value: user.dailyLimitUsd != null ? formatDisplayCurrency(user.dailyLimitUsd, { decimals: 2 }) : 'Uncapped' },
          { label: 'Active keys', value: user.activeKeyCount.toLocaleString('en-US') },
          { label: 'Authoritative source', value: nameOf(decidingId) ?? user.authoritativeSourceName ?? decidingId ?? formatIdpProviderLabel(user.idpProvider) },
          ...(inactive && sourceMeta ? [{ label: 'Status source', value: sourceMeta.label }] : []),
          ...(inactive && user.offboardedAt
            ? [
                {
                  label: user.userStatus === 'suspended' ? 'Suspended' : 'Offboarded',
                  value: `${formatRelativeTime(user.offboardedAt)} (${formatDateTime(user.offboardedAt)})`,
                },
              ]
            : []),
          ...(inactive && readableReason ? [{ label: 'Reason', value: readableReason }] : []),
        ]}
      />

      {detectedPriorityTie ? (
        <Callout
          tone="warn"
          testId="user-identities-priority-tie-warning"
          title="Priority tie across matched groups"
        >
          <p className="text-mid">
            This person matches multiple identity provider groups with the same priority. Set
            distinct priorities in Group rules to choose their primary home team explicitly.
          </p>
        </Callout>
      ) : null}

      {secondaryTeams.length > 0 ? (
        <section
          data-testid="user-identities-secondary-teams"
          className="rounded-2xl border border-line bg-paper/60 p-3.5"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-small font-semibold text-ink">
              Additional teams ({secondaryTeams.length})
            </h3>
            <span className="text-caption text-muted">Shared personal spending limit</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {secondaryTeams.map((t) => (
              <Chip
                key={t.teamId}
                tone="blue"
                title={
                  t.source === 'idp_group'
                    ? 'Assigned via identity provider group rule'
                    : t.source === 'manual'
                      ? 'Assigned manually'
                      : undefined
                }
              >
                {t.teamName}
                {t.source === 'idp_group' ? ' · IdP group' : ''}
              </Chip>
            ))}
          </div>
        </section>
      ) : null}

      <section>
        <div className="mb-2.5 flex items-center gap-1.5">
          <h3 className="text-body font-semibold text-ink">{data ? `Linked accounts (${identities.length})` : 'Linked accounts'}</h3>
          <InfoButton label="About linked accounts" text="All linked accounts for a user share the same monthly and daily spending limits." />
          <button type="button" disabled={loading} onClick={() => void load()} className="ledger-btn-secondary ledger-btn-sm ml-auto">
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
            Refresh
          </button>
        </div>
        {error ? (
          <LoadError what="Linked accounts" detail={error} onRetry={() => void load()} />
        ) : !data ? (
          <div data-testid="user-identities-loading" aria-busy="true">
            <Skeleton className="h-28 w-full rounded-2xl" />
          </div>
        ) : identities.length === 0 ? (
          <div className="rounded-2xl border border-line">
            <EmptyArt size="sm" scene="list" title="No corporate identity linked" detail="This user signs in with a local account." />
          </div>
        ) : (
          <ul data-testid="user-identities-list" className="divide-y divide-line rounded-2xl border border-line">
            {identities.map((link) => (
              <IdentityLinkRow
                key={link.identityId}
                link={link}
                sourceName={link.sourceName ?? nameOf(link.sourceId) ?? link.sourceId ?? formatIdpProviderLabel(link.idpProvider)}
                canManage={canManageIdentity}
                onlyActive={link.status === 'active' && activeCount <= 1}
                onUnlink={unlink}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
