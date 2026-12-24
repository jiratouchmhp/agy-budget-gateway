import { useCallback, useState } from 'react';
import type { ProviderCredentialStorageMode, ProviderCredentialTestResponse } from '@agy/shared';
import { createProviderCredential, testProviderCredential } from '../../../api/client';
import { formatProviderLabel } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { DEFAULT_API_VERSION } from './constants';
import { newKeyProblem } from './logic';
import type { SetForm, WizardForm } from './types';
import type { WizardSources } from './useWizardSources';

interface NewKeyFields {
  storageMode: ProviderCredentialStorageMode;
  name: string;
  secretRef: string;
  apiKey: string;
  apiBase: string;
  apiVersion: string;
}

const EMPTY: NewKeyFields = {
  storageMode: 'gcp_secret_manager',
  name: '',
  secretRef: '',
  apiKey: '',
  apiBase: '',
  apiVersion: DEFAULT_API_VERSION,
};

/** The small form in step 2 that adds a provider key without leaving the wizard. */
export function useNewKey(form: WizardForm, setForm: SetForm, sources: WizardSources) {
  const { pushToast } = useToast();
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState<NewKeyFields>(EMPTY);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ProviderCredentialTestResponse | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { provider } = form;
  const { readiness, keysAllowed, loadCredentials } = sources;
  const set = useCallback((patch: Partial<NewKeyFields>) => setFields((f) => ({ ...f, ...patch })), []);

  const reset = useCallback(() => {
    setOpen(false);
    setFields(EMPTY);
    setTestResult(null);
    setError(null);
  }, []);

  /** Takes the key out of memory, for when the wizard closes. */
  const forgetKey = useCallback(() => set({ apiKey: '' }), [set]);

  function toggle() {
    if (open) {
      setOpen(false);
      forgetKey();
      return;
    }
    setOpen(true);
    setFields({
      ...EMPTY,
      name: `${formatProviderLabel(provider)} Key`,
      secretRef: readiness?.defaultGcpProjectId
        ? `projects/${readiness.defaultGcpProjectId}/secrets/agy-ext-${provider}-prod/versions/latest`
        : '',
      apiBase: form.apiBase.trim(),
    });
    setTestResult(null);
    setError(null);
  }

  function chooseStore(storageMode: ProviderCredentialStorageMode) {
    if (storageMode === 'gcp_secret_manager') {
      set({ storageMode, apiKey: '' });
    } else {
      if (!keysAllowed) return;
      set({ storageMode });
    }
    setTestResult(null);
  }

  const base = fields.apiBase.trim() || form.apiBase.trim();
  const secret =
    fields.storageMode === 'gcp_secret_manager'
      ? { secretManagerRef: fields.secretRef.trim() }
      : { apiKey: fields.apiKey.trim() };
  const azureVersion = provider === 'azure_openai' ? fields.apiVersion.trim() : '';

  async function test() {
    const problem = newKeyProblem({ ...fields, apiBase: base, keysAllowed });
    setError(problem);
    if (problem) return;
    setTesting(true);
    try {
      const res = await testProviderCredential({
        provider,
        storageMode: fields.storageMode,
        ...secret,
        ...(base ? { apiBase: base } : {}),
        ...(azureVersion ? { apiVersion: azureVersion } : {}),
        persistStatus: false,
      });
      setTestResult(res);
      if (!res.ok) setError(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The key could not be tested.');
      setTestResult(null);
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    const problem =
      fields.name.trim().length < 2
        ? 'Enter a name for the key with at least 2 characters.'
        : newKeyProblem({ ...fields, apiBase: base, keysAllowed });
    setError(problem);
    if (problem) return;
    setSaving(true);
    try {
      const created = await createProviderCredential({
        name: fields.name.trim(),
        provider,
        storageMode: fields.storageMode,
        ...secret,
        apiBase: base || null,
        apiVersion: azureVersion || null,
        ...(testResult?.ok ? { verifyLive: true } : {}),
      });
      // A key stored in the gateway cannot be read back, so step 4 needs it once more from memory.
      const keepForChecks = fields.storageMode === 'litellm_encrypted_vault' && keysAllowed;
      setForm({ oneTimeKey: keepForChecks ? fields.apiKey.trim() : '' });
      forgetKey();
      await loadCredentials();
      setForm((f) => ({
        credentialId: created.credentialId,
        apiBase: f.apiBase.trim() ? f.apiBase : (created.apiBase ?? f.apiBase),
      }));
      setOpen(false);
      pushToast({
        variant: 'success',
        title: `Added "${created.name}"`,
        description: 'The key is saved and selected for this model.',
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The key could not be saved.');
    } finally {
      setSaving(false);
    }
  }

  return { open, fields, set, toggle, chooseStore, test, save, testing, saving, testResult, error, reset, forgetKey };
}

export type NewKey = ReturnType<typeof useNewKey>;
