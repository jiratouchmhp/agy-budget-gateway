import { DollarSign, KeyRound, MessagesSquare, Siren, Vault } from 'lucide-react';
import { Link } from '../../router';
import { useSession } from '../../session';
import { formatDisplayCurrency } from '../../utils/format';
import { ToggleSwitch } from '../settings/SettingsShared';
import { useToast } from '../ToastProvider';
import { Card } from '../ui/Card';
import { linkClass } from '../ui/Page';
import { SaveBar, SettingRow } from './SettingRow';
import { saveSettings, useDraft, useSave, type GuardrailCardProps } from './useGuardrailSettings';

/** When somebody uses far more than usual within an hour. */
export function SpendAlertsCard({ settings, canEdit, onSaved, onStale }: GuardrailCardProps) {
  const { pushToast } = useToast();
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft(
    { usd: String(settings.runawayHourlyUsdThreshold ?? 15), requests: String(settings.runawayHourlyReqThreshold ?? 30) },
    canEdit,
  );

  function save() {
    const usd = Number(draft.usd);
    const requests = Number(draft.requests);
    if (!Number.isFinite(usd) || usd < 1 || !Number.isFinite(requests) || requests < 5) {
      return pushToast({
        variant: 'error',
        title: 'Check the alert limits',
        description: 'Spend must be at least $1 an hour and requests at least 5 an hour.',
      });
    }
    void run(async () => {
      onSaved(
        await saveSettings(settings, {
          runawayHourlyUsdThreshold: Math.min(1000, usd),
          runawayHourlyReqThreshold: Math.min(1000, Math.round(requests)),
        }),
      );
      return { title: 'Alert limits saved' };
    }, 'Could not save the alert limits');
  }

  const field = (id: string, label: string, key: 'usd' | 'requests', min: number, step: number) => (
    <input
      id={id}
      data-testid={id}
      aria-label={label}
      type="number"
      min={min}
      max={1000}
      step={step}
      value={draft[key]}
      onChange={(e) => set({ [key]: e.target.value })}
      className="ledger-input w-[104px] font-mono-tabular"
    />
  );

  return (
    <Card
      span={6}
      icon={Siren}
      title="Unusual spend"
      finding="Per person, per hour."
      info="An alert goes to the Inbox and does not stop anybody."
      testId="spend-alerts-card"
    >
      <SettingRow
        icon={DollarSign}
        title="Spend above"
        detail="USD / hour"
        control={canEdit ? field('ops-runaway-usd', 'Spend in one hour, in US dollars', 'usd', 1, 1) : formatDisplayCurrency(Number(draft.usd), { decimals: 0 })}
      />
      <SettingRow
        icon={MessagesSquare}
        title="Requests above"
        detail="Per hour"
        control={canEdit ? field('ops-runaway-req', 'Requests in one hour', 'requests', 5, 5) : draft.requests}
      />
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save alert limits" onSave={save} onDiscard={discard} />
    </Card>
  );
}

/** Where keys of vendors outside Google Cloud may be kept. */
export function KeyPolicyCard({ settings, canEdit, onSaved, onStale }: GuardrailCardProps) {
  const { can, refresh } = useSession();
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft({ allowed: settings.allowManagedVaultApiKeys ?? true }, canEdit);

  const save = () =>
    void run(async () => {
      const next = await saveSettings(settings, { allowManagedVaultApiKeys: draft.allowed });
      onSaved(next);
      await refresh();
      return {
        title: 'Key storage saved',
        description: next.allowManagedVaultApiKeys
          ? 'Keys may be kept in Secret Manager or in the encrypted vault.'
          : 'Keys must now be kept in Google Cloud Secret Manager.',
      };
    }, 'Could not save key storage');

  return (
    <Card
      span={6}
      icon={KeyRound}
      title="Provider keys"
      info="Applies to models outside Google Cloud. Models on Vertex AI need no key."
      testId="ops-external-vault-policy-card"
      action={
        can.canManageModelsAndVault ? (
          <Link to={{ page: 'models', view: 'credentials' }} className={linkClass}>
            Manage keys
          </Link>
        ) : null
      }
    >
      <SettingRow
        icon={Vault}
        title="Encrypted vault"
        detail={draft.allowed ? 'Secret Manager or vault' : 'Secret Manager only'}
        info="When off, keys can only be references to secrets in Google Cloud Secret Manager."
        control={
          canEdit ? (
            <ToggleSwitch
              id="toggle-allow-managed-vault-api-keys"
              testId="toggle-allow-managed-vault-api-keys"
              label="Allow the encrypted vault for provider keys"
              checked={draft.allowed}
              onChange={(allowed) => set({ allowed })}
            />
          ) : draft.allowed ? (
            'On'
          ) : (
            'Off'
          )
        }
      />
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save key storage" onSave={save} onDiscard={discard} />
    </Card>
  );
}
