import { useState } from 'react';
import { describeStaticKeys } from '@agy/shared';
import { KeyRound } from 'lucide-react';
import { revokePhase1Keys } from '../../api/client';
import { useSession } from '../../session';
import { pluralize } from '../../utils/format';
import { useToast } from '../ToastProvider';
import { ConfirmDialog, Field, OnOff, SettingsCard, SwitchRow } from './SettingsCard';
import { Invalid, useSettings, useSettingsCard } from './settingsStore';

const isClose = (text: string) => text.trim().toUpperCase() === 'CLOSE';

/** Long-lived personal keys: whether new ones are allowed, how many are in use, and turning all of them off. */
export function StaticKeysCard() {
  const { settings, reload } = useSettings();
  const { capabilities, refresh } = useSession();
  const { pushToast } = useToast();
  const allowed = settings.allowPhase1StaticKeys ?? true;
  const active = capabilities.activePhase1KeyCount ?? 0;
  // Without device certificates, closing static keys could lock people out, so it is asked twice.
  const mustConfirm = capabilities.mtlsEnabled === false;
  const card = useSettingsCard('static-keys', { allowed, typed: '' });
  const closing = allowed && !card.value.allowed;

  const [asking, setAsking] = useState<'allow' | 'revoke' | null>(null);
  const [typed, setTyped] = useState('');
  const [revoking, setRevoking] = useState(false);

  async function revokeAll() {
    setRevoking(true);
    try {
      const { revokedCount } = await revokePhase1Keys({ disablePhase1: true });
      setAsking(null);
      card.cancel();
      await Promise.all([reload(), refresh()]);
      pushToast({ variant: 'success', title: 'Static keys disabled', description: `Revoked ${pluralize(revokedCount, 'key')}.` });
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

  return (
    <SettingsCard
      state={card}
      icon={KeyRound}
      tone={allowed || active > 0 ? 'warn' : 'good'}
      testId="ops-workstation-auth-policy"
      title="Static keys"
      finding={describeStaticKeys(allowed, active)}
      info="Long-lived personal keys are intended for early pilots only. When disabled, no new static keys can be created and the gateway rejects existing ones. Short-lived tokens and device certificates continue working."
      onSave={() =>
        void card.submit(() => {
          if (closing && mustConfirm && !isClose(card.value.typed)) throw new Invalid('Type CLOSE to confirm.');
          return { allowPhase1StaticKeys: card.value.allowed };
        }, card.value.allowed ? 'Static keys allowed' : 'Static keys disabled')
      }
    >
      <div className="divide-y divide-line [&>*]:py-1.5 [&>*:first-child]:pt-0">
        <SwitchRow
          id="ops-allow-phase1-toggle"
          label="Allow static keys"
          name="Allow legacy static keys"
          canEdit={card.canEdit}
          checked={card.value.allowed}
          onChange={(next) => (next && !allowed ? setAsking('allow') : card.set({ allowed: next, typed: '' }))}
        />
        <div className="flex min-h-8 items-center justify-between gap-3 text-small text-ink">
          Device certificates
          <OnOff on={capabilities.mtlsEnabled ?? false} />
        </div>
        {card.canEdit ? null : (
          <div className="flex min-h-8 items-center justify-between gap-3 text-small text-ink">
            Active keys
            <b className="font-mono-tabular text-body font-semibold">{active.toLocaleString('en-US')}</b>
          </div>
        )}
      </div>

      {closing && mustConfirm && card.canEdit ? (
        <div role="alert" data-testid="ops-phase1-mtls-gate" className="anim-fade space-y-2.5 rounded-xl bg-warn-soft p-3 text-small text-warn">
          <p>Device certificates are disabled. Confirm all users can connect with short-lived tokens, then type CLOSE.</p>
          <input
            id="ops-phase1-close-confirm"
            type="text"
            aria-label="Type CLOSE to turn off static keys"
            placeholder="CLOSE"
            value={card.value.typed}
            onChange={(e) => card.set({ typed: e.target.value })}
            className="ledger-input font-code"
          />
        </div>
      ) : null}

      {card.canEdit ? (
        <div data-testid="ops-phase1-danger-zone" className="mt-auto flex items-center justify-between gap-3">
          <span className="text-small text-mid">
            <b className="font-mono-tabular font-semibold text-ink">{active.toLocaleString('en-US')}</b> in use
          </span>
          <button
            type="button"
            id="btn-revoke-phase1-keys"
            data-testid="btn-revoke-phase1-keys"
            disabled={revoking || (!card.value.allowed && active === 0)}
            onClick={() => {
              setTyped('');
              setAsking('revoke');
            }}
            className="ledger-btn-danger ledger-btn-sm"
          >
            Revoke all
          </button>
        </div>
      ) : null}

      {asking === 'allow' ? (
        <ConfirmDialog
          title="Allow static keys?"
          icon={KeyRound}
          testId="impact-confirmation-dialog"
          confirmId="btn-impact-confirm-proceed"
          confirm="Allow static keys"
          onConfirm={() => {
            card.set({ allowed: true, typed: '' });
            setAsking(null);
          }}
          onClose={() => setAsking(null)}
        >
          <p>Users will be able to create long-lived static keys in My usage. Keep disabled when short-lived tokens or device certificates are active.</p>
        </ConfirmDialog>
      ) : null}

      {asking === 'revoke' ? (
        <ConfirmDialog
          title="Revoke all static keys?"
          icon={KeyRound}
          danger
          busy={revoking}
          blocked={mustConfirm && !isClose(typed)}
          confirmId="btn-confirm-revoke-phase1"
          confirm="Revoke all"
          onConfirm={() => void revokeAll()}
          onClose={() => setAsking(null)}
        >
          <p>
            {pluralize(active, 'key')} will stop working immediately, and new static keys will be disabled. Short-lived tokens and device
            certificates continue working.
          </p>
          {mustConfirm ? (
            <Field label="Device certificates are off. Type CLOSE to continue." htmlFor="revoke-dialog-close-input">
              <input
                id="revoke-dialog-close-input"
                type="text"
                placeholder="CLOSE"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                className="ledger-input font-code"
              />
            </Field>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </SettingsCard>
  );
}
