import { AlertTriangle, CheckCircle2, KeyRound, Lock, Play, Plus, ServerCog, ShieldAlert, ShieldCheck, X, XCircle } from 'lucide-react';
import { cn } from '../../../utils/cn';
import { formatLatency, formatProviderLabel } from '../../../utils/format';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { SearchableSelect } from '../../ui/SearchableSelect';
import { EXTERNAL_PROVIDERS } from './constants';
import { isCredentialSelectable } from './logic';
import { ChoiceGroup, Field, Notice, PickMark, SecretInput, VendorPicker, pickable } from './parts';
import type { ModelWizard } from './useModelWizard';

const STATUS_CHIP = {
  verified: { tone: 'good', label: 'Verified' },
  error: { tone: 'bad', label: 'Failed' },
  disabled: { tone: 'warn', label: 'Disabled' },
  unverified: { tone: 'warn', label: 'Not tested' },
} as const;

/** Adds a provider key without leaving the wizard. */
function NewKeyForm({ wizard }: { wizard: ModelWizard }) {
  const { newKey, form, sources } = wizard;
  const { fields, set, chooseStore, test, save, testing, saving, testResult, stale, error } = newKey;
  const inSecretManager = fields.storageMode === 'gcp_secret_manager';
  const { keysAllowed, readiness } = sources;
  const stores = [
    {
      mode: 'gcp_secret_manager' as const,
      icon: Lock,
      title: 'Secret Manager',
      text: 'The key stays in your Google Cloud project.',
      allowed: true,
    },
    {
      mode: 'litellm_encrypted_vault' as const,
      icon: ServerCog,
      title: 'Encrypted vault',
      text: keysAllowed ? 'Stored encrypted in the gateway.' : 'Not allowed by your organization policy.',
      allowed: keysAllowed,
    },
  ];
  return (
    <div
      data-testid="wizard-inline-credential-form"
      className="anim-rise space-y-3.5 rounded-xl border border-accent-border bg-paper p-3.5"
    >
      <p className="flex items-center gap-2 text-small font-semibold text-secondary-ink">
        <VendorMark provider={form.provider} size={24} />
        New {formatProviderLabel(form.provider)} key
      </p>

      {error ? <Notice icon={XCircle}>{error}</Notice> : null}

      <ChoiceGroup label="Credential storage" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {stores.map((s) => (
          <button
            key={s.mode}
            type="button"
            role="radio"
            aria-checked={fields.storageMode === s.mode}
            disabled={!s.allowed}
            onClick={() => chooseStore(s.mode)}
            className={cn('flex items-center gap-2.5 p-2.5', pickable(fields.storageMode === s.mode, !s.allowed))}
          >
            <IconTile
              icon={s.icon}
              tone={s.allowed ? 'blue' : 'plain'}
              size="sm"
              className={fields.storageMode === s.mode ? 'bg-card!' : undefined}
            />
            <span className="min-w-0 flex-1">
              <span className="block text-small font-semibold text-ink">{s.title}</span>
              <span className="block text-caption text-mid">{s.text}</span>
            </span>
            <PickMark selected={fields.storageMode === s.mode} />
          </button>
        ))}
      </ChoiceGroup>

      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        <Field id="inline-cred-name" label="Name">
          <input
            id="inline-cred-name"
            data-testid="inline-cred-name"
            type="text"
            value={fields.name}
            onChange={(e) => set({ name: e.target.value })}
            className="ledger-input"
          />
        </Field>
        <Field id="inline-cred-base" label="API address" optional>
          <input
            id="inline-cred-base"
            type="url"
            placeholder="https://"
            value={fields.apiBase}
            onChange={(e) => set({ apiBase: e.target.value })}
            className="ledger-input font-mono-tabular"
          />
        </Field>
        {inSecretManager ? (
          <Field
            id="inline-cred-ref"
            label="Secret"
            info="The full name of the secret version. The secret’s own name has to start with agy-ext-, so the gateway may read it."
            className="sm:col-span-2"
          >
            <input
              id="inline-cred-ref"
              data-testid="inline-cred-ref"
              type="text"
              placeholder={`projects/${readiness?.defaultGcpProjectId || 'my-project'}/secrets/agy-ext-${form.provider}-prod/versions/latest`}
              value={fields.secretRef}
              onChange={(e) => set({ secretRef: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
        ) : (
          <Field
            id="inline-cred-key"
            label="API key"
            info="Key values cannot be viewed after saving."
            className="sm:col-span-2"
          >
            <SecretInput
              id="inline-cred-key"
              testId="inline-cred-key"
              placeholder="sk-..."
              value={fields.apiKey}
              onChange={(apiKey) => set({ apiKey })}
            />
          </Field>
        )}
        {form.provider === 'azure_openai' ? (
          <Field id="inline-cred-version" label="Azure API version">
            <input
              id="inline-cred-version"
              type="text"
              value={fields.apiVersion}
              onChange={(e) => set({ apiVersion: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
          </Field>
        ) : null}
      </div>

      {testResult?.ok ? (
        <Notice tone="good" icon={CheckCircle2} title={`Connection verified (${formatLatency(testResult.latencyMs)})`}>
          {testResult.message}
        </Notice>
      ) : stale ? (
        <Notice tone="warn" icon={AlertTriangle} title="Key details changed">
          Test the key again before saving to confirm it still works.
        </Notice>
      ) : null}

      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={testing || saving}
          aria-busy={testing}
          onClick={() => void test()}
          className="ledger-btn-secondary"
        >
          {testing ? null : <Play className="size-3.5" strokeWidth={1.75} aria-hidden="true" />}
          {testing ? 'Testing…' : 'Test key'}
        </button>
        <button
          type="button"
          data-testid="btn-save-inline-credential"
          disabled={saving || testing}
          aria-busy={saving}
          onClick={() => void save()}
          className="ledger-btn-primary"
        >
          {saving ? 'Saving…' : 'Save and use key'}
        </button>
      </div>
    </div>
  );
}

/** Which provider, and the key the gateway uses to sign in there. */
export function ProviderKeyCard({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm, sources, credential, newKey, chooseExternalProvider, chooseCredential } = wizard;
  const { credentials, loadingCredentials, keysAllowed } = sources;
  const keyless = form.provider === 'custom_openai' && form.allowKeylessAuth;

  // Strictly filter credentials to matching provider + active + unexpired + allowed storage mode.
  const selectable = credentials
    .filter((c) => isCredentialSelectable(c, form.provider, keysAllowed))
    .sort((a, b) => a.name.localeCompare(b.name));

  const status = credential
    ? (STATUS_CHIP[credential.status as keyof typeof STATUS_CHIP] ?? STATUS_CHIP.unverified)
    : null;
  const inGateway = credential?.storageMode === 'litellm_encrypted_vault';
  return (
    <Card icon={KeyRound} title="Provider and key">
      <div className="space-y-4">
        <VendorPicker
          id="wiz-ext-provider"
          testId="wiz-ext-provider"
          label="Provider"
          options={EXTERNAL_PROVIDERS}
          value={form.provider}
          onChange={chooseExternalProvider}
        />

        {keyless ? (
          <Notice tone="good" icon={ShieldCheck} title="Keyless internal VPC mode enabled">
            No API key will be sent. Requests go directly to your custom VPC endpoint.
          </Notice>
        ) : (
          <>
            <div className="flex flex-wrap items-end gap-2">
              <Field
                id="wiz-ext-credential"
                label={`${formatProviderLabel(form.provider)} key`}
                info="Only active, unexpired keys for the selected provider are shown. Manage all keys under Models, Provider keys."
                className="min-w-[220px] flex-1"
              >
                <SearchableSelect
                  id="wiz-ext-credential"
                  testId="wiz-ext-credential"
                  ariaLabel={`${formatProviderLabel(form.provider)} key`}
                  disabled={loadingCredentials}
                  value={form.credentialId}
                  onChange={chooseCredential}
                  placeholder={
                    loadingCredentials
                      ? 'Loading keys...'
                      : selectable.length === 0
                        ? `No active ${formatProviderLabel(form.provider)} keys yet`
                        : 'Choose a key'
                  }
                  searchPlaceholder="Search provider keys..."
                  options={selectable.map((c) => ({
                    value: c.credentialId,
                    label: `${c.name} (${
                      c.storageMode === 'gcp_secret_manager'
                        ? 'Secret Manager'
                        : (c.maskedKeyPreview ?? 'encrypted vault')
                    })`,
                    searchText: c.credentialId,
                  }))}
                />
              </Field>
              <button
                type="button"
                data-testid="btn-toggle-inline-credential"
                aria-expanded={newKey.open}
                onClick={newKey.toggle}
                className="ledger-btn-secondary"
              >
                {newKey.open ? (
                  <X className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <Plus className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                )}
                {newKey.open ? 'Cancel' : 'Add a key'}
              </button>
            </div>

            {credential && status ? (
              <div className="anim-fade flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-paper px-3 py-2.5">
                <VendorMark provider={credential.provider} size={30} />
                <div className="min-w-0 flex-[1_1_180px]">
                  <p className="text-small font-semibold break-words text-ink">{credential.name}</p>
                  <p className="font-mono-tabular text-caption break-all text-mid">
                    {credential.secretManagerRef || credential.maskedKeyPreview || 'Hidden'}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Chip>{inGateway ? 'Encrypted vault' : 'Secret Manager'}</Chip>
                  <Chip tone={status.tone}>{status.label}</Chip>
                </div>
              </div>
            ) : null}

            {inGateway && keysAllowed && !newKey.open ? (
              <div className="anim-fade rounded-xl border border-status-alert-border bg-warn-soft p-3">
                <div className="flex items-start gap-2.5">
                  <ShieldAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.75} aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <Field
                      id="wiz-ephemeral-vault-key"
                      label="One-time API key (optional for saved vault keys)"
                      info="Only needed if this legacy vault key was created before gateway credential persistence. Used once in memory and never stored here."
                    >
                      <SecretInput
                        id="wiz-ephemeral-vault-key"
                        testId="wiz-ephemeral-vault-key"
                        placeholder="Leave blank unless verification requests it"
                        value={form.oneTimeKey}
                        onChange={(oneTimeKey) => setForm({ oneTimeKey })}
                      />
                    </Field>
                  </div>
                </div>
              </div>
            ) : null}

            {newKey.open ? <NewKeyForm wizard={wizard} /> : null}
          </>
        )}
      </div>
    </Card>
  );
}
