import { useCallback, useEffect, useState } from 'react';
import type { IdpSourceConfig, UserIdentityLink, UserNode } from '@agy/shared';
import { RefreshCw } from 'lucide-react';
import { getUserIdentities, unlinkUserIdentity, type UserIdentitiesResponse } from '../../api/client';
import { formatDisplayCurrency, formatIdpProviderLabel, formatRoleLabel, pluralize } from '../../utils/format';
import { PersonSpendSummary } from '../budgets/SpendTrendChart';
import { SlideOverDrawer } from '../SlideOverDrawer';
import { UserStatusTag } from '../StatusTag';
import { useToast } from '../ToastProvider';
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
  onClose: () => void;
  onChanged: () => Promise<void>;
}

/** One person: what they spend, how they sign in, and any disagreement between sign-in sources. */
export function UserIdentitiesDrawer({ user, onClose, ...rest }: UserIdentitiesDrawerProps) {
  return (
    <SlideOverDrawer
      open={Boolean(user)}
      onClose={onClose}
      title={user?.displayName ?? 'Person'}
      subtitle={user ? 'Spend this month and sign-in accounts' : undefined}
      widthClass="max-w-xl"
      testId="user-identities-drawer"
      footer={
        <button type="button" onClick={onClose} className="ledger-btn-secondary">
          Close
        </button>
      }
    >
      {user ? <PersonDetails key={user.userId} user={user} {...rest} /> : null}
    </SlideOverDrawer>
  );
}

function PersonDetails({ user, sources, allTeamsFlat, canManageIdentity, onChanged }: Omit<UserIdentitiesDrawerProps, 'user' | 'onClose'> & { user: UserNode }) {
  const { pushToast } = useToast();
  const { userId } = user;
  const [data, setData] = useState<UserIdentitiesResponse | null>(null);
  const [loading, setLoading] = useState(true);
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
  useEffect(() => void load(), [load]);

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

  return (
    <div className="space-y-5">
      <section data-testid="user-identities-summary" className="flex items-center gap-3">
        <Face name={user.displayName} size={44} />
        <div className="min-w-0">
          <p className="flex flex-wrap items-center gap-2">
            <span className="text-body font-semibold text-ink">{formatRoleLabel(user.role)}</span>
            <UserStatusTag status={user.userStatus} />
            {hasConflict ? <Chip tone="warn">Sign-in conflict</Chip> : null}
          </p>
          <p className="truncate text-small text-mid" title={user.email}>
            {user.email}
          </p>
          <p className="text-small text-muted">{team ? `${team.name}, ${team.buName}` : 'No team'}</p>
        </div>
      </section>

      <PersonSpendSummary user={user} />

      {data?.identityConflict ? <IdentityConflictCard user={user} data={data} sources={sources} teams={allTeamsFlat} canManage={canManageIdentity} onResolved={reload} /> : null}

      <FactList
        items={[
          { label: 'Daily cap', value: user.dailyLimitUsd != null ? formatDisplayCurrency(user.dailyLimitUsd, { decimals: 2 }) : 'No daily cap' },
          { label: 'Active keys', value: user.activeKeyCount.toLocaleString('en-US') },
          { label: 'Team and role come from', value: nameOf(decidingId) ?? user.authoritativeSourceName ?? decidingId ?? formatIdpProviderLabel(user.idpProvider) },
        ]}
      />

      <section>
        <div className="mb-2.5 flex items-center gap-1.5">
          <h3 className="text-body font-semibold text-ink">{data ? pluralize(identities.length, 'sign-in account') : 'Sign-in accounts'}</h3>
          <InfoButton label="About sign-in accounts" text="All accounts of one person share the same monthly and daily cap. Signing in another way never gives extra budget." />
          <button type="button" disabled={loading} onClick={() => void load()} className="ledger-btn-secondary ledger-btn-sm ml-auto">
            <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} strokeWidth={1.75} aria-hidden="true" />
            Refresh
          </button>
        </div>
        {error ? (
          <LoadError what="Sign-in accounts" detail={error} onRetry={() => void load()} />
        ) : !data ? (
          <div data-testid="user-identities-loading" aria-busy="true">
            <Skeleton className="h-28 w-full rounded-2xl" />
          </div>
        ) : identities.length === 0 ? (
          <div className="rounded-2xl border border-line">
            <EmptyArt size="sm" scene="list" title="No company sign-in linked" detail="This person signs in with a local account." />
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
