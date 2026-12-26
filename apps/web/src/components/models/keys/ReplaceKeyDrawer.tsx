import { useState, type FormEvent } from 'react';
import {
  containsEnvInterpolation,
  type ModelCatalogEntry,
  type ProviderCredential,
  type ProviderCredentialTestResponse,
} from '@agy/shared';
import { Play, RotateCcw } from 'lucide-react';
import { rotateProviderCredential, testProviderCredential } from '../../../api/client';
import { formatProviderLabel, pluralize } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { useToast } from '../../ToastProvider';
import { Chip } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { hashSecretFull } from '../wizard/logic';
import { FormError, KeyTestResult, SecretInput } from './KeyFields';
import { dateInputToIsoEndOfDay, isoToDateInput, validateSecretManagerRefClient } from './keyRules';

/** Replaces a key. The new one must work before any model starts to use it. */
export function ReplaceKeyDrawer({
  target,
  boundModels,
  vaultAllowed,
  onClose,
  onSaved,
}: {
  target: ProviderCredential;
  boundModels: readonly ModelCatalogEntry[];
  vaultAllowed: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const [secretRef, setSecretRef] = useState(target.secretManagerRef ?? '');
  const [apiKey, setApiKey] = useState('');
  const [expires, setExpires] = useState(isoToDateInput(target.expiresAt));
  const [reason, setReason] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<{ result: ProviderCredentialTestResponse; of: string } | null>(null);

  const inManager = target.storageMode === 'gcp_secret_manager';
  const candidate = inManager ? secretRef.trim() : apiKey.trim();
  const candidateHash = inManager ? candidate : hashSecretFull(candidate);
  const passed = Boolean(test?.result.ok && test.of === candidateHash);
  const secret = () => (inManager ? { secretManagerRef: candidate } : { apiKey: candidate });
  const modelsCount = boundModels.length || target.boundModelCount || 0;

  function findProblem(): string | null {
    if (inManager) return validateSecretManagerRefClient(secretRef);
    if (!vaultAllowed) return 'The encrypted vault is turned off in Guardrails.';
    if (candidate.length < 4) return 'Enter the new API key first.';
    return containsEnvInterpolation(apiKey) ? 'The API key cannot contain the name of an environment variable.' : null;
  }

  async function runTest(): Promise<boolean> {
    const problem = findProblem();
    setError(problem);
    if (problem) return false;
    setTesting(true);
    try {
      const result = await testProviderCredential({
        provider: target.provider,
        storageMode: target.storageMode,
        ...secret(),
        ...(target.apiBase ? { apiBase: target.apiBase } : {}),
        ...(target.apiVersion ? { apiVersion: target.apiVersion } : {}),
        persistStatus: false,
      });
      setTest({ result, of: candidateHash });
      if (!result.ok) setError(result.message);
      return result.ok;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The test could not run.');
      setTest(null);
      return false;
    } finally {
      setTesting(false);
    }
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!passed && !(await runTest())) return;
    setSaving(true);
    try {
      const updated = await rotateProviderCredential(target.credentialId, {
        ...secret(),
        expiresAt: dateInputToIsoEndOfDay(expires),
        ...(reason.trim().length >= 2 ? { reason: reason.trim() } : {}),
      });
      const count = boundModels.length || target.boundModelCount || updated.boundModelCount || 0;
      pushToast({
        variant: 'success',
        title: `Replaced ${updated.name}`,
        description:
          count > 0
            ? `Tested, and ${pluralize(count, 'model')} now ${count === 1 ? 'uses' : 'use'} the new key.`
            : 'The new key was tested and saved.',
      });
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not replace the key.');
      setSaving(false);
    }
  }

  const close = () => {
    if (!saving) onClose();
  };
  return (
    <SlideOverDrawer
      open
      onClose={close}
      title={`Replace ${target.name}`}
      subtitle="The new key is tested before any model uses it."
      widthClass="max-w-lg"
      testId="rotate-credential-drawer"
      footer={
        <>
          <button type="button" disabled={saving} onClick={close} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            data-testid="btn-test-rotate-credential"
            disabled={testing || saving}
            onClick={() => void runTest()}
            className="ledger-btn-secondary"
          >
            <Play className="size-3.5" aria-hidden="true" />
            {testing ? 'Testing…' : 'Test new key'}
          </button>
          <button
            type="submit"
            form="rotate-credential-form"
            data-testid="btn-confirm-rotate-credential"
            disabled={saving || testing}
            aria-busy={saving}
            className="ledger-btn-primary"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {saving ? 'Replacing…' : passed ? 'Replace key' : 'Test and replace'}
          </button>
        </>
      }
    >
      <form id="rotate-credential-form" onSubmit={(e) => void save(e)} className="space-y-4">
        <FormError message={error} testId="rotate-credential-error" />
        <div className="space-y-2.5 rounded-xl bg-paper p-3.5 text-small text-mid">
          <div className="flex items-center gap-3">
            <VendorMark provider={target.provider} size={34} />
            <p>
              <span className="block font-semibold text-ink">{formatProviderLabel(target.provider)}</span>
              {modelsCount > 0 ? `${pluralize(modelsCount, 'model')} will switch to the new key` : 'No model uses this key yet'}
            </p>
          </div>
          {boundModels.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-1" data-testid="rotate-bound-models-list">
              {boundModels.map((m) => (
                <Chip key={m.modelId} tone="plain">
                  {m.displayName}
                </Chip>
              ))}
            </div>
          ) : null}
        </div>
        {inManager ? (
          <div>
            <label htmlFor="rotate-secret-ref" className="ledger-label">
              New secret reference or version
            </label>
            <input
              id="rotate-secret-ref"
              data-testid="rotate-secret-ref-input"
              type="text"
              required
              value={secretRef}
              onChange={(e) => setSecretRef(e.target.value)}
              className="ledger-input font-code"
            />
          </div>
        ) : (
          <div>
            <label htmlFor="rotate-api-key" className="ledger-label">
              New API key
            </label>
            <SecretInput id="rotate-api-key" testId="rotate-api-key-input" value={apiKey} onChange={setApiKey} disabled={!vaultAllowed} />
          </div>
        )}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="rotate-expires-at" className="ledger-label">
              Expires on (optional)
            </label>
            <input id="rotate-expires-at" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} className="ledger-input font-mono-tabular" />
          </div>
          <div>
            <label htmlFor="rotate-reason" className="ledger-label">
              Reason (optional)
            </label>
            <input
              id="rotate-reason"
              type="text"
              maxLength={250}
              placeholder="Scheduled annual rotation"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="ledger-input"
            />
          </div>
        </div>
        {test ? <KeyTestResult result={test.result} stale={test.of !== candidateHash} testId="rotate-credential-test-result" /> : null}
      </form>
    </SlideOverDrawer>
  );
}
