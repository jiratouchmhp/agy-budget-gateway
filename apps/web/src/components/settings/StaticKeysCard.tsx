import { useState } from 'react';
import { describeStaticKeys } from '@agy/shared';
import { KeyRound, ShieldAlert, ShieldCheck } from 'lucide-react';
import { revokePhase1Keys } from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { Chip } from '../ui/Chip';
import { ConfirmDialog } from './SettingsCard';
import { useSettings } from './settingsStore';

/**
 * Legacy static API keys policy card.
 * Re-enabling static keys is intentionally removed: disabled environments show a green
 * security badge, while upgraded legacy environments show a single revoke-and-disable control.
 */
export function StaticKeysCard({ span = 6 }: { span?: 4 | 6 }) {
  const { settings, canEdit, reload } = useSettings();
  const { capabilities, refresh } = useSession();
  const { pushToast } = useToast();
  const allowed = settings.allowPhase1StaticKeys === true;
  const active = capabilities.activePhase1KeyCount ?? 0;
  const retiredCleanly = !allowed && active === 0;

  const [askingRevoke, setAskingRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);

  async function revokeAllAndDisable() {
    setRevoking(true);
    try {
      const { revokedCount } = await revokePhase1Keys({ disablePhase1: true });
      setAskingRevoke(false);
      await Promise.all([reload(), refresh()]);
      pushToast({
        variant: 'success',
        title: 'Static keys permanently disabled',
        description:
          revokedCount > 0
            ? `Revoked ${pluralize(revokedCount, 'legacy key')} and locked static key issuance off.`
            : 'Static key issuance is now permanently disabled.',
      });
    } catch (err) {
      pushToast({
        variant: 'error',
        title: 'Could not revoke static keys',
        description: err instanceof Error ? err.message : 'Please try again.',
      });
    } finally {
      setRevoking(false);
    }
  }

  if (retiredCleanly) {
    return (
      <Card
        span={span}
        icon={ShieldCheck}
        tone="good"
        testId="ops-workstation-auth-policy"
        title="Zero static API keys"
        finding="Disabled; no static keys active."
        info="Long-lived static API keys are permanently disabled. All workstations authenticate with short-lived, device-bound tokens through the extension."
        className="sm:[&>div:first-child]:flex-nowrap sm:[&>div:first-child>div:first-child]:basis-0 sm:[&>div:first-child>div:last-child]:shrink-0"
        action={
          <Chip tone="good" icon={ShieldCheck}>
            Retired
          </Chip>
        }
      >
        <div data-testid="static-keys-zero-badge" className="flex flex-1 flex-col gap-3">
          <p className="rounded-xl border border-status-healthy-border bg-good-soft px-3.5 py-3 text-small text-ink">
            Legacy static keys are disabled. All workstations authenticate with short-lived device-bound tokens through the extension.
          </p>
          <div className="mt-auto flex items-center justify-between border-t border-line pt-2.5 text-small text-mid">
            <span>Active static keys</span>
            <b className="font-mono-tabular font-semibold text-good">0</b>
          </div>
        </div>
      </Card>
    );
  }

  return (
    <Card
      span={span}
      icon={ShieldAlert}
      tone="bad"
      testId="ops-workstation-auth-policy"
      title="Legacy static keys"
      finding={describeStaticKeys(allowed, active)}
      info="Long-lived static keys increase credential leak risk. Revoke all active keys and permanently disable static key issuance so every laptop uses short-lived extension tokens."
    >
      <div data-testid="ops-phase1-danger-zone" className="flex flex-1 flex-col gap-3">
        <div
          role="alert"
          className="rounded-xl border border-status-blocked-border bg-bad-soft px-3.5 py-3 text-small text-ink"
        >
          <div className="flex items-center justify-between gap-2">
            <p className="font-semibold text-bad">Security risk</p>
            <Chip tone="bad" className="shrink-0">Action needed</Chip>
          </div>
          <p className="mt-1.5 text-mid">
            {active > 0
              ? `${pluralize(active, 'active static key')} found. Revoke all keys and permanently disable static key issuance.`
              : 'Static key issuance is still enabled from a previous configuration. Disable it permanently below.'}
          </p>
        </div>

        <div className="flex items-center justify-between text-small text-mid">
          <span>Active static keys</span>
          <b className="font-mono-tabular font-semibold text-ink">{active.toLocaleString('en-US')}</b>
        </div>

        {canEdit ? (
          <div className="mt-auto pt-1">
            <button
              type="button"
              id="btn-revoke-phase1-keys"
              data-testid="btn-revoke-phase1-keys"
              disabled={revoking}
              aria-busy={revoking || undefined}
              onClick={() => setAskingRevoke(true)}
              className="ledger-btn-danger w-full"
            >
              <KeyRound className="size-4" strokeWidth={1.75} aria-hidden="true" />
              Revoke all &amp; disable permanently
            </button>
          </div>
        ) : null}
      </div>

      {askingRevoke ? (
        <ConfirmDialog
          title="Revoke all static keys and disable permanently?"
          icon={KeyRound}
          danger
          busy={revoking}
          confirmId="btn-confirm-revoke-phase1"
          confirm="Revoke all & disable"
          onConfirm={() => void revokeAllAndDisable()}
          onClose={() => setAskingRevoke(false)}
        >
          <p>
            {active > 0
              ? `${pluralize(active, 'active static key')} will stop working immediately, and static key issuance will be permanently disabled.`
              : 'Static key issuance will be permanently disabled.'}{' '}
            Short-lived extension tokens and device certificates continue working uninterrupted.
          </p>
        </ConfirmDialog>
      ) : null}
    </Card>
  );
}
