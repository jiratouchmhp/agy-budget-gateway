import { useState, type FormEvent } from 'react';
import type { ProviderCredential } from '@agy/shared';
import { updateProviderCredential } from '../../../api/client';
import { useSession } from '../../../session';
import { formatProviderLabel } from '../../../utils/format';
import { SlideOverDrawer } from '../../SlideOverDrawer';
import { useToast } from '../../ToastProvider';
import { VendorMark } from '../../ui/Face';
import { FormError } from './KeyFields';
import {
  PROVIDER_API_BASE_PLACEHOLDER,
  dateInputToIsoEndOfDay,
  isoToDateInput,
  validateApiBaseClient,
} from './keyRules';

/** Edits metadata of an existing provider credential (name, API address, version, expiry, disabled state). */
export function EditKeyDrawer({
  target,
  onClose,
  onSaved,
}: {
  target: ProviderCredential;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const { pushToast } = useToast();
  const { capabilities } = useSession();
  const [name, setName] = useState(target.name);
  const [apiBase, setApiBase] = useState(target.apiBase ?? '');
  const [apiVersion, setApiVersion] = useState(target.apiVersion ?? '');
  const [expires, setExpires] = useState(isoToDateInput(target.expiresAt));
  const [disabled, setDisabled] = useState(target.status === 'disabled');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsBase = target.provider === 'azure_openai' || target.provider === 'custom_openai';

  async function save(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (name.trim().length < 2) {
      setError('Enter a name of at least 2 characters.');
      return;
    }
    const baseErr = validateApiBaseClient(apiBase, target.provider, {
      allowPrivateVpcEndpoints: capabilities.allowPrivateVpcEndpoints,
      allowedPrivateEndpointHosts: capabilities.allowedPrivateEndpointHosts,
    });
    if (baseErr) {
      setError(baseErr);
      return;
    }

    setSaving(true);
    try {
      const nextStatus =
        disabled
          ? 'disabled'
          : target.status === 'disabled'
            ? target.lastTestStatus === 'passed'
              ? 'verified'
              : 'unverified'
            : undefined;
      const updated = await updateProviderCredential(target.credentialId, {
        name: name.trim(),
        apiBase: apiBase.trim() || null,
        apiVersion: target.provider === 'azure_openai' ? apiVersion.trim() || null : null,
        expiresAt: dateInputToIsoEndOfDay(expires),
        ...(nextStatus ? { status: nextStatus } : {}),
      });
      pushToast({
        variant: 'success',
        title: `Updated ${updated.name}`,
      });
      onClose();
      await onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not update the key.');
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
      title={`Edit ${target.name}`}
      subtitle="Update label, API address, version, or expiry. Use Replace key to change secret material."
      widthClass="max-w-lg"
      testId="edit-credential-drawer"
      footer={
        <>
          <button type="button" disabled={saving} onClick={close} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            form="edit-credential-form"
            data-testid="btn-confirm-edit-credential"
            disabled={saving}
            aria-busy={saving}
            className="ledger-btn-primary"
          >
            {saving ? 'Saving…' : 'Save changes'}
          </button>
        </>
      }
    >
      <form id="edit-credential-form" onSubmit={(e) => void save(e)} className="space-y-4">
        <FormError message={error} testId="edit-credential-error" />

        <div className="flex items-center gap-3 rounded-xl bg-paper p-3 text-small text-mid">
          <VendorMark provider={target.provider} size={32} />
          <div>
            <p className="font-semibold text-ink">{formatProviderLabel(target.provider)}</p>
            <p className="font-code text-caption">
              {target.secretManagerRef || target.maskedKeyPreview || 'Encrypted key'}
            </p>
          </div>
        </div>

        <div>
          <label htmlFor="edit-cred-name" className="ledger-label">
            Name
          </label>
          <input
            id="edit-cred-name"
            data-testid="edit-cred-name"
            type="text"
            required
            minLength={2}
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div>
          <label htmlFor="edit-cred-api-base" className="ledger-label">
            API address {needsBase ? '(required)' : '(optional)'}
          </label>
          <input
            id="edit-cred-api-base"
            data-testid="edit-cred-api-base"
            type="url"
            required={needsBase}
            placeholder={PROVIDER_API_BASE_PLACEHOLDER[target.provider]}
            value={apiBase}
            onChange={(e) => setApiBase(e.target.value)}
            className="ledger-input font-code"
          />
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {target.provider === 'azure_openai' ? (
            <div>
              <label htmlFor="edit-cred-api-version" className="ledger-label">
                Azure API version
              </label>
              <input
                id="edit-cred-api-version"
                data-testid="edit-cred-api-version"
                type="text"
                placeholder="2024-10-21"
                value={apiVersion}
                onChange={(e) => setApiVersion(e.target.value)}
                className="ledger-input font-code"
              />
            </div>
          ) : null}
          <div className={target.provider === 'azure_openai' ? undefined : 'sm:col-span-2'}>
            <label htmlFor="edit-cred-expires" className="ledger-label">
              Expires on (optional)
            </label>
            <input
              id="edit-cred-expires"
              data-testid="edit-cred-expires"
              type="date"
              value={expires}
              onChange={(e) => setExpires(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-line bg-paper p-3 text-small text-ink">
          <input
            type="checkbox"
            data-testid="edit-cred-disabled-checkbox"
            checked={disabled}
            onChange={(e) => setDisabled(e.target.checked)}
            className="size-4 accent-plot"
          />
          <span>Disable this key (blocks binding new models until re-enabled)</span>
        </label>
      </form>
    </SlideOverDrawer>
  );
}
