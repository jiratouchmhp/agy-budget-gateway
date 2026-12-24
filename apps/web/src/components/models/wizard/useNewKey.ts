import { useCallback, useMemo, useState } from 'react';
import type { ProviderCredentialStorageMode, ProviderCredentialTestResponse } from '@agy/shared';
import { createProviderCredential, testProviderCredential } from '../../../api/client';
import { useSession } from '../../../session';
import { formatProviderLabel } from '../../../utils/format';
import { useToast } from '../../ToastProvider';
import { DEFAULT_API_VERSION } from './constants';
import { hashSecretFull, newKeyProblem } from './logic';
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
  const { capabilities } = useSession();
  const [open, setOpen] = useState(false);
  const [fields, setFields] = useState<NewKeyFields>(EMPTY);
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<{ result: ProviderCredentialTestResponse; signature: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { provider } = form;
  const { readiness, keysAllowed, loadCredentials } = sources;
  const allowPrivateVpcEndpoints = Boolean(readiness?.allowPrivateVpcEndpoints ?? capabilities.allowPrivateVpcEndpoints);
  const allowedPrivateEndpointHosts = capabilities.allowedPrivateEndpointHosts;

  const base = fields.apiBase.trim() || form.apiBase.trim();
  const signature = useMemo(
    () =>
      JSON.stringify([
        provider,
        fields.storageMode,
        fields.secretRef.trim(),
        hashSecretFull(fields.apiKey.trim()),
        base.replace(/\/+$/, ''),
        provider === 'azure_openai' ? fields.apiVersion.trim() : '',
      ]),
    [provider, fields.storageMode, fields.secretRef, fields.apiKey, base, fields.apiVersion],
  );
  const stale = Boolean(tested && tested.signature !== signature);
  const testResult = tested && !stale ? tested.result : null;

  const set = useCallback((patch: Partial<NewKeyFields>) => {
    setFields((f) => ({ ...f, ...patch }));
    setError(null);
  }, []);

  const reset = useCallback(() => {
    setOpen(false);
    setFields(EMPTY);
    setTested(null);
    setError(null);
  }, []);

  /** Takes the key out of memory, for when the wizard closes. */
  const forgetKey = useCallback(() => setFields((f) => ({ ...f, apiKey: '' })), []);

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
      apiVersion: form.apiVersion.trim() || DEFAULT_API_VERSION,
    });
    setTested(null);
    setError(null);
  }

  function chooseStore(storageMode: ProviderCredentialStorageMode) {
    if (storageMode === 'gcp_secret_manager') {
      set({ storageMode, apiKey: '' });
    } else {
      if (!keysAllowed) return;
      set({ storageMode });
    }
    setTested(null);
  }

  const secret =
    fields.storageMode === 'gcp_secret_manager'
      ? { secretManagerRef: fields.secretRef.trim() }
      : { apiKey: fields.apiKey.trim() };
  const azureVersion = provider === 'azure_openai' ? fields.apiVersion.trim() : '';

  async function test() {
    const problem = newKeyProblem({
      ...fields,
      apiBase: base,
      keysAllowed,
      allowPrivateVpcEndpoints,
      allowedPrivateEndpointHosts,
    });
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
      setTested({ result: res, signature });
      if (!res.ok) setError(res.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The key could not be tested.');
      setTested(null);
    } finally {
      setTesting(false);
    }
  }

  async function save() {
    const problem =
      fields.name.trim().length < 2
        ? 'Enter a name for the key with at least 2 characters.'
        : newKeyProblem({
            ...fields,
            apiBase: base,
            keysAllowed,
            allowPrivateVpcEndpoints,
            allowedPrivateEndpointHosts,
          });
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
        apiBase: created.apiBase ?? f.apiBase,
        apiVersion: provider === 'azure_openai' ? (created.apiVersion ?? f.apiVersion) : f.apiVersion,
      }));
      setOpen(false);
      setTested(null);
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

  return {
    open,
    fields,
    set,
    toggle,
    chooseStore,
    test,
    save,
    testing,
    saving,
    testResult,
    stale,
    error,
    reset,
    forgetKey,
  };
}

export type NewKey = ReturnType<typeof useNewKey>;
