import {
  DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD,
  DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD,
} from '@agy/shared';
import { DollarSign, KeyRound, MessagesSquare, Network, Siren, Vault } from 'lucide-react';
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
export function SpendAlertsCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  span = 6,
}: GuardrailCardProps & { span?: 6 | 12 }) {
  const { pushToast } = useToast();
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft(
    {
      usd: String(settings.runawayHourlyUsdThreshold ?? DEFAULT_RUNAWAY_HOURLY_USD_THRESHOLD),
      requests: String(settings.runawayHourlyReqThreshold ?? DEFAULT_RUNAWAY_HOURLY_REQ_THRESHOLD),
    },
    canEdit,
  );

  function save() {
    const usd = Number(draft.usd);
    const requests = Number(draft.requests);
    if (!Number.isFinite(usd) || usd < 1 || !Number.isFinite(requests) || requests < 5) {
      return pushToast({
        variant: 'error',
        title: 'Invalid alert thresholds',
        description: 'Hourly spend must be at least $1 and hourly requests at least 5.',
      });
    }
    void run(async () => {
      onSaved(
        await saveSettings(settings, {
          runawayHourlyUsdThreshold: Math.min(1000, usd),
          runawayHourlyReqThreshold: Math.min(1000, Math.round(requests)),
        }),
      );
      return { title: 'Alert thresholds saved' };
    }, 'Could not save alert thresholds');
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

  const spendRow = (
    <SettingRow
      icon={DollarSign}
      title="Hourly spend threshold"
      detail="USD / hour"
      control={canEdit ? field('ops-runaway-usd', 'Hourly spend threshold (USD)', 'usd', 1, 1) : formatDisplayCurrency(Number(draft.usd), { decimals: 0 })}
    />
  );
  const requestsRow = (
    <SettingRow
      icon={MessagesSquare}
      title="Hourly request threshold"
      detail="Per hour"
      control={canEdit ? field('ops-runaway-req', 'Hourly request threshold', 'requests', 5, 5) : draft.requests}
    />
  );

  return (
    <Card
      span={span}
      icon={Siren}
      title="Spend anomaly alerts"
      finding="Per user, per hour."
      info="Sends an alert to the Inbox without blocking requests."
      testId="spend-alerts-card"
    >
      {span === 12 ? (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-3">{spendRow}</div>
          <div className="rounded-xl border border-line bg-paper/60 px-4 py-3">{requestsRow}</div>
        </div>
      ) : (
        <>
          {spendRow}
          {requestsRow}
        </>
      )}
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save alert thresholds" onSave={save} onDiscard={discard} />
    </Card>
  );
}

function parsePrivateHosts(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  );
}

/** Where keys of vendors outside Google Cloud may be kept, and private VPC endpoint policy. */
export function KeyPolicyCard({
  settings,
  canEdit,
  onSaved,
  onStale,
  hideManageLink = false,
  span = 6,
}: GuardrailCardProps & { hideManageLink?: boolean; span?: 6 | 12 }) {
  const { can, capabilities, refresh } = useSession();
  const modelGardenMaasOnly = capabilities.modelGardenMaasOnly !== false;
  const { saving, run } = useSave(onStale);
  const { draft, dirty, set, discard } = useDraft(
    {
      allowed: settings.allowManagedVaultApiKeys ?? true,
      allowPrivateVpc: settings.allowPrivateVpcEndpoints ?? false,
      privateHostsText: (settings.allowedPrivateEndpointHosts ?? []).join(', '),
    },
    canEdit,
  );

  if (modelGardenMaasOnly) return null;

  const save = () =>
    void run(async () => {
      const allowedPrivateEndpointHosts = parsePrivateHosts(draft.privateHostsText);
      const next = await saveSettings(settings, {
        allowManagedVaultApiKeys: draft.allowed,
        allowPrivateVpcEndpoints: draft.allowPrivateVpc,
        allowedPrivateEndpointHosts,
      });
      onSaved(next);
      await refresh();
      return {
        title: 'Provider & endpoint policy saved',
        description: [
          next.allowManagedVaultApiKeys
            ? 'Vault keys enabled'
            : 'Secret Manager only',
          next.allowPrivateVpcEndpoints
            ? allowedPrivateEndpointHosts.length > 0
              ? `Private VPC endpoints allowed (${allowedPrivateEndpointHosts.length} ${allowedPrivateEndpointHosts.length === 1 ? 'host rule' : 'host rules'})`
              : 'Private VPC endpoints allowed (metadata & loopback still blocked)'
            : 'Public HTTPS endpoints only',
        ].join(' · '),
      };
    }, 'Could not save provider key & endpoint policy');

  const savedHosts = settings.allowedPrivateEndpointHosts ?? [];

  return (
    <Card
      span={span}
      icon={KeyRound}
      title="Provider keys & custom endpoints"
      info="Controls external provider key storage and private VPC custom model endpoints. Cloud metadata and loopback hosts remain blocked unconditionally."
      testId="ops-external-vault-policy-card"
      action={
        !hideManageLink && can.canManageModelsAndVault ? (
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
        info="When disabled, provider keys must reference secrets in Google Cloud Secret Manager."
        control={
          canEdit ? (
            <ToggleSwitch
              id="toggle-allow-managed-vault-api-keys"
              testId="toggle-allow-managed-vault-api-keys"
              label="Allow encrypted vault for provider keys"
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
      <SettingRow
        icon={Network}
        title="Private VPC endpoints"
        detail={draft.allowPrivateVpc ? 'Private VPC addresses allowed' : 'Public HTTPS only'}
        info="Allows self-hosted vLLM, SGLang, Ollama, or Vertex PSC endpoints on RFC1918 / .internal addresses. Cloud metadata (169.254.169.254, metadata.google.internal) and loopback addresses are always blocked."
        control={
          canEdit ? (
            <ToggleSwitch
              id="toggle-allow-private-vpc-endpoints"
              testId="toggle-allow-private-vpc-endpoints"
              label="Allow private VPC custom model endpoints"
              checked={draft.allowPrivateVpc}
              onChange={(allowPrivateVpc) => set({ allowPrivateVpc })}
            />
          ) : draft.allowPrivateVpc ? (
            'On'
          ) : (
            'Off'
          )
        }
      >
        {canEdit && draft.allowPrivateVpc ? (
          <div className="anim-fade space-y-1.5">
            <label htmlFor="ops-allowed-private-endpoint-hosts" className="ledger-label">
              Allowed private hosts or CIDRs (optional)
            </label>
            <input
              id="ops-allowed-private-endpoint-hosts"
              data-testid="ops-allowed-private-endpoint-hosts"
              type="text"
              spellCheck={false}
              placeholder="*.internal, 10.0.0.0/8, *.p.googleapis.com"
              value={draft.privateHostsText}
              onChange={(e) => set({ privateHostsText: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
            <p className="text-caption text-muted">
              Comma-separated hostnames, wildcards, or CIDRs. Leave blank to permit any non-metadata private VPC address.
            </p>
          </div>
        ) : !canEdit && draft.allowPrivateVpc && savedHosts.length > 0 ? (
          <p className="font-mono-tabular text-caption text-mid">Allowed: {savedHosts.join(', ')}</p>
        ) : null}
      </SettingRow>
      <SaveBar dirty={canEdit && dirty} saving={saving} label="Save policy" onSave={save} onDiscard={discard} />
    </Card>
  );
}
