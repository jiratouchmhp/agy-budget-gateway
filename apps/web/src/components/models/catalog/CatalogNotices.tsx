import type { ReactNode } from 'react';
import { CircleAlert, Info, KeyRound, RefreshCw } from 'lucide-react';
import { Link } from '../../../router';
import { useSession } from '../../../session';
import { cn } from '../../../utils/cn';
import { formatProviderLabel, pluralize } from '../../../utils/format';
import { InfoButton } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import type { Tone } from '../../ui/tones';
import { readinessName, readinessText } from './modelText';
import type { ModelCatalogState } from './useModelCatalog';

function Notice({
  tone,
  title,
  children,
  action,
  testId,
}: {
  tone: Tone;
  title?: string;
  children?: ReactNode;
  action: ReactNode;
  testId?: string;
}) {
  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      data-testid={testId}
      className={cn(
        'anim-rise flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl border px-4 py-3 shadow-[var(--elevation-card)]',
        tone === 'bad'
          ? 'border-status-blocked-border bg-bad-soft/40'
          : tone === 'warn'
            ? 'border-status-alert-border bg-warn-soft/40'
            : 'border-line bg-card',
      )}
    >
      <IconTile icon={tone === 'plain' ? Info : CircleAlert} tone={tone} size="sm" />
      <div className="min-w-0 flex-1 basis-60 text-small text-mid">
        {title ? <p className="text-body font-semibold text-ink">{title}</p> : null}
        {children}
      </div>
      {action}
    </div>
  );
}

/** Returns true when provider-key expiry alerts should be surfaced in CatalogNotices. */
export function shouldShowProviderKeyAlerts(opts: {
  modelGardenMaasOnly: boolean;
  canManageModelsAndVault: boolean;
}): boolean {
  return !opts.modelGardenMaasOnly && opts.canManageModelsAndVault;
}

/** Only shown when something about the catalog needs a look. */
export function CatalogNotices({ catalog }: { catalog: ModelCatalogState }) {
  const { can, capabilities } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const showProviderKeys = shouldShowProviderKeyAlerts({
    modelGardenMaasOnly,
    canManageModelsAndVault: can.canManageModelsAndVault,
  });
  const { drifted, canManage, readiness, refreshing, reload, syncAll, syncingAll } = catalog;
  const checks = (readiness?.checks ?? []).filter(
    (c) => !modelGardenMaasOnly || c.id !== 'credential_vault',
  );
  const failures = checks.filter((c) => c.status === 'fail');
  const warnings = checks.filter((c) => c.status === 'warn');
  const expiring = showProviderKeys ? (readiness?.expiringCredentials ?? []) : [];
  const expiredKeys = expiring.filter((k) => k.expired);
  const soonKeys = expiring.filter((k) => !k.expired);
  const hasKeyExpiryWarning =
    expiredKeys.length > 0 ||
    soonKeys.length > 0 ||
    warnings.some((w) => w.id === 'credential_vault' && /expir/i.test(w.detail));

  const recheck = (
    <button type="button" onClick={() => void reload()} disabled={refreshing} className="ledger-btn-secondary">
      <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} strokeWidth={1.75} aria-hidden="true" />
      {refreshing ? 'Checking…' : 'Check again'}
    </button>
  );

  return (
    <>
      {expiredKeys.length > 0 ? (
        <Notice
          tone="bad"
          testId="models-expired-keys-alert"
          title={`${pluralize(expiredKeys.length, 'provider key')} ${expiredKeys.length === 1 ? 'has' : 'have'} expired`}
          action={
            <Link to={{ page: 'models', view: 'credentials' }} className="ledger-btn-secondary">
              <KeyRound className="size-3.5" aria-hidden="true" />
              Replace keys
            </Link>
          }
        >
          <p className="text-ink">
            {expiredKeys.map((k) => `${k.displayName} (${formatProviderLabel(k.provider)})`).join(', ')} — models bound to expired keys cannot be routed until rotated.
          </p>
        </Notice>
      ) : soonKeys.length > 0 ? (
        <Notice
          tone="warn"
          testId="models-expiring-keys-alert"
          title={`${pluralize(soonKeys.length, 'provider key')} expiring within 30 days`}
          action={
            <Link to={{ page: 'models', view: 'credentials' }} className="ledger-btn-secondary">
              <KeyRound className="size-3.5" aria-hidden="true" />
              Manage keys
            </Link>
          }
        >
          <p className="text-ink">
            {soonKeys
              .map((k) => `${k.displayName} (${pluralize(Math.max(0, k.daysRemaining), 'day')} left)`)
              .join(', ')}
          </p>
        </Notice>
      ) : null}

      {drifted.length > 0 && canManage ? (
        <Notice
          tone="warn"
          title={`The gateway does not know ${pluralize(drifted.length, 'model')} yet`}
          action={
            <button
              type="button"
              id="btn-sync-all-drifted"
              data-testid="btn-sync-all-drifted"
              disabled={syncingAll}
              onClick={() => void syncAll()}
              className="ledger-btn-secondary"
            >
              <RefreshCw className={cn('size-3.5', syncingAll && 'animate-spin')} aria-hidden="true" />
              {syncingAll ? 'Sending…' : 'Send all'}
            </button>
          }
        />
      ) : null}

      {failures.length > 0 ? (
        <Notice tone="bad" title={`${pluralize(failures.length, 'check')} failed`} testId="models-readiness-checks-panel" action={recheck}>
          <ul className="mt-1 space-y-1">
            {failures.map((c) => (
              <li key={c.id} data-testid={`models-readiness-check-${c.id}`}>
                <strong className="font-medium text-ink">{readinessName(c.id, c.label)}:</strong> {readinessText(c.id, c.detail, c.status)}
              </li>
            ))}
          </ul>
        </Notice>
      ) : warnings.length > 0 ? (
        <Notice
          tone={hasKeyExpiryWarning ? 'warn' : 'plain'}
          testId="models-readiness-checks-panel"
          action={recheck}
        >
          <span className="flex flex-wrap items-center gap-x-1 text-body text-ink">
            {readinessText(warnings[0].id, warnings[0].detail, warnings[0].status)}
            {warnings.length > 1 ? (
              <span className="inline-flex items-center text-small text-mid">
                {pluralize(warnings.length - 1, 'more note')}
                <InfoButton
                  label="Other notes about the setup"
                  text={
                    <ul className="space-y-1.5">
                      {warnings.slice(1).map((c) => (
                        <li key={c.id}>
                          <b className="font-semibold text-ink">{readinessName(c.id, c.label)}:</b> {readinessText(c.id, c.detail, c.status)}
                        </li>
                      ))}
                    </ul>
                  }
                />
              </span>
            ) : null}
          </span>
        </Notice>
      ) : null}
    </>
  );
}
