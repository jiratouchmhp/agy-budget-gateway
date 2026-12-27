import { countOf } from '@agy/shared';
import { Clock, KeyRound, Laptop } from 'lucide-react';
import type { ExtendedOpsHealthSummaryResponse } from '../../api/client';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatAuthMethodLabel, formatProviderLabel } from '../../utils/format';
import { formatHumanDateTime } from '../finops/finopsFormat';
import { VendorMark } from '../ui/Face';
import { StatusTag } from '../StatusTag';
import { Legend, SplitBar } from '../ui/Bars';
import { Card } from '../ui/Card';
import { Chip, IconTile } from '../ui/Chip';
import { FactList, linkClass } from '../ui/Page';

const COLORS = ['var(--viz-1)', 'var(--viz-2)', 'var(--viz-3)', 'var(--viz-4)', 'var(--viz-0)'];
/** The server reports provider keys this many days before they expire. */
const WINDOW_DAYS = 30;

/** Keys that have expired or will soon. Not shown when there are none. */
export function KeyWarningsCard({ summary, timeZone }: { summary: ExtendedOpsHealthSummaryResponse; timeZone: string }) {
  const { access, can, capabilities } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const provider = modelGardenMaasOnly
    ? []
    : [...(summary.expiringCredentials ?? [])].sort((a, b) => a.daysRemaining - b.daysRemaining);
  const laptopKeys = summary.workstationAuth.expiringWithin7dKeys;
  if (provider.length === 0 && laptopKeys === 0) return null;
  const expired = provider.filter((c) => c.expired).length;
  const soon = provider.length - expired + laptopKeys;
  const canOpenStaticKeys =
    can.canManageDevicesAndKeys &&
    (access.allowPhase1StaticKeys === true || (access.activePhase1KeyCount ?? 0) > 0);
  return (
    <Card
      icon={Clock}
      tone={expired > 0 ? 'bad' : 'warn'}
      title="Expiring keys"
      finding={[expired > 0 ? `**${countOf(expired, 'key', 'keys')}** expired` : '', soon > 0 ? `**${countOf(soon, 'key', 'keys')}** ${soon === 1 ? 'expires' : 'expire'} soon` : ''].filter(Boolean).join(', ').concat('.')}
      info={
        modelGardenMaasOnly
          ? 'Users with an expiring workstation key must reconnect through their editor extension.'
          : 'Models outside Google Cloud stop working when their key expires. Users with an expired workstation key must reconnect.'
      }
      testId="health-expiring-credentials"
      action={
        can.canManageModelsAndVault && provider.length > 0 ? (
          <Link to={{ page: 'models', view: 'credentials' }} data-testid="health-open-provider-vault-btn" className={linkClass}>
            Open provider keys
          </Link>
        ) : null
      }
    >
      <ul className="-my-2.5 divide-y divide-line">
        {provider.map((cred) => {
          const days = Math.max(0, cred.daysRemaining);
          const when = cred.expired
            ? cred.daysRemaining < 0
              ? `Expired ${countOf(Math.abs(cred.daysRemaining), 'day', 'days')} ago`
              : 'Expired'
            : days === 0
              ? 'Expires today'
              : `Expires in ${countOf(days, 'day', 'days')}`;
          return (
            <li key={cred.credentialId} data-testid={`health-expiring-cred-${cred.credentialId}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
              <VendorMark provider={cred.provider} size={34} />
              <div className="min-w-0 flex-[1_1_180px]">
                <p className="text-body font-semibold text-secondary-ink">{cred.displayName}</p>
                <p className="text-small text-muted">
                  {formatProviderLabel(cred.provider)} · {formatHumanDateTime(cred.expiresAt, timeZone)}
                </p>
              </div>
              <span aria-hidden="true" className="h-[7px] w-32 overflow-hidden rounded-full bg-well">
                <span
                  className="anim-grow-x block h-full rounded-full"
                  style={{ width: `${cred.expired ? 100 : Math.max(4, Math.min(100, (100 * days) / WINDOW_DAYS))}%`, background: cred.expired ? 'var(--bad-fill)' : 'var(--warn-fill)' }}
                />
              </span>
              <span className="flex sm:w-[136px] sm:justify-end">
                <StatusTag label={when} tone={cred.expired ? 'blocked' : 'alert'} />
              </span>
              {can.canManageModelsAndVault ? (
                <Link to={{ page: 'models', view: 'credentials' }} className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10 sm:min-w-[92px]">
                  Rotate key
                </Link>
              ) : null}
            </li>
          );
        })}
        {laptopKeys > 0 ? (
          <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
            <IconTile icon={KeyRound} tone="warn" />
            <div className="min-w-0 flex-[1_1_180px]">
              <p className="text-body font-semibold text-secondary-ink">{countOf(laptopKeys, 'workstation key', 'workstation keys')}</p>
              <p className="text-small text-muted">{countOf(summary.workstationAuth.activePhase1Keys + summary.workstationAuth.activeLoopbackKeys, 'key in use', 'keys in use')}</p>
            </div>
            <StatusTag label="Within 7 days" tone="alert" />
            {canOpenStaticKeys ? (
              <Link to={{ page: 'access', view: 'devices' }} className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10 sm:min-w-[92px]">
                View keys
              </Link>
            ) : can.canManageDevicesAndKeys ? (
              <Link to={{ page: 'access', view: 'devices' }} className="ledger-btn-secondary ledger-btn-sm max-sm:min-h-10 sm:min-w-[92px]">
                View devices
              </Link>
            ) : null}
          </li>
        ) : null}
      </ul>
    </Card>
  );
}

function formatAuthMethodInline(label: string): string {
  return label.replace(/^[A-Z][a-z]+/, (word) =>
    /^(Direct|Google|Vertex|Cloud|Antigravity)$/.test(word) ? word : word.toLowerCase(),
  );
}

/** How workstations sign in, and how the requests of the last day arrived. */
export function ConnectionsCard({
  summary,
  span = 12,
}: {
  summary: ExtendedOpsHealthSummaryResponse;
  span?: 5 | 12;
}) {
  const { access, can } = useSession();
  const auth = summary.workstationAuth;
  const canViewSettings = can.canManageSettingsAndGuardrails || can.canViewSettingsReadOnly;
  const canViewActiveKeys =
    can.canManageDevicesAndKeys &&
    (access.allowPhase1StaticKeys === true || (access.activePhase1KeyCount ?? 0) > 0);
  const byLabel = new Map<string, number>();
  for (const [method, n] of Object.entries(summary.slo24h.authMethodCounts ?? {})) {
    const label = formatAuthMethodLabel(method);
    byLabel.set(label, (byLabel.get(label) ?? 0) + n);
  }
  const methods = [...byLabel].sort((a, b) => b[1] - a[1]);
  const total = methods.reduce((n, [, c]) => n + c, 0);
  const parts = methods.map(([label, n], i) => ({
    id: label,
    label,
    value: n,
    color: COLORS[Math.min(i, COLORS.length - 1)],
    display: `${n.toLocaleString('en-US')} (${Math.round((100 * n) / total)}%)`,
  }));
  return (
    <Card
      span={span}
      wide
      icon={Laptop}
      title="Workstation connections"
      finding={methods.length === 1 ? `All via **${formatAuthMethodInline(methods[0][0])}**.` : methods.length > 1 ? `Mostly **${formatAuthMethodInline(methods[0][0])}**.` : null}
      info="Short-lived tokens and device certificates are bound to a single workstation. Disable static keys once they are no longer needed."
      testId="health-connections-card"
      action={
        <div className="flex flex-wrap items-center gap-2">
          <span data-testid="health-connections-live-chip">
            <Chip tone="plain">Live 24h</Chip>
          </span>
          {canViewSettings ? (
            <Link to={{ page: 'settings', view: 'workstations' }} className={linkClass}>
              Manage policy
            </Link>
          ) : null}
        </div>
      }
    >
      <div className={span === 12 && parts.length > 0 ? 'grid gap-6 lg:grid-cols-2 lg:items-center' : undefined}>
        {parts.length > 0 ? (
          <div className={span === 12 ? 'space-y-2.5' : 'mb-3 space-y-2.5'}>
            <SplitBar label="Requests by connection" height={14} parts={parts} />
            <Legend items={parts} />
          </div>
        ) : null}
        <FactList
          items={[
            { label: 'Connected workstations', value: (auth.activeEnrolledDevices ?? auth.activeLoopbackKeys).toLocaleString('en-US') },
            { label: 'Static keys', value: auth.activePhase1Keys.toLocaleString('en-US') },
            { label: 'New static keys', value: auth.allowPhase1StaticKeys ? 'Allowed' : 'Off' },
            { label: 'Certificates', value: auth.mtlsEnabled ? 'Required' : 'Off' },
          ]}
        />
      </div>
      {canViewActiveKeys ? (
        <p className="mt-auto pt-3 text-small">
          <Link to={{ page: 'access', view: 'devices' }} data-testid="health-active-keys-link" className={linkClass}>
            Active keys
          </Link>
        </p>
      ) : null}
    </Card>
  );
}
