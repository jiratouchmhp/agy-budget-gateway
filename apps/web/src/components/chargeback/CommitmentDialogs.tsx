import { useEffect, useMemo, useState } from 'react';
import type { CommitmentType, ModelCatalogEntry } from '@agy/shared';
import { createCommitment, deleteCommitment, getModels, type EnrichedCommitmentPool } from '../../api/client';
import { buildProviderFilterOptions } from '../costs/costsUtils';
import { useToast } from '../ToastProvider';
import { Dialog } from '../ui/Dialog';

/** Records an amount the company has agreed to spend each month. */
export function AddCommitmentDialog({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const { pushToast } = useToast();
  const [models, setModels] = useState<ModelCatalogEntry[]>([]);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState('google');
  const [commitmentType, setCommitmentType] = useState<CommitmentType>('gcp_cud');
  const [modelFamily, setModelFamily] = useState('gemini');
  const [monthlyUsd, setMonthlyUsd] = useState('5000');
  const [discountPct, setDiscountPct] = useState('20');
  const [effectiveFrom, setEffectiveFrom] = useState(
    () => `${new Date().toISOString().slice(0, 7)}-01`,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    getModels()
      .then((list) => {
        if (active) setModels(list);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const providerOptions = useMemo(() => buildProviderFilterOptions(models, false), [models]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const usd = Number(monthlyUsd);
    const disc = Number(discountPct);
    if (!name.trim() || !Number.isFinite(usd) || usd <= 0) {
      setError('Enter a name and a positive monthly commitment amount.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await createCommitment({
        name: name.trim(),
        provider,
        commitmentType,
        modelFamily: modelFamily.trim() || null,
        monthlyCommitmentUsd: usd,
        discountPct: Number.isFinite(disc) ? Math.max(0, Math.min(100, disc)) : 0,
        effectiveFrom,
        status: 'active',
      });
      pushToast({ variant: 'success', title: 'Commitment added', description: name.trim() });
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save commitment.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="Add commitment"
      testId="add-commitment-dialog"
      busy={saving}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={saving} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="submit"
            form="add-commitment-form"
            data-testid="btn-save-commitment"
            disabled={saving}
            className="ledger-btn-primary"
          >
            {saving ? 'Saving…' : 'Save commitment'}
          </button>
        </>
      }
    >
      <form id="add-commitment-form" onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}

        <div>
          <label htmlFor="commit-name" className="ledger-label">
            Commitment name
          </label>
          <input
            id="commit-name"
            data-testid="commit-name"
            type="text"
            required
            placeholder="Vertex AI Gemini 1-year commitment"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="ledger-input"
          />
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="commit-type" className="ledger-label">
              Type
            </label>
            <select
              id="commit-type"
              value={commitmentType}
              onChange={(e) => setCommitmentType(e.target.value as CommitmentType)}
              className="ledger-input"
            >
              <option value="gcp_cud">Committed use discount</option>
              <option value="provisioned_throughput_gsu">Provisioned throughput</option>
              <option value="enterprise_commit">Enterprise spend commitment</option>
            </select>
          </div>
          <div>
            <label htmlFor="commit-provider" className="ledger-label">
              Provider
            </label>
            <select
              id="commit-provider"
              value={provider}
              onChange={(e) => setProvider(e.target.value)}
              className="ledger-input"
            >
              {providerOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.id === 'google' ? 'Google (Vertex AI)' : opt.label}
                </option>
              ))}
              <option value="all">All providers</option>
            </select>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="commit-monthly-usd" className="ledger-label">
              Monthly amount (USD)
            </label>
            <input
              id="commit-monthly-usd"
              data-testid="commit-monthly-usd"
              type="number"
              min="1"
              step="1"
              required
              value={monthlyUsd}
              onChange={(e) => setMonthlyUsd(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
          <div>
            <label htmlFor="commit-discount-pct" className="ledger-label">
              Discount (%)
            </label>
            <input
              id="commit-discount-pct"
              type="number"
              min="0"
              max="100"
              step="1"
              value={discountPct}
              onChange={(e) => setDiscountPct(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label htmlFor="commit-family" className="ledger-label">
              Model family
            </label>
            <input
              id="commit-family"
              type="text"
              placeholder="gemini"
              value={modelFamily}
              onChange={(e) => setModelFamily(e.target.value)}
              className="ledger-input"
            />
          </div>
          <div>
            <label htmlFor="commit-effective-from" className="ledger-label">
              Effective from
            </label>
            <input
              id="commit-effective-from"
              type="date"
              required
              value={effectiveFrom}
              onChange={(e) => setEffectiveFrom(e.target.value)}
              className="ledger-input font-mono-tabular"
            />
          </div>
        </div>
      </form>
    </Dialog>
  );
}

/** Asks before a commitment is removed. */
export function DeleteCommitmentDialog({
  commitment,
  onClose,
  onDeleted,
}: {
  commitment: EnrichedCommitmentPool;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const { pushToast } = useToast();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    setBusy(true);
    setError(null);
    try {
      await deleteCommitment(commitment.commitmentId);
      pushToast({ variant: 'info', title: 'Commitment removed', description: commitment.name });
      onDeleted();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not remove this commitment.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      title="Remove commitment"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" disabled={busy} onClick={onClose} className="ledger-btn-secondary">
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleConfirm()}
            className="ledger-btn-danger"
          >
            {busy ? 'Removing…' : 'Remove'}
          </button>
        </>
      }
    >
      <div className="space-y-3 text-body text-mid">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-status-blocked-border bg-status-blocked-bg px-3 py-2 text-small text-status-blocked"
          >
            {error}
          </div>
        ) : null}
        <p>
          Remove <strong className="text-ink">{commitment.name}</strong>? Historical spend is not
          affected.
        </p>
      </div>
    </Dialog>
  );
}
