import { useState, type FormEvent } from 'react';
import {
  containsEnvInterpolation,
  type ModelProvider,
  type ProviderCredentialStorageMode,
  type ProviderCredentialTestResponse,
} from '@agy/shared';
import { Cloud, Play, Vault, type LucideIcon } from 'lucide-react';
import { createProviderCredential, testProviderCredential, updateProviderCredential } from '../../../api/client';
import { useSession } from '../../../session';
import { cn } from '../../../utils/cn';
import { formatProviderLabel } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { useToast } from '../../ToastProvider';
import { IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { hashSecretFull } from '../wizard/logic';
import { FormError, KeyTestResult, SecretInput } from './KeyFields';
import {
  EXTERNAL_PROVIDER_OPTIONS,
  PROVIDER_API_BASE_PLACEHOLDER,
  dateInputToIsoEndOfDay,
  validateApiBaseClient,
  validateSecretManagerRefClient,
} from './keyRules';

type ExternalStorage = Exclude<ProviderCredentialStorageMode, 'gcp_adc_keyless'>;

/** Adds a key of a vendor outside Google Cloud. Mounted only while it is open, so a typed key never stays behind. */
export function AddKeyDrawer({
  vaultAllowed,
  gcpProjectId,
  onClose,
  onSaved,
}: {
  vaultAllowed: boolean;
  gcpProjectId: string | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const [form, setForm] = useState({
    storage: 'gcp_secret_manager' as ExternalStorage,
    provider: 'anthropic' as ModelProvider,
    name: '',
    secretRef: gcpProjectId ? `projects/${gcpProjectId}/secrets/agy-ext-anthropic-prod/versions/latest` : '',
    apiKey: '',
    apiBase: '',
    apiVersion: '2024-10-21',
    expires: '',
  });
  const [saveAsDisabled, setSaveAsDisabled] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<{ result: ProviderCredentialTestResponse; of: string } | null>(null);

  /** What a test depends on. A changed name or date does not make it out of date. */
  const connection = JSON.stringify([
    form.storage,
    form.provider,
    form.secretRef.trim(),
    hashSecretFull(form.apiKey.trim()),
    form.apiBase.trim(),
    form.provider === 'azure_openai' ? form.apiVersion.trim() : '',
  ]);
  const stale = test !== null && test.of !== connection;
  const passed = Boolean(test?.result.ok && !stale);
  const canSave = !saving && !testing && (passed || saveAsDisabled);

  const set = (change: Partial<typeof form>) => setForm((f) => ({ ...f, ...change }));
  const needsBase = form.provider === 'azure_openai' || form.provider === 'custom_openai';
  const inManager = form.storage === 'gcp_secret_manager';

  const urlOpts = {
    allowPrivateVpcEndpoints: capabilities.allowPrivateVpcEndpoints,
    allowedPrivateEndpointHosts: capabilities.allowedPrivateEndpointHosts,
  };

  function findProblem(savingNow: boolean): string | null {
    if (savingNow && form.name.trim().length < 2) return 'Enter a name of at least 2 characters.';
    const base = validateApiBaseClient(form.apiBase, form.provider, urlOpts);
    if (base) return base;
    if (inManager) return validateSecretManagerRefClient(form.secretRef);
    if (!vaultAllowed) return 'The encrypted vault is turned off in Guardrails. Use Google Cloud Secret Manager instead.';
    if (form.apiKey.trim().length < 4) return savingNow ? 'Enter a valid provider API key.' : 'Enter an API key before testing.';
    return containsEnvInterpolation(form.apiKey) ? 'The API key cannot contain the name of an environment variable.' : null;
  }
  const secret = () => (inManager ? { secretManagerRef: form.secretRef.trim() } : { apiKey: form.apiKey.trim() });
  const apiVersion = form.provider === 'azure_openai' ? form.apiVersion.trim() : '';

  async function runTest() {
    const problem = findProblem(false);
    setError(problem);
    if (problem) return;
    setTesting(true);
    try {
      const result = await testProviderCredential({
        provider: form.provider,
        storageMode: form.storage,
        ...secret(),
        ...(form.apiBase.trim() ? { apiBase: form.apiBase.trim() } : {}),
        ...(apiVersion ? { apiVersion } : {}),
        persistStatus: false,
      });
      setTest({ result, of: connection });
      if (result.ok) setSaveAsDisabled(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The test could not run.');
      setTest(null);
    } finally {
      setTesting(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const problem = findProblem(true);
    setError(problem);
    if (problem) return;
    if (!passed && !saveAsDisabled) {
      setError('Test the key first and confirm it passes, or opt into "Save as disabled".');
      return;
    }
    setSaving(true);
    try {
      const created = await createProviderCredential({
        name: form.name.trim(),
        provider: form.provider,
        storageMode: form.storage,
        ...secret(),
        apiBase: form.apiBase.trim() || null,
        apiVersion: apiVersion || null,
        expiresAt: dateInputToIsoEndOfDay(form.expires),
        ...(passed ? { verifyLive: true } : {}),
      });
      if (!passed && saveAsDisabled) {
        await updateProviderCredential(created.credentialId, { status: 'disabled' });
      }
      pushToast({
        variant: 'success',
        title: passed ? `Saved ${created.name}` : `Saved ${created.name} as disabled`,
        description: passed
          ? 'Verified live. The key itself is never shown again.'
          : 'Enable and test this key before binding models to it.',
      });
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the key.');
      setSaving(false);
    }
  }

  const close = () => {
    if (!saving) onClose();
  };
  const place = (id: ExternalStorage, icon: LucideIcon, title: string, text: string, off = false) => (
    <button
      type="button"
      role="radio"
      aria-checked={form.storage === id}
      data-testid={`storage-mode-${id}`}
      disabled={off}
      onClick={() => {
        setError(null);
        set(id === 'gcp_secret_manager' ? { storage: id, apiKey: '' } : { storage: id });
      }}
      className={cn(
        'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-[background-color,border-color,box-shadow] duration-200',
        off
          ? 'cursor-not-allowed border-line bg-paper'
          : form.storage === id
            ? 'border-plot bg-accent-subtle shadow-[0_0_0_1px_var(--plot)]'
            : 'border-line bg-card hover:border-line-strong hover:bg-row-hover',
      )}
    >
      <IconTile icon={icon} size="sm" tone={form.storage === id ? 'blue' : 'plain'} />
      <span className="min-w-0">
        <span className="block text-body font-semibold text-ink">{title}</span>
        <span className="mt-0.5 block text-small text-muted">{text}</span>
      </span>
    </button>
  );

  return (
    <SlideOverDrawer
      open
      onClose={close}
      title="Add provider key"
      subtitle="A live test must pass before saving an active key. The key itself is never shown again."
      widthClass="max-w-xl"
      testId="add-credential-drawer"
      footer={
        <>
          <button type="button" disabled={saving} onClick={close} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-test-add-credential"
            disabled={testing || saving}
            onClick={() => void runTest()}
            className="ledger-btn-secondary"
          >
            <Play className="size-3.5" aria-hidden="true" />
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          <button
            type="submit"
            form="add-credential-form"
            data-testid="btn-save-credential"
            disabled={!canSave}
            aria-busy={saving}
            className="ledger-btn-primary"
          >
            {saving ? 'Saving…' : !passed && saveAsDisabled ? 'Save as disabled' : 'Save key'}
          </button>
        </>
      }
    >
      <form id="add-credential-form" onSubmit={(e) => void save(e)} className="space-y-5">
        <FormError message={error} testId="add-credential-error" />

        <div>
          <label htmlFor="cred-provider" className="ledger-label">
            Provider
          </label>
          <div className="flex items-center gap-2">
            <VendorMark provider={form.provider} size={36} />
            <select
              id="cred-provider"
              data-testid="cred-provider-select"
              value={form.provider}
              onChange={(e) => {
                const nextProvider = e.target.value as ModelProvider;
                setError(null);
                set({
                  provider: nextProvider,
                  apiBase: '',
                  ...(gcpProjectId && form.storage === 'gcp_secret_manager' && !form.name.trim()
                    ? { secretRef: `projects/${gcpProjectId}/secrets/agy-ext-${nextProvider}-prod/versions/latest` }
                    : {}),
                });
              }}
              className="ledger-input"
            >
              {EXTERNAL_PROVIDER_OPTIONS.map((p) => (
                <option key={p} value={p}>
                  {formatProviderLabel(p)}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label htmlFor="cred-display-name" className="ledger-label">
            Name
          </label>
          <input
            id="cred-display-name"
            data-testid="cred-display-name-input"
            type="text"
            required
            minLength={2}
            maxLength={120}
            placeholder={`${formatProviderLabel(form.provider)} production key`}
            value={form.name}
            onChange={(e) => set({ name: e.target.value })}
            className="ledger-input"
          />
        </div>

        <div>
          <span className="ledger-label">Credential storage</span>
          <div role="radiogroup" aria-label="Credential storage" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {place('gcp_secret_manager', Cloud, 'Secret Manager', 'Recommended. Stays in your Google Cloud project.')}
            {place(
              'litellm_encrypted_vault',
              Vault,
              'Encrypted vault',
              vaultAllowed ? 'Kept encrypted by the gateway.' : 'Turned off in Guardrails.',
              !vaultAllowed,
            )}
          </div>
        </div>

        {inManager ? (
          <div className="anim-fade">
            <label htmlFor="cred-secret-ref" className="ledger-label">
              Secret reference
            </label>
            <input
              id="cred-secret-ref"
              data-testid="cred-secret-ref-input"
              type="text"
              required
              placeholder={`projects/${gcpProjectId || 'my-project'}/secrets/agy-ext-${form.provider}-prod/versions/latest`}
              value={form.secretRef}
              onChange={(e) => set({ secretRef: e.target.value })}
              className="ledger-input font-code"
            />
            <p className="ledger-hint">
              The name of the secret must start with <code className="font-code">agy-ext-</code>.
            </p>
          </div>
        ) : (
          <div className="anim-fade">
            <label htmlFor="cred-api-key" className="ledger-label">
              Provider API key
            </label>
            <SecretInput
              id="cred-api-key"
              testId="cred-api-key-input"
              placeholder={form.provider === 'aws_bedrock' ? 'ABSK… or AWS bearer/JSON secret' : 'sk-…'}
              value={form.apiKey}
              onChange={(apiKey) => set({ apiKey })}
            />
            <p className="ledger-hint">Only the last 4 characters remain visible.</p>
          </div>
        )}

        <div>
          <label htmlFor="cred-api-base" className="ledger-label">
            API address {needsBase ? '(required)' : '(optional)'}
          </label>
          <input
            id="cred-api-base"
            data-testid="cred-api-base-input"
            type="url"
            required={needsBase}
            placeholder={PROVIDER_API_BASE_PLACEHOLDER[form.provider]}
            value={form.apiBase}
            onChange={(e) => set({ apiBase: e.target.value })}
            className="ledger-input font-code"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {form.provider === 'azure_openai' ? (
            <div>
              <label htmlFor="cred-api-version" className="ledger-label">
                Azure API version
              </label>
              <input
                id="cred-api-version"
                data-testid="cred-api-version-input"
                type="text"
                placeholder="2024-10-21"
                value={form.apiVersion}
                onChange={(e) => set({ apiVersion: e.target.value })}
                className="ledger-input font-code"
              />
            </div>
          ) : null}
          <div className={form.provider === 'azure_openai' ? undefined : 'sm:col-span-2'}>
            <label htmlFor="cred-expires-at" className="ledger-label">
              Expires on (optional)
            </label>
            <input
              id="cred-expires-at"
              data-testid="cred-expires-at-input"
              type="date"
              value={form.expires}
              onChange={(e) => set({ expires: e.target.value })}
              className="ledger-input font-mono-tabular"
            />
            <p className="ledger-hint">Expiry warnings appear in System health 30 days in advance.</p>
          </div>
        </div>

        {test ? <KeyTestResult result={test.result} stale={stale} testId="add-credential-test-result" /> : null}

        {!passed ? (
          <div className="rounded-xl border border-line bg-paper p-3.5 text-small">
            <p className="font-medium text-ink">
              Run <span className="font-semibold">Test connection</span> before saving an active key.
            </p>
            <label className="mt-2.5 flex cursor-pointer items-center gap-2 text-mid">
              <input
                type="checkbox"
                data-testid="cred-save-disabled-checkbox"
                checked={saveAsDisabled}
                onChange={(e) => setSaveAsDisabled(e.target.checked)}
                className="size-4 accent-plot"
              />
              <span>Save without testing (disabled until tested and enabled)</span>
            </label>
          </div>
        ) : null}
      </form>
    </SlideOverDrawer>
  );
}
