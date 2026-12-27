import { useState } from 'react';
import { UserCheck } from 'lucide-react';
import type { PublicTeamOption } from '@agy/shared';
import { selfEnrollDeveloper } from '../../api/client';
import { fill, type PortalCopy } from '../../i18n/portalCopy';
import { useSession } from '../../session';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { SearchableSelect } from '../ui/SearchableSelect';
import type { MyFormat } from './format';

/** For someone the company's proxy let in who has no account in the console yet: choose a team and start. */
export function EnrollCard({
  teams,
  keysAllowed,
  copy,
  format,
  onEnrolled,
}: {
  teams: readonly PublicTeamOption[];
  keysAllowed: boolean;
  copy: PortalCopy;
  format: MyFormat;
  onEnrolled: (userId: string) => Promise<void>;
}) {
  const tp = copy.portal;
  const { whoAmI } = useSession();
  const { pushToast } = useToast();
  const [picked, setPicked] = useState('');
  const [busy, setBusy] = useState(false);
  const teamId = picked || whoAmI.defaultTeamId || teams[0]?.teamId || '';

  async function enroll() {
    setBusy(true);
    try {
      const { user, policy, created } = await selfEnrollDeveloper(teamId ? { teamId } : {});
      await onEnrolled(user.userId);
      const caps = policy
        ? [
            ...(policy.dailyUsdLimit == null ? [] : [fill(tp.capPerDay, { amount: format.money(policy.dailyUsdLimit) })]),
            ...(!policy.monthlyUncapped && policy.monthlyUsdLimit > 0
              ? [fill(tp.capPerMonth, { amount: format.money(policy.monthlyUsdLimit) })]
              : []),
          ]
        : [];
      pushToast({
        variant: 'success',
        title: created ? tp.toastEnrolledTitle : tp.toastAlreadyEnrolledTitle,
        description: created
          ? `${user.email}${caps.length > 0 ? ` (${caps.join(', ')})` : ''}. ${keysAllowed ? tp.toastEnrolledKeysSuffix : tp.toastEnrolledConnectSuffix}`
          : user.email,
      });
    } catch (err) {
      pushToast({ variant: 'error', title: tp.toastActivateFailed, description: err instanceof Error ? err.message : tp.toastTryAgain });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      icon={UserCheck}
      title={`${tp.iapEnrollTitlePrefix} ${whoAmI.email}`}
      finding={keysAllowed ? tp.iapEnrollDescWithKeys : tp.iapEnrollDescNoKeys}
      testId="iap-self-enroll-banner"
    >
      <div className="flex flex-wrap items-center gap-2.5">
        {teams.length > 0 ? (
          <SearchableSelect
            id="portal-enroll-team-select"
            testId="portal-enroll-team-select"
            ariaLabel={tp.iapEnrollTeamAria}
            value={teamId}
            onChange={setPicked}
            options={teams.map((t) => ({
              value: t.teamId,
              label: `${t.name} (${t.buName})`,
              searchText: `${t.name} ${t.buName} ${t.teamId}`,
            }))}
            placeholder={tp.iapEnrollTeamAria}
            searchPlaceholder={tp.enrollSearchTeamsPlaceholder}
            className="w-full sm:w-72"
          />
        ) : null}
        <button
          type="button"
          id="btn-self-enroll"
          data-testid="btn-self-enroll"
          aria-busy={busy || undefined}
          disabled={busy}
          onClick={() => void enroll()}
          className="ledger-btn-primary"
        >
          {busy ? tp.btnEnrolling : tp.btnEnrollAccount}
        </button>
      </div>
    </Card>
  );
}
